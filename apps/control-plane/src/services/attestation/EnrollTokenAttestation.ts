// ---------------------------------------------------------------------------
// Enrollment `AttestationMethod`s (decision D8). Two of them, both backed by the database:
//
// - `enroll_token`: a single-use key a person created for one device. Presenting it spends
//   it and issues the device its own credential, in one transaction. A second use fails.
// - `device_credential`: what the device attests with from then on. Works until revoked.
//
// They sit beside the legacy stateless `join_token` (JoinTokenAttestation.ts), which still
// works for devices that hold one. Neither changes it.
//
// Every rejection names the token's or credential's own org and device when the row exists,
// so `agent.attestation_failed` is attributed to the right device. The `reason` never echoes
// the secret.
// ---------------------------------------------------------------------------
import { DEVICE_CREDENTIAL_PREFIX, ENROLL_TOKEN_PREFIX } from "@cloudable/contracts";
import type { DomainEvent } from "@cloudable/events";
import { events, deviceCredentials, devices, enrollTokens } from "@cloudable/schema";
import { and, eq, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { ulid } from "ulid";
import type { Db } from "../../db/layer";
import { buildEvent } from "../../domain/build-event";
import { toEventRows } from "../EventBus";
import { AttestationError, type AttestationMethod, type DeviceIdentity } from "./AttestationMethod";
import { hasShape, hashSecret, newDeviceCredential } from "./enroll-secrets";

type Database = Db["Type"];

/** `actorId` for a credential the system replaced, not a person. */
export const ENROLLMENT_ACTOR_ID = "enrollment";

const notSupported = () =>
  Effect.fail(
    new AttestationError({
      reason: "not_supported",
      cause: "Created by a person through the devices API, not through this port.",
    }),
  );

type EnrollOutcome =
  | { readonly ok: true; readonly identity: DeviceIdentity }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly orgId?: string;
      readonly deviceId?: string;
    };

/**
 * Spends one enroll token. All checks and writes happen under a row lock on the token, so two
 * agents racing with the same token cannot both get a credential: the second one sees `used_at`.
 */
const spendEnrollToken = (db: Database, token: string, now: Date): Promise<EnrollOutcome> =>
  db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        id: enrollTokens.id,
        orgId: enrollTokens.orgId,
        deviceId: enrollTokens.deviceId,
        expiresAt: enrollTokens.expiresAt,
        usedAt: enrollTokens.usedAt,
        revokedAt: enrollTokens.revokedAt,
        deviceState: devices.state,
      })
      .from(enrollTokens)
      .innerJoin(devices, eq(devices.id, enrollTokens.deviceId))
      .where(eq(enrollTokens.tokenHash, hashSecret(token)))
      .for("update", { of: enrollTokens })
      .limit(1);
    if (!row) return { ok: false, reason: "unknown_token" };
    const claim = { orgId: row.orgId, deviceId: row.deviceId };
    if (row.revokedAt !== null) return { ok: false, reason: "token_revoked", ...claim };
    if (row.usedAt !== null) return { ok: false, reason: "token_used", ...claim };
    if (row.expiresAt.getTime() <= now.getTime()) {
      return { ok: false, reason: "token_expired", ...claim };
    }
    // Checked here, before the token is spent: a token for an archived device stays unused.
    if (row.deviceState.startsWith("archived")) {
      return { ok: false, reason: "device_archived", ...claim };
    }

    await tx.update(enrollTokens).set({ usedAt: now }).where(eq(enrollTokens.id, row.id));

    // One working credential per device. Enrolling again ends the old one.
    const replaced = await tx
      .update(deviceCredentials)
      .set({ revokedAt: now, revokedReason: "replaced" })
      .where(and(eq(deviceCredentials.deviceId, row.deviceId), isNull(deviceCredentials.revokedAt)))
      .returning({ id: deviceCredentials.id });

    const credential = newDeviceCredential();
    const [issued] = await tx
      .insert(deviceCredentials)
      .values({
        orgId: row.orgId,
        deviceId: row.deviceId,
        enrollTokenId: row.id,
        credentialHash: hashSecret(credential),
        createdAt: now,
      })
      .returning({ id: deviceCredentials.id });
    if (!issued) throw new Error("device credential insert returned no row");

    // All tier 1, so the logging-tier filter would keep every one; written in this
    // transaction so the record cannot disagree with the rows.
    const correlationId = ulid();
    const asAgent = {
      orgId: row.orgId,
      actorType: "agent" as const,
      actorId: row.deviceId,
      deviceId: row.deviceId,
      correlationId,
    };
    const batch: DomainEvent[] = [
      ...replaced.map((old) =>
        buildEvent("device.credential_revoked", {
          ...asAgent,
          actorType: "system",
          actorId: ENROLLMENT_ACTOR_ID,
          payload: { credentialId: old.id, reason: "replaced" },
        }),
      ),
      buildEvent("device.enroll_token_used", {
        ...asAgent,
        payload: { tokenId: row.id, credentialId: issued.id },
      }),
      buildEvent("device.credential_issued", {
        ...asAgent,
        payload: { credentialId: issued.id, tokenId: row.id },
      }),
    ];
    await tx.insert(events).values(toEventRows(batch));

    return {
      ok: true,
      identity: { orgId: row.orgId, deviceId: row.deviceId, issuedCredential: credential },
    };
  });

export const enrollTokenAttestation = (db: Database): AttestationMethod => ({
  method: "enroll_token",
  issueCredential: notSupported,
  verifyCredential: (credential) =>
    Effect.gen(function* () {
      if (!hasShape(credential, ENROLL_TOKEN_PREFIX)) {
        return yield* Effect.fail(new AttestationError({ reason: "malformed_credential" }));
      }
      const outcome = yield* Effect.tryPromise({
        try: () => spendEnrollToken(db, credential, new Date()),
        catch: (cause) => new Error(`enroll token lookup failed: ${String(cause)}`),
      }).pipe(Effect.orDie);
      if (!outcome.ok) {
        return yield* Effect.fail(
          new AttestationError({
            reason: outcome.reason,
            ...(outcome.orgId ? { claimedOrgId: outcome.orgId } : {}),
            ...(outcome.deviceId ? { claimedDeviceId: outcome.deviceId } : {}),
          }),
        );
      }
      return outcome.identity;
    }),
});

export const deviceCredentialAttestation = (db: Database): AttestationMethod => ({
  method: "device_credential",
  issueCredential: notSupported,
  verifyCredential: (credential) =>
    Effect.gen(function* () {
      if (!hasShape(credential, DEVICE_CREDENTIAL_PREFIX)) {
        return yield* Effect.fail(new AttestationError({ reason: "malformed_credential" }));
      }
      const hash = hashSecret(credential);
      const [row] = yield* Effect.tryPromise({
        try: () =>
          db
            .select({
              id: deviceCredentials.id,
              orgId: deviceCredentials.orgId,
              deviceId: deviceCredentials.deviceId,
              revokedAt: deviceCredentials.revokedAt,
              revokedReason: deviceCredentials.revokedReason,
            })
            .from(deviceCredentials)
            .where(eq(deviceCredentials.credentialHash, hash))
            .limit(1),
        catch: (cause) => new Error(`device credential lookup failed: ${String(cause)}`),
      }).pipe(Effect.orDie);
      if (!row) {
        return yield* Effect.fail(new AttestationError({ reason: "unknown_credential" }));
      }
      if (row.revokedAt !== null) {
        return yield* Effect.fail(
          new AttestationError({
            reason: row.revokedReason === "replaced" ? "credential_replaced" : "credential_revoked",
            claimedOrgId: row.orgId,
            claimedDeviceId: row.deviceId,
          }),
        );
      }
      // Guarded on `revoked_at` again: a revoke that lands between the read and here wins.
      const touched = yield* Effect.tryPromise({
        try: () =>
          db
            .update(deviceCredentials)
            .set({ lastUsedAt: new Date() })
            .where(and(eq(deviceCredentials.id, row.id), isNull(deviceCredentials.revokedAt)))
            .returning({ id: deviceCredentials.id }),
        catch: (cause) => new Error(`device credential update failed: ${String(cause)}`),
      }).pipe(Effect.orDie);
      if (touched.length === 0) {
        return yield* Effect.fail(
          new AttestationError({
            reason: "credential_revoked",
            claimedOrgId: row.orgId,
            claimedDeviceId: row.deviceId,
          }),
        );
      }
      return { orgId: row.orgId, deviceId: row.deviceId } satisfies DeviceIdentity;
    }),
});
