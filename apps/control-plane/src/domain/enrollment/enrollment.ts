// ---------------------------------------------------------------------------
// Enrollment, the person side (decision D8): create a single-use enroll token for a device,
// list a device's tokens and credentials, cancel a token, revoke a credential.
//
// The device side, spending a token and attesting with a credential, is
// `services/attestation/EnrollTokenAttestation.ts`.
//
// The caller has already checked the person may do this (`DeviceAction` "enroll": the owner
// or an admin). Every change writes its event in the same transaction as the row.
// ---------------------------------------------------------------------------
import type {
  CreateEnrollTokenResponse,
  DeviceCredentialView,
  DeviceEnrollmentResponse,
  EnrollTokenView,
  MacPackageEnrollment,
} from "@cloudable/contracts";
import type * as schema from "@cloudable/schema";
import {
  events,
  deviceCredentials,
  devices,
  enrollTokens,
  physicalDevices,
} from "@cloudable/schema";
import { and, desc, eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { Effect, Schema } from "effect";
import { ulid } from "ulid";
import { config } from "../../config";
import { Db } from "../../db/layer";
import { toEventRows } from "../../services/EventBus";
import { hashSecret, newEnrollToken } from "../../services/attestation/enroll-secrets";
import { getMacPackage } from "../agent-update/release";
import { buildEvent } from "../build-event";

/** How long a new enroll token works if nobody uses it. */
export const ENROLL_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const errorBody = <C extends string>(code: C) =>
  Schema.Struct({ code: Schema.Literal(code), message: Schema.String, requestId: Schema.String });

/** No such token or credential on this device. */
export class EnrollmentNotFoundError extends Schema.TaggedError<EnrollmentNotFoundError>()(
  "EnrollmentNotFoundError",
  { error: errorBody("not_found") },
) {}

/** The token or credential is not in a state this change applies to, or the device is archived. */
export class EnrollmentConflictError extends Schema.TaggedError<EnrollmentConflictError>()(
  "EnrollmentConflictError",
  { error: errorBody("enrollment_conflict") },
) {}

const notFound = (message: string) =>
  new EnrollmentNotFoundError({ error: { code: "not_found", message, requestId: ulid() } });

const conflict = (message: string) =>
  new EnrollmentConflictError({
    error: { code: "enrollment_conflict", message, requestId: ulid() },
  });

const dbTry = <A>(what: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new Error(`${what}: ${String(cause)}`) }).pipe(
    Effect.orDie,
  );

type TokenRow = typeof enrollTokens.$inferSelect;
type CredentialRow = typeof deviceCredentials.$inferSelect;

const iso = (date: Date | null): string | null => (date === null ? null : date.toISOString());

export const tokenStatus = (row: TokenRow, now: Date): EnrollTokenView["status"] =>
  row.usedAt !== null
    ? "used"
    : row.revokedAt !== null
      ? "revoked"
      : row.expiresAt.getTime() <= now.getTime()
        ? "expired"
        : "active";

export const toTokenView = (row: TokenRow, now: Date): EnrollTokenView => ({
  id: row.id,
  deviceId: row.deviceId,
  status: tokenStatus(row, now),
  createdByPersonId: row.createdByPersonId,
  createdAt: row.createdAt.toISOString(),
  expiresAt: row.expiresAt.toISOString(),
  usedAt: iso(row.usedAt),
  revokedAt: iso(row.revokedAt),
  revokedByPersonId: row.revokedByPersonId,
});

export const toCredentialView = (row: CredentialRow): DeviceCredentialView => ({
  id: row.id,
  deviceId: row.deviceId,
  status: row.revokedAt === null ? "active" : (row.revokedReason ?? "revoked"),
  enrollTokenId: row.enrollTokenId,
  createdAt: row.createdAt.toISOString(),
  lastUsedAt: iso(row.lastUsedAt),
  revokedAt: iso(row.revokedAt),
  revokedByPersonId: row.revokedByPersonId,
});

/**
 * The line a person runs on the device, as root, for an agent installed under systemd
 * (`apps/agent/systemd/cloudable-agent.service`). It writes the agent's env file, removes any
 * old device credential so the agent enrolls with this token, and restarts the agent.
 */
export const linuxEnrollCommandFor = (controlPlaneUrl: string, token: string): string =>
  [
    "sudo install -d -m 700 /etc/cloudable",
    `printf 'CONTROL_PLANE_URL=%s\\nMACHINE_TOKEN=%s\\n' '${controlPlaneUrl}' '${token}' | sudo tee /etc/cloudable/agent.env >/dev/null`,
    "sudo chmod 600 /etc/cloudable/agent.env",
    "sudo rm -f /etc/cloudable/device-credential",
    "sudo systemctl restart cloudable-agent",
  ].join(" && ");

/**
 * The line a person runs in Terminal on a Mac. It fetches the install script from this control
 * plane (`GET /install/mac.sh`, no secrets in it) and runs it as root with the token. The
 * script installs the agent, or replaces its token when the agent is there already.
 */
export const macInstallCommandFor = (controlPlaneUrl: string, token: string): string =>
  `curl -fsSL '${controlPlaneUrl.replace(/\/+$/, "")}/install/mac.sh' | sudo sh -s -- '${token}'`;

/**
 * The other way onto a Mac: the installer package from this control plane, then the agent's own
 * `enroll` subcommand with the token. Null when the image has no package.
 */
export const macPackageEnrollmentFor = (
  controlPlaneUrl: string,
  token: string,
  pkg: { notarized: boolean } | null = getMacPackage(),
): MacPackageEnrollment | null => {
  if (pkg === null) return null;
  const url = controlPlaneUrl.replace(/\/+$/, "");
  return {
    url: `${url}/install/mac.pkg`,
    enrollCommand: `sudo /opt/cloudable/agent enroll --url '${url}' --token '${token}'`,
    notarized: pkg.notarized,
  };
};

/** The enroll command for a device of this kind. A physical device is a Mac in Phase 1. */
export const enrollCommandFor = (
  controlPlaneUrl: string,
  token: string,
  kind: "cloud" | "physical" = "cloud",
): string =>
  kind === "physical"
    ? macInstallCommandFor(controlPlaneUrl, token)
    : linuxEnrollCommandFor(controlPlaneUrl, token);

type Tx = Parameters<Parameters<PostgresJsDatabase<typeof schema>["transaction"]>[0]>[0];

/**
 * Inserts a new enroll token and its `device.enroll_token_created` event, inside the caller's
 * transaction. Returns the row and the plain token, which is never stored.
 */
export const insertEnrollToken = async (
  tx: Tx,
  input: { orgId: string; deviceId: string; personId: string; now: Date; correlationId?: string },
): Promise<{ row: TokenRow; token: string }> => {
  const token = newEnrollToken();
  const [inserted] = await tx
    .insert(enrollTokens)
    .values({
      orgId: input.orgId,
      deviceId: input.deviceId,
      tokenHash: hashSecret(token),
      createdByPersonId: input.personId,
      createdAt: input.now,
      expiresAt: new Date(input.now.getTime() + ENROLL_TOKEN_TTL_MS),
    })
    .returning();
  if (!inserted) throw new Error("enroll token insert returned no row");
  await tx.insert(events).values(
    toEventRows([
      buildEvent("device.enroll_token_created", {
        orgId: input.orgId,
        actorType: "person",
        actorId: input.personId,
        deviceId: input.deviceId,
        correlationId: input.correlationId ?? ulid(),
        payload: { tokenId: inserted.id, expiresAt: inserted.expiresAt.toISOString() },
      }),
    ]),
  );
  return { row: inserted, token };
};

export const createEnrollToken = (input: {
  deviceId: string;
  orgId: string;
  personId: string;
  now?: Date;
}): Effect.Effect<
  CreateEnrollTokenResponse,
  EnrollmentNotFoundError | EnrollmentConflictError,
  Db
> =>
  Effect.gen(function* () {
    const db = yield* Db;
    const now = input.now ?? new Date();
    const [device] = yield* dbTry("reading device", () =>
      db
        .select({
          orgId: devices.orgId,
          state: devices.state,
          kind: devices.kind,
          lostAt: physicalDevices.lostAt,
        })
        .from(devices)
        .leftJoin(physicalDevices, eq(physicalDevices.deviceId, devices.id))
        .where(eq(devices.id, input.deviceId))
        .limit(1),
    );
    if (!device || device.orgId !== input.orgId) {
      return yield* Effect.fail(notFound(`Device ${input.deviceId} not found`));
    }
    if (device.state.startsWith("archived")) {
      return yield* Effect.fail(conflict("The device is archived. It cannot enroll."));
    }
    // A lost Mac enrolls again only once someone marks it found, a recorded decision.
    if (device.lostAt !== null) {
      return yield* Effect.fail(
        conflict("The device is reported lost. Mark it found first, then enroll it again."),
      );
    }

    const { row, token } = yield* dbTry("creating enroll token", () =>
      db.transaction((tx) =>
        insertEnrollToken(tx, {
          orgId: input.orgId,
          deviceId: input.deviceId,
          personId: input.personId,
          now,
        }),
      ),
    );

    return {
      enrollToken: toTokenView(row, now),
      token,
      command: enrollCommandFor(config.controlPlaneBaseUrl, token, device.kind),
      ...(device.kind === "physical"
        ? { macPackage: macPackageEnrollmentFor(config.controlPlaneBaseUrl, token) }
        : {}),
    };
  });

export const listEnrollment = (input: {
  deviceId: string;
  now?: Date;
}): Effect.Effect<DeviceEnrollmentResponse, never, Db> =>
  Effect.gen(function* () {
    const db = yield* Db;
    const now = input.now ?? new Date();
    const tokens = yield* dbTry("listing enroll tokens", () =>
      db
        .select()
        .from(enrollTokens)
        .where(eq(enrollTokens.deviceId, input.deviceId))
        .orderBy(desc(enrollTokens.createdAt)),
    );
    const credentials = yield* dbTry("listing device credentials", () =>
      db
        .select()
        .from(deviceCredentials)
        .where(eq(deviceCredentials.deviceId, input.deviceId))
        .orderBy(desc(deviceCredentials.createdAt)),
    );
    return {
      enrollTokens: tokens.map((row) => toTokenView(row, now)),
      credentials: credentials.map(toCredentialView),
    };
  });

export const revokeEnrollToken = (input: {
  deviceId: string;
  orgId: string;
  tokenId: string;
  personId: string;
  now?: Date;
}): Effect.Effect<EnrollTokenView, EnrollmentNotFoundError | EnrollmentConflictError, Db> =>
  Effect.gen(function* () {
    const db = yield* Db;
    const now = input.now ?? new Date();
    const outcome = yield* dbTry("revoking enroll token", () =>
      db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(enrollTokens)
          .where(and(eq(enrollTokens.id, input.tokenId), eq(enrollTokens.deviceId, input.deviceId)))
          .for("update")
          .limit(1);
        if (!row || row.orgId !== input.orgId) return { kind: "not_found" as const };
        const status = tokenStatus(row, now);
        if (status !== "active") return { kind: "conflict" as const, status };
        const [updated] = await tx
          .update(enrollTokens)
          .set({ revokedAt: now, revokedByPersonId: input.personId })
          .where(eq(enrollTokens.id, row.id))
          .returning();
        if (!updated) throw new Error("enroll token update returned no row");
        await tx.insert(events).values(
          toEventRows([
            buildEvent("device.enroll_token_revoked", {
              orgId: input.orgId,
              actorType: "person",
              actorId: input.personId,
              deviceId: input.deviceId,
              correlationId: ulid(),
              payload: { tokenId: row.id },
            }),
          ]),
        );
        return { kind: "ok" as const, row: updated };
      }),
    );
    if (outcome.kind === "not_found") {
      return yield* Effect.fail(notFound(`Enroll token ${input.tokenId} not found`));
    }
    if (outcome.kind === "conflict") {
      return yield* Effect.fail(
        conflict(`The enroll token is ${outcome.status} already. It no longer works.`),
      );
    }
    return toTokenView(outcome.row, now);
  });

export const revokeDeviceCredential = (input: {
  deviceId: string;
  orgId: string;
  credentialId: string;
  personId: string;
  now?: Date;
}): Effect.Effect<DeviceCredentialView, EnrollmentNotFoundError | EnrollmentConflictError, Db> =>
  Effect.gen(function* () {
    const db = yield* Db;
    const now = input.now ?? new Date();
    const outcome = yield* dbTry("revoking device credential", () =>
      db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(deviceCredentials)
          .where(
            and(
              eq(deviceCredentials.id, input.credentialId),
              eq(deviceCredentials.deviceId, input.deviceId),
            ),
          )
          .for("update")
          .limit(1);
        if (!row || row.orgId !== input.orgId) return { kind: "not_found" as const };
        if (row.revokedAt !== null) return { kind: "conflict" as const };
        const [updated] = await tx
          .update(deviceCredentials)
          .set({ revokedAt: now, revokedByPersonId: input.personId, revokedReason: "revoked" })
          .where(eq(deviceCredentials.id, row.id))
          .returning();
        if (!updated) throw new Error("device credential update returned no row");
        await tx.insert(events).values(
          toEventRows([
            buildEvent("device.credential_revoked", {
              orgId: input.orgId,
              actorType: "person",
              actorId: input.personId,
              deviceId: input.deviceId,
              correlationId: ulid(),
              payload: { credentialId: row.id, reason: "revoked" },
            }),
          ]),
        );
        return { kind: "ok" as const, row: updated };
      }),
    );
    if (outcome.kind === "not_found") {
      return yield* Effect.fail(notFound(`Device credential ${input.credentialId} not found`));
    }
    if (outcome.kind === "conflict") {
      return yield* Effect.fail(conflict("The device credential is revoked already."));
    }
    return toCredentialView(outcome.row);
  });
