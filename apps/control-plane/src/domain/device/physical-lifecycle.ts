// ---------------------------------------------------------------------------
// The lifecycle of a physical device (a Mac) after it is added (Mac plan, section 7):
// report it lost, mark it found, archive it. Read-only in Phase 1: nothing here reaches the
// Mac. Each one only takes access away, and each one is recorded (invariant 10).
//
// - Report lost: the audit answer in place of a remote wipe. In one transaction it marks the
//   Mac lost, revokes its device credentials and unused enroll tokens, and revokes the owner's
//   sign-in (console sessions and CLI tokens) and SSH certificates. Then it ends the owner's
//   live terminal, file and SSH sessions.
// - Mark found: clears the lost mark, recorded. Restores nothing. The Mac enrolls again only
//   with a new enroll token, and the owner signs in again.
// - Archive: revokes the Mac's credentials and unused tokens and archives the record. The
//   record stays (invariant 6). Offboarding the owner does the same, through `trigger`.
//
// The caller has already checked who may: `authorizeDevice` with `reportLost` (the owner or an
// admin) or `archive` (the owner; an admin through offboarding). That also refuses a cloud
// device for lost and found.
// ---------------------------------------------------------------------------
import type { ReportLostRevoked } from "@cloudable/contracts";
import type { DomainEvent } from "@cloudable/events";
import type * as schema from "@cloudable/schema";
import {
  events,
  authSession,
  authUser,
  certificates,
  deviceCredentials,
  devices,
  enrollTokens,
  people,
  physicalDevices,
  sessions,
} from "@cloudable/schema";
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { Effect, Schema } from "effect";
import { ulid } from "ulid";
import { Db } from "../../db/layer";
import { toEventRows } from "../../services/EventBus";
import { TunnelRelay } from "../../tunnel/relay";
import { buildEvent } from "../build-event";

type Tx = Parameters<Parameters<PostgresJsDatabase<typeof schema>["transaction"]>[0]>[0];

/**
 * The Mac is not in a state this change applies to: already lost, not lost, or archived.
 * HTTP 409. The message says what is true instead.
 */
export class PhysicalDeviceConflictError extends Schema.TaggedError<PhysicalDeviceConflictError>()(
  "PhysicalDeviceConflictError",
  {
    error: Schema.Struct({
      code: Schema.Literal("already_lost", "not_lost", "device_archived"),
      message: Schema.String,
      requestId: Schema.String,
    }),
  },
) {}

const conflict = (code: PhysicalDeviceConflictError["error"]["code"], message: string) =>
  new PhysicalDeviceConflictError({ error: { code, message, requestId: ulid() } });

const dbTry = <A>(what: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new Error(`${what}: ${String(cause)}`) }).pipe(
    Effect.orDie,
  );

const isArchived = (state: string) =>
  state === "archived_restorable" || state === "archived_expired";

interface Actor {
  // `idp`: SCIM started the offboarding that archives the Mac.
  readonly actorType: "person" | "idp";
  readonly actorId: string;
}

/**
 * Revokes every working credential of the device and every unused, unexpired enroll token, in
 * the caller's transaction, and returns their events. An expired token works no more anyway, so
 * it is left as it is: its status keeps saying why it stopped.
 */
const revokeDeviceAccessInTx = async (
  tx: Tx,
  input: { orgId: string; deviceId: string; actor: Actor; correlationId: string; now: Date },
): Promise<{ credentialIds: string[]; tokenIds: string[]; events: DomainEvent[] }> => {
  const credentials = await tx
    .update(deviceCredentials)
    .set({ revokedAt: input.now, revokedByPersonId: input.actor.actorId, revokedReason: "revoked" })
    .where(and(eq(deviceCredentials.deviceId, input.deviceId), isNull(deviceCredentials.revokedAt)))
    .returning({ id: deviceCredentials.id });
  const tokens = await tx
    .update(enrollTokens)
    .set({ revokedAt: input.now, revokedByPersonId: input.actor.actorId })
    .where(
      and(
        eq(enrollTokens.deviceId, input.deviceId),
        isNull(enrollTokens.usedAt),
        isNull(enrollTokens.revokedAt),
        gt(enrollTokens.expiresAt, input.now),
      ),
    )
    .returning({ id: enrollTokens.id });
  const recorded = {
    orgId: input.orgId,
    deviceId: input.deviceId,
    correlationId: input.correlationId,
    ...input.actor,
  };
  return {
    credentialIds: credentials.map((row) => row.id),
    tokenIds: tokens.map((row) => row.id),
    events: [
      ...credentials.map((row) =>
        buildEvent("device.credential_revoked", {
          ...recorded,
          payload: { credentialId: row.id, reason: "revoked" },
        }),
      ),
      ...tokens.map((row) =>
        buildEvent("device.enroll_token_revoked", { ...recorded, payload: { tokenId: row.id } }),
      ),
    ],
  };
};

interface LockedPhysicalDevice {
  readonly orgId: string;
  readonly ownerPersonId: string | null;
  readonly state: string;
  readonly kind: "cloud" | "physical";
  readonly lostAt: Date | null;
}

const lockPhysicalDevice = async (
  tx: Tx,
  deviceId: string,
): Promise<LockedPhysicalDevice | undefined> => {
  const [row] = await tx
    .select({
      orgId: devices.orgId,
      ownerPersonId: devices.ownerPersonId,
      state: devices.state,
      kind: devices.kind,
      lostAt: physicalDevices.lostAt,
    })
    .from(devices)
    .innerJoin(physicalDevices, eq(physicalDevices.deviceId, devices.id))
    .where(eq(devices.id, deviceId))
    .for("update", { of: [devices, physicalDevices] })
    .limit(1);
  return row;
};

export interface ReportDeviceLostResult {
  readonly revoked: ReportLostRevoked;
}

/**
 * Reports a Mac lost. See the header for what it revokes. Everything but ending live sessions
 * happens in one transaction with its events, so the record cannot disagree with the rows.
 * Live sessions end right after: ending one tears down a network connection, which cannot be
 * part of a database transaction. The owner's sign-in is revoked by then, so no new one opens.
 */
export const reportDeviceLost = (input: {
  deviceId: string;
  orgId: string;
  actorPersonId: string;
  now?: Date;
}): Effect.Effect<ReportDeviceLostResult, PhysicalDeviceConflictError, Db | TunnelRelay> =>
  Effect.gen(function* () {
    const db = yield* Db;
    const now = input.now ?? new Date();
    const actor: Actor = { actorType: "person", actorId: input.actorPersonId };
    const correlationId = ulid();

    const outcome = yield* dbTry("reporting device lost", () =>
      db.transaction(async (tx) => {
        const device = await lockPhysicalDevice(tx, input.deviceId);
        if (!device || device.orgId !== input.orgId) throw new Error("physical device vanished");
        if (device.lostAt !== null) return { kind: "already_lost" as const };
        if (isArchived(device.state)) return { kind: "archived" as const };

        await tx
          .update(physicalDevices)
          .set({ lostAt: now })
          .where(eq(physicalDevices.deviceId, input.deviceId));
        const access = await revokeDeviceAccessInTx(tx, {
          orgId: input.orgId,
          deviceId: input.deviceId,
          actor,
          correlationId,
          now,
        });

        const owner = device.ownerPersonId;
        let certificateIds: string[] = [];
        let sessionIds: string[] = [];
        if (owner !== null) {
          const [person] = await tx
            .select({ email: people.email })
            .from(people)
            .where(eq(people.id, owner))
            .limit(1);
          // Every credential issued before now stops working: CLI tokens and console sessions
          // read from a cookie cache are refused by `credentialsRevokedAt`, and deleting the
          // sessions ends the rest. The same mechanism an email change uses.
          await tx.update(people).set({ credentialsRevokedAt: now }).where(eq(people.id, owner));
          if (person) {
            const users = tx
              .select({ id: authUser.id })
              .from(authUser)
              .where(sql`lower(${authUser.email}) = ${person.email.toLowerCase()}`);
            await tx.delete(authSession).where(inArray(authSession.userId, users));
          }
          const revokedCertificates = await tx
            .update(certificates)
            .set({ revokedAt: now, revokedReason: `device reported lost: ${input.deviceId}` })
            .where(and(eq(certificates.personId, owner), isNull(certificates.revokedAt)))
            .returning({ id: certificates.id });
          certificateIds = revokedCertificates.map((row) => row.id);
          const open = await tx
            .select({ id: sessions.id })
            .from(sessions)
            .where(and(eq(sessions.personId, owner), isNull(sessions.endedAt)));
          sessionIds = open.map((row) => row.id);
        }

        const revoked: ReportLostRevoked = {
          deviceCredentials: access.credentialIds.length,
          enrollTokens: access.tokenIds.length,
          certificates: certificateIds.length,
          sessions: sessionIds.length,
          signIn: owner !== null,
        };
        await tx.insert(events).values(
          toEventRows([
            ...access.events,
            // A certificate is the person's, not the device's: no device on these.
            ...certificateIds.map((certificateId) =>
              buildEvent("access.certificate_revoked", {
                orgId: input.orgId,
                deviceId: null,
                correlationId,
                ...actor,
                payload: { certificateId, reason: `device reported lost: ${input.deviceId}` },
              }),
            ),
            buildEvent("device.reported_lost", {
              orgId: input.orgId,
              deviceId: input.deviceId,
              correlationId,
              ...actor,
              payload: {
                ownerPersonId: owner,
                deviceCredentialsRevoked: revoked.deviceCredentials,
                enrollTokensRevoked: revoked.enrollTokens,
                certificatesRevoked: revoked.certificates,
                sessionsEnded: revoked.sessions,
                signInRevoked: revoked.signIn,
              },
            }),
          ]),
        );
        return { kind: "ok" as const, revoked, sessionIds };
      }),
    );

    if (outcome.kind === "already_lost") {
      return yield* Effect.fail(conflict("already_lost", "This Mac is reported lost already."));
    }
    if (outcome.kind === "archived") {
      return yield* Effect.fail(
        conflict("device_archived", "This Mac is archived. Its access is revoked already."),
      );
    }

    // Each one writes `access.session_ended` and closes the live connection.
    const relay = yield* TunnelRelay;
    for (const sessionId of outcome.sessionIds) {
      yield* relay
        .endSession({ sessionId, orgId: input.orgId, reason: "policy_terminated", actor })
        .pipe(Effect.orDie);
    }
    return { revoked: outcome.revoked };
  });

/**
 * Marks a lost Mac found. Clears `lost_at` and records `device.marked_found`. Restores nothing:
 * credentials and tokens stay revoked, and the owner signs in again as usual.
 */
export const markDeviceFound = (input: {
  deviceId: string;
  orgId: string;
  actorPersonId: string;
}): Effect.Effect<void, PhysicalDeviceConflictError, Db> =>
  Effect.gen(function* () {
    const db = yield* Db;
    const outcome = yield* dbTry("marking device found", () =>
      db.transaction(async (tx) => {
        const device = await lockPhysicalDevice(tx, input.deviceId);
        if (!device || device.orgId !== input.orgId) throw new Error("physical device vanished");
        if (device.lostAt === null) return "not_lost" as const;
        await tx
          .update(physicalDevices)
          .set({ lostAt: null })
          .where(eq(physicalDevices.deviceId, input.deviceId));
        await tx.insert(events).values(
          toEventRows([
            buildEvent("device.marked_found", {
              orgId: input.orgId,
              deviceId: input.deviceId,
              correlationId: ulid(),
              actorType: "person",
              actorId: input.actorPersonId,
              payload: { lostAt: device.lostAt.toISOString() },
            }),
          ]),
        );
        return "ok" as const;
      }),
    );
    if (outcome === "not_lost") {
      return yield* Effect.fail(conflict("not_lost", "This Mac is not reported lost."));
    }
  });

/**
 * Archives a Mac: revokes its credentials and unused enroll tokens, moves it to
 * `archived_restorable` with `archivedAt` set, and records `device.physical_archived`. There is
 * nothing to snapshot or tear down: Cloudable never held the Mac's data. The record stays, and
 * a lost mark stays with it. Fails with `device_archived` when it is archived already.
 */
export const archivePhysicalDevice = (input: {
  deviceId: string;
  orgId: string;
  actorPersonId: string;
  /** Overrides the actor: offboarding records whoever asked for it, a person or SCIM. */
  actor?: Actor;
  trigger: "owner" | "offboarding";
  correlationId?: string;
  now?: Date;
}): Effect.Effect<{ archivedAt: Date }, PhysicalDeviceConflictError, Db> =>
  Effect.gen(function* () {
    const db = yield* Db;
    const now = input.now ?? new Date();
    const actor: Actor = input.actor ?? { actorType: "person", actorId: input.actorPersonId };
    const correlationId = input.correlationId ?? ulid();
    const outcome = yield* dbTry("archiving physical device", () =>
      db.transaction(async (tx) => {
        const device = await lockPhysicalDevice(tx, input.deviceId);
        if (!device || device.orgId !== input.orgId) throw new Error("physical device vanished");
        if (isArchived(device.state)) return "archived" as const;
        const access = await revokeDeviceAccessInTx(tx, {
          orgId: input.orgId,
          deviceId: input.deviceId,
          actor,
          correlationId,
          now,
        });
        await tx
          .update(devices)
          .set({ state: "archived_restorable", archivedAt: now })
          .where(eq(devices.id, input.deviceId));
        await tx.insert(events).values(
          toEventRows([
            ...access.events,
            buildEvent("device.physical_archived", {
              orgId: input.orgId,
              deviceId: input.deviceId,
              correlationId,
              ...actor,
              payload: { trigger: input.trigger },
            }),
          ]),
        );
        return "ok" as const;
      }),
    );
    if (outcome === "archived") {
      return yield* Effect.fail(conflict("device_archived", "This Mac is archived already."));
    }
    return { archivedAt: now };
  });
