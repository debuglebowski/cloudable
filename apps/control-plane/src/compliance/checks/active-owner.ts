import { devices, people } from "@cloudable/schema";
import { and, eq, notInArray } from "drizzle-orm";
import { Effect } from "effect";
import { Db } from "../../db/layer";
import type { ComplianceCheck, ComplianceFinding } from "../../domain/compliance/types";
import { clearResolvedFindings, upsertFindingFirstSeen } from "../finding-store";

/** Live states — everything except the two archived states. */
const ARCHIVED_STATES: Array<"archived_restorable" | "archived_expired"> = [
  "archived_restorable",
  "archived_expired",
];

/**
 * Check #2 — "Device has an active owner".
 *
 * Fails when a live device has no owner, or its owner has been
 * deactivated — a device always has exactly one owner, always a person.
 *
 * A specific device's archived state is still filtered inside `evaluate`'s
 * query (`notInArray(devices.state, ARCHIVED_STATES)`) rather than
 * `appliesTo` — `appliesTo` gates at the *org* level ("does this org have
 * any live device at all to have an owner question about"), not per
 * device; `evaluate` still excludes individual archived devices from an
 * org that also has live ones.
 */
export const activeOwnerCheck: ComplianceCheck = {
  id: "active-owner",
  label: "Device has an active owner",
  // An unowned or deactivated-owner device is an accountability gap, not
  // an active exposure by itself — medium, not high.
  severity: "medium",
  controlRefs: ["access-management"],

  // Not applicable to an org with no live devices — nothing to have an
  // ownership question about.
  appliesTo: ({ orgId }) =>
    Effect.gen(function* () {
      const db = yield* Db;
      const rows = yield* Effect.tryPromise(() =>
        db
          .select({ id: devices.id })
          .from(devices)
          .where(and(eq(devices.orgId, orgId), notInArray(devices.state, ARCHIVED_STATES)))
          .limit(1),
      ).pipe(Effect.orDie);
      return rows.length > 0;
    }),

  evaluate: ({ orgId }) =>
    Effect.gen(function* () {
      const db = yield* Db;

      const rows = yield* Effect.orDie(
        Effect.tryPromise(() =>
          db
            .select({
              deviceId: devices.id,
              ownerPersonId: devices.ownerPersonId,
              ownerActive: people.active,
            })
            .from(devices)
            .leftJoin(people, eq(devices.ownerPersonId, people.id))
            .where(and(eq(devices.orgId, orgId), notInArray(devices.state, ARCHIVED_STATES))),
        ),
      );

      const findings: ComplianceFinding[] = [];
      const openDeviceIds: string[] = [];
      for (const row of rows) {
        const reason =
          row.ownerPersonId === null
            ? ("no_owner" as const)
            : row.ownerActive === false
              ? ("owner_deactivated" as const)
              : null;
        if (reason === null) continue;

        openDeviceIds.push(row.deviceId);

        const firstSeenAt = yield* upsertFindingFirstSeen({
          checkId: "active-owner",
          orgId,
          deviceId: row.deviceId,
          detailKey: row.deviceId,
        }).pipe(Effect.orDie);

        findings.push({
          checkId: "active-owner",
          orgId,
          deviceId: row.deviceId,
          firstSeenAt,
          detail: { ownerPersonId: row.ownerPersonId, reason },
        });
      }

      // Anything previously open for this check+org that isn't among the
      // devices found just now has resolved (owner assigned/reactivated,
      // or the device was archived) — stop aging it, so a later reopen of
      // the same device id is treated as newly opened.
      yield* clearResolvedFindings("active-owner", orgId, openDeviceIds).pipe(Effect.orDie);

      return findings;
    }),
};
