import { devices } from "@cloudable/schema";
import { and, eq, isNull, lt, notInArray, or } from "drizzle-orm";
import { Effect } from "effect";
import { Db } from "../../db/layer";
import type { ComplianceCheck, ComplianceFinding } from "../../domain/compliance/types";
import { clearResolvedFindings, upsertFindingFirstSeen } from "../finding-store";

export const CHECK_ID = "devices-reporting";

/**
 * How stale `lastVerifiedAt` must be before a device is flagged as no
 * longer reporting.
 *
 * The control agent polls roughly every 30s with an ETag/version check,
 * backing off exponentially with jitter up to a ~10 minute cap on failure.
 * Five minutes is comfortably more than a
 * single missed poll or a short burst of jittered backoff would explain,
 * but still well inside the ~10 minute backoff cap — so a device that has
 * genuinely stopped reporting (not just backing off from one transient
 * blip) is flagged promptly rather than only after the cap is reached.
 * ~10x the happy-path poll interval, named so the reasoning travels with
 * the number instead of living only in a commit message.
 */
export const REPORTING_STALENESS_THRESHOLD_MINUTES = 5;

/**
 * Devices in these states are not expected to report. An archived device no
 * longer runs a control agent. A stopped one was switched off on purpose by its
 * owner or an admin, a recorded action (`device.stopped`), so its silence is
 * expected, not a gap. Once it is started its agent checks in again within a
 * poll or two.
 */
const NOT_EXPECTED_TO_REPORT_STATES = [
  "archived_restorable",
  "archived_expired",
  "stopped",
] as const;

const thresholdCutoff = (now: Date): Date =>
  new Date(now.getTime() - REPORTING_STALENESS_THRESHOLD_MINUTES * 60_000);

/** Single-row version of this check's own staleness rule, for callers (like
 * `TunnelServer.mintSession`) that already have one fetched device row in
 * hand rather than querying many at once. */
export function isDeviceStale(
  device: { lastVerifiedAt: Date | null; createdAt: Date },
  now: Date,
): boolean {
  const cutoff = thresholdCutoff(now);
  return device.lastVerifiedAt ? device.lastVerifiedAt < cutoff : device.createdAt < cutoff;
}

/**
 * Check #6 — "Devices are reporting". Deliberately NOT an event query: it
 * reads current state directly off the `devices` table,
 * since a device that has *stopped* emitting anything is exactly the
 * failure mode an events-only query would miss.
 */
export const devicesReportingCheck: ComplianceCheck = {
  id: CHECK_ID,
  label: "Devices are reporting",
  // A device that has stopped checking in is a visibility gap worth
  // investigating, but the lowest-stakes of the v1 checks on its own — low.
  severity: "low",
  controlRefs: ["asset-management"],

  // Always applicable: any org with a live fleet expects it to check in,
  // and an org with no live devices simply has nothing to flag below.
  appliesTo: () => Effect.succeed(true),

  evaluate: ({ orgId }) =>
    Effect.gen(function* () {
      const db = yield* Db;
      const now = new Date();
      const cutoff = thresholdCutoff(now);

      const stale = yield* Effect.promise(() =>
        db
          .select({ id: devices.id, lastVerifiedAt: devices.lastVerifiedAt })
          .from(devices)
          .where(
            and(
              eq(devices.orgId, orgId),
              notInArray(devices.state, [...NOT_EXPECTED_TO_REPORT_STATES]),
              or(
                // Reported before, but has since gone stale.
                lt(devices.lastVerifiedAt, cutoff),
                // Never reported at all — only stale once it's been in the
                // fleet long enough that a first check-in was actually due.
                // Without the `createdAt` guard, every device still in
                // `provisioning` (lastVerifiedAt is null until the agent's
                // first poll) would fail this check the instant it's
                // created, before the agent has had any chance to report.
                and(isNull(devices.lastVerifiedAt), lt(devices.createdAt, cutoff)),
              ),
            ),
          ),
      );

      const findings: ComplianceFinding[] = [];
      for (const device of stale) {
        const firstSeenAt = yield* upsertFindingFirstSeen({
          checkId: CHECK_ID,
          orgId,
          deviceId: device.id,
          detailKey: device.id,
        }).pipe(Effect.orDie);

        findings.push({
          checkId: CHECK_ID,
          orgId,
          deviceId: device.id,
          firstSeenAt,
          detail: {
            lastVerifiedAt: device.lastVerifiedAt ? device.lastVerifiedAt.toISOString() : null,
            thresholdMinutes: REPORTING_STALENESS_THRESHOLD_MINUTES,
          },
        });
      }

      yield* clearResolvedFindings(
        CHECK_ID,
        orgId,
        stale.map((device) => device.id),
      ).pipe(Effect.orDie);

      return findings;
    }),
};
