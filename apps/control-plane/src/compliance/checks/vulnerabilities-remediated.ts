import { devices, physicalDevices } from "@cloudable/schema";
import { and, eq, notInArray } from "drizzle-orm";
import { Effect } from "effect";
import { Db } from "../../db/layer";
import type { ComplianceCheck, ComplianceFinding } from "../../domain/compliance/types";
import {
  isOpenInNotRunningKernel,
  latestCompletedScans,
  latestScans,
  openFindingsFor,
  runningKernelOf,
  toLastCompleted,
} from "../../domain/vulnerability-scan/queries";
import {
  readEnabledSettingUpdatedAt,
  readVulnerabilityScanSettings,
} from "../../domain/vulnerability-scan/settings";
import {
  isDbStale,
  isScanFresh,
  neverScannedGraceEndsAt,
  overdueFixes,
} from "../../domain/vulnerability-scan/status";
import { clearResolvedFindings, upsertFindingFirstSeen } from "../finding-store";

export const CHECK_ID = "vulnerabilities-remediated";

const ARCHIVED_STATES: Array<"archived_restorable" | "archived_expired"> = [
  "archived_restorable",
  "archived_expired",
];

/** How many overdue CVE ids a finding names. The full list is in the vulnerabilities export. */
const OVERDUE_SAMPLE = 10;

export type VulnerabilityFindingReason =
  | "fix_overdue"
  | "scan_overdue"
  | "never_scanned"
  | "database_stale";

/**
 * Check #7 — "Vulnerabilities are fixed on time".
 *
 * One finding per device, with the reasons it fails in `detail.reasons`. It evidences
 * vulnerability management: that scans happen on schedule against a current database, and that
 * known vulnerabilities with a fix available are fixed inside the window the org set.
 *
 * What makes a device fail:
 * - `fix_overdue`: a Critical or High vulnerability with a fix available has been open longer
 *   than its window (7 and 30 days by default). The clock starts when a fix first exists, so a
 *   fix published for something found long ago does not read as that long of neglect.
 *   Vulnerabilities with no fix are shown everywhere else but never fail this: there is nothing
 *   the admin can do about them. Medium and Low never fail it either. Applies to every device
 *   that is not archived, running or not, because the vulnerability is on the disk either way.
 *   One exception: a finding in a package of a kernel that is installed but not running (Ubuntu
 *   keeps the previous kernel as a boot fallback) does not count. Its code is on disk but not
 *   running. It stays open and visible, and the finding detail counts it. Judged against the
 *   kernel the device's posture says runs now, so booting into that kernel makes it count. A
 *   device whose agent does not report its kernel has nothing excluded.
 * - `scan_overdue`, `never_scanned`, `database_stale`: the scan itself is not keeping up. These
 *   apply to RUNNING devices only. A stopped device cannot be scanned, so it is not failed for
 *   it. It scans after its next boot, and `devices-reporting` is the check that notices it has
 *   gone quiet. A device that has never been scanned gets 24 hours from the later of its
 *   creation and the moment scanning was switched on.
 *
 * Not applicable while scanning is off for the org. Severity is `high`: severity here is per
 * check, not per finding, and an unremediated Critical or High is the most serious thing this
 * product reports.
 *
 * "No findings" is not "no vulnerabilities". The scanner only knows vulnerabilities that are in
 * its database, in operating system packages. A passing check says the process is working.
 *
 * Macs too, with the same rules and windows. A Mac scans its Homebrew formulae with `brew vulns`;
 * apps and casks are not scanned, and macOS itself is the OS-patched posture check's. Two Mac
 * cases get no scan-timing reasons, only `fix_overdue`: a Mac reported lost (it cannot report,
 * like a stopped device), and a Mac whose latest scan found no Homebrew (`homebrew_missing`):
 * there is nothing on it for this scan to check.
 */
export const vulnerabilitiesRemediatedCheck: ComplianceCheck = {
  id: CHECK_ID,
  label: "Vulnerabilities are fixed on time",
  severity: "high",
  controlRefs: ["vulnerability-management"],

  appliesTo: ({ orgId }) =>
    Effect.gen(function* () {
      const db = yield* Db;
      const settings = yield* readVulnerabilityScanSettings(db, orgId).pipe(Effect.orDie);
      if (!settings.enabled) return false;
      // Scanning on, but no devices: not applicable, rather than a pass for a check that looked
      // at nothing.
      const live = yield* Effect.tryPromise(() =>
        db
          .select({ id: devices.id })
          .from(devices)
          .where(and(eq(devices.orgId, orgId), notInArray(devices.state, ARCHIVED_STATES)))
          .limit(1),
      ).pipe(Effect.orDie);
      return live.length > 0;
    }),

  evaluate: ({ orgId }) =>
    Effect.gen(function* () {
      const db = yield* Db;
      const now = new Date();

      const settings = yield* readVulnerabilityScanSettings(db, orgId).pipe(Effect.orDie);
      const enabledSince = yield* readEnabledSettingUpdatedAt(db, orgId).pipe(Effect.orDie);

      const fleet = yield* Effect.tryPromise(() =>
        db
          .select({
            id: devices.id,
            kind: devices.kind,
            state: devices.state,
            createdAt: devices.createdAt,
            posture: devices.posture,
            lostAt: physicalDevices.lostAt,
          })
          .from(devices)
          .leftJoin(physicalDevices, eq(physicalDevices.deviceId, devices.id))
          .where(and(eq(devices.orgId, orgId), notInArray(devices.state, ARCHIVED_STATES))),
      ).pipe(Effect.orDie);
      const ids = fleet.map((device) => device.id);

      const completed = yield* latestCompletedScans(db, ids).pipe(Effect.orDie);
      const latest = yield* latestScans(db, ids).pipe(Effect.orDie);
      const open = yield* openFindingsFor(db, ids).pipe(Effect.orDie);
      const openByDevice = new Map<string, typeof open>();
      for (const row of open) {
        const list = openByDevice.get(row.deviceId);
        if (list) list.push(row);
        else openByDevice.set(row.deviceId, [row]);
      }

      const findings: ComplianceFinding[] = [];
      const failingDeviceIds: string[] = [];

      for (const device of fleet) {
        const reasons: VulnerabilityFindingReason[] = [];
        const lastScan = toLastCompleted(completed.get(device.id));
        const runningKernel = runningKernelOf(device.posture);
        const deviceOpen = openByDevice.get(device.id) ?? [];
        // Findings in a kernel that is installed but not running are shown, not counted.
        const notRunning = deviceOpen.filter((row) => isOpenInNotRunningKernel(row, runningKernel));
        const counted = deviceOpen.filter((row) => !isOpenInNotRunningKernel(row, runningKernel));
        const toCheckInput = (rows: typeof deviceOpen) =>
          rows.map((row) => ({
            vulnerabilityId: row.vulnerabilityId,
            severity: row.severity,
            fixedVersion: row.fixedVersion,
            fixAvailableSince: row.fixAvailableSince,
          }));
        const overdue = overdueFixes(toCheckInput(counted), settings.remediationDays, now);
        if (overdue.length > 0) reasons.push("fix_overdue");

        // A lost Mac cannot report, and a Mac with no Homebrew has nothing for the scan to check.
        const macOutOfReach =
          device.kind === "physical" &&
          (device.lostAt !== null || latest.get(device.id)?.failureReason === "homebrew_missing");
        if (device.state === "running" && !macOutOfReach) {
          if (lastScan) {
            if (!isScanFresh(lastScan, settings.scanDays, now)) reasons.push("scan_overdue");
            else if (isDbStale(lastScan)) reasons.push("database_stale");
          } else {
            const since = new Date(
              Math.max(device.createdAt.getTime(), enabledSince?.getTime() ?? 0),
            );
            if (now.getTime() > neverScannedGraceEndsAt(since).getTime()) {
              reasons.push("never_scanned");
            }
          }
        }

        if (reasons.length === 0) continue;

        failingDeviceIds.push(device.id);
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
            reasons,
            lastScanAt: lastScan ? lastScan.finishedAt.toISOString() : null,
            dbBuiltAt: lastScan?.dbBuiltAt ? lastScan.dbBuiltAt.toISOString() : null,
            remediationDays: settings.remediationDays,
            overdueFixes: overdue.length,
            overdue: overdue.slice(0, OVERDUE_SAMPLE),
            runningKernel,
            // Open findings in a kernel that is installed but not running, and how many of them
            // would be overdue. Not in `overdueFixes`; listed in the vulnerabilities export.
            notRunningKernel: {
              open: notRunning.length,
              overdueFixes: overdueFixes(toCheckInput(notRunning), settings.remediationDays, now)
                .length,
            },
          },
        });
      }

      yield* clearResolvedFindings(CHECK_ID, orgId, failingDeviceIds).pipe(Effect.orDie);
      return findings;
    }),
};
