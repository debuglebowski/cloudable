// ---------------------------------------------------------------------------
// Deactivating and reactivating a person. Shared by an admin's change in the
// console or CLI and by SCIM.
//
// Deactivating signs the person out everywhere, in one transaction with the
// flag: console sessions and CLI tokens (`credentialsRevokedAt`, the same
// mechanism an email change uses), and their SSH certificates. Their live
// terminal, file and SSH sessions end right after, through the tunnel relay:
// ending one closes a network connection, which cannot be part of a
// transaction. Nothing new can open by then, since sign-in is refused.
//
// Reactivating only lets them sign in again. Nothing revoked comes back.
// ---------------------------------------------------------------------------
import type { DomainEvent } from "@cloudable/events";
import { authSession, authUser, certificates, people, sessions } from "@cloudable/schema";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { Db } from "../../db/layer";
import { EventBus } from "../../services/EventBus";
import { TunnelRelay } from "../../tunnel/relay";
import { buildEvent } from "../build-event";
import type { PersonRow } from "./people";

/** Who made the change, as recorded on its events. SCIM records as the identity provider. */
export interface PersonChangeActor {
  readonly actorType: "person" | "idp";
  readonly actorId: string;
}

export interface PersonActiveChange {
  readonly row: PersonRow;
  /** False when the person already had the asked-for state. Nothing was written then. */
  readonly changed: boolean;
  readonly certificateIds: ReadonlyArray<string>;
  readonly sessionIds: ReadonlyArray<string>;
}

type PersonTransaction = Parameters<Parameters<Db["Type"]["transaction"]>[0]>[0];

export async function changeActiveInTransaction(
  tx: PersonTransaction,
  existing: PersonRow,
  active: boolean,
  reason: string,
): Promise<PersonActiveChange> {
  if (existing.active === active) {
    return { row: existing, changed: false, certificateIds: [], sessionIds: [] };
  }
  const now = new Date();
  const [row] = await tx
    .update(people)
    .set(
      active
        ? { active: true, deactivatedAt: null }
        : { active: false, deactivatedAt: now, credentialsRevokedAt: now },
    )
    .where(eq(people.id, existing.id))
    .returning();
  if (!row) throw new Error(`person ${existing.id} vanished`);
  if (active) return { row, changed: true, certificateIds: [], sessionIds: [] };

  const users = tx
    .select({ id: authUser.id })
    .from(authUser)
    .where(sql`lower(${authUser.email}) = ${existing.email.toLowerCase()}`);
  await tx.delete(authSession).where(inArray(authSession.userId, users));
  const revoked = await tx
    .update(certificates)
    .set({ revokedAt: now, revokedReason: reason })
    .where(and(eq(certificates.personId, existing.id), isNull(certificates.revokedAt)))
    .returning({ id: certificates.id });
  const open = await tx
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(eq(sessions.personId, existing.id), isNull(sessions.endedAt)));
  return {
    row,
    changed: true,
    certificateIds: revoked.map((r) => r.id),
    sessionIds: open.map((r) => r.id),
  };
}

export const activeChangeEvents = (
  change: PersonActiveChange,
  actor: PersonChangeActor,
  correlationId: string,
  reason: string,
): DomainEvent[] => {
  if (!change.changed) return [];
  const { row } = change;
  const base = { orgId: row.orgId, deviceId: null, correlationId, ...actor };
  return row.active
    ? [
        buildEvent("person.activated", {
          ...base,
          payload: { personId: row.id, role: row.role, approver: row.approver },
        }),
      ]
    : [
        // A certificate is the person's, not a device's: no device on these.
        ...change.certificateIds.map((certificateId) =>
          buildEvent("access.certificate_revoked", {
            ...base,
            payload: { certificateId, reason },
          }),
        ),
        buildEvent("person.deactivated", {
          ...base,
          payload: {
            source: row.source,
            personId: row.id,
            certificatesRevoked: change.certificateIds.length,
            sessionsEnded: change.sessionIds.length,
          },
        }),
      ];
};

export const endPersonSessions = (change: PersonActiveChange, actor: PersonChangeActor) =>
  Effect.gen(function* () {
    if (change.sessionIds.length === 0) return;
    const { row } = change;
    const relay = yield* TunnelRelay;
    for (const sessionId of change.sessionIds) {
      yield* relay
        .endSession({ sessionId, orgId: row.orgId, reason: "policy_terminated", actor })
        .pipe(
          Effect.catchAll((error) =>
            Effect.logWarning(`person ${row.id}: session ${sessionId} did not end: ${error}`),
          ),
        );
    }
  });

export const recordActiveChange = (
  change: PersonActiveChange,
  actor: PersonChangeActor,
  correlationId: string,
  reason: string,
) =>
  Effect.gen(function* () {
    if (!change.changed) return;
    const bus = yield* EventBus;
    yield* bus.publish(activeChangeEvents(change, actor, correlationId, reason)).pipe(Effect.orDie);
    yield* endPersonSessions(change, actor);
  });
