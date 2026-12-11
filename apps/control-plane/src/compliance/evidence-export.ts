import {
  cloudDevices,
  deviceVulnerabilities,
  devices,
  people,
  physicalDevices,
  upgradeAttempts,
} from "@cloudable/schema";
import { desc, eq } from "drizzle-orm";
import { Effect } from "effect";
import { Db } from "../db/layer";
import type { ComplianceSeverity } from "../domain/compliance/types";
import { effectivePosture } from "../domain/device/posture";
import {
  isOpenInNotRunningKernel,
  latestCompletedScans,
  openFindingsFor,
  runningKernelOf,
  toLastCompleted,
} from "../domain/vulnerability-scan/queries";
import { readVulnerabilityScanSettings } from "../domain/vulnerability-scan/settings";
import { deviceScanStatus } from "../domain/vulnerability-scan/status";
import { computeControlMap } from "./control-map";
import { toCsv } from "./csv";
import { evaluateAllChecks } from "./evaluate-all";
import { ageInDays } from "./finding-store";
import { COMPLIANCE_CHECKS } from "./registry";

export interface ControlFindingRow {
  readonly controlId: string;
  readonly controlLabel: string;
  readonly framework: string;
  readonly checkId: string;
  readonly checkLabel: string;
  readonly deviceId: string | null;
  readonly firstSeenAt: Date;
  readonly ageDays: number;
  /**
   * Sourced from the check that produced the finding
   * (`ComplianceCheck.severity` — see `domain/compliance/types.ts`), the one
   * place severity is defined. Every finding under the same check shares
   * it; there is no finer-grained per-finding score.
   */
  readonly severity: ComplianceSeverity;
  readonly detail: Record<string, unknown>;
}

/**
 * Every currently-open finding, one row per (control, finding) pair —
 * a finding whose check evidences two controls appears once under each,
 * matching the "grouped by control, not by time" evidence model. Rows are
 * ordered by control, then check, then device, so the CSV reads as
 * sections without needing blank-line separators.
 */
export const collectOpenFindingsByControl = (
  orgId: string,
): Effect.Effect<ControlFindingRow[], never, Db> =>
  Effect.gen(function* () {
    const controlMap = computeControlMap();
    const evaluations = yield* evaluateAllChecks(orgId);
    const now = new Date();

    const rows: ControlFindingRow[] = [];
    for (const control of controlMap) {
      if (control.evidencedByCheckIds.length === 0) continue;
      for (const evaluation of evaluations) {
        if (!control.evidencedByCheckIds.includes(evaluation.check.id)) continue;
        for (const finding of evaluation.findings) {
          rows.push({
            controlId: control.id,
            controlLabel: control.label,
            framework: control.framework,
            checkId: evaluation.check.id,
            checkLabel: evaluation.check.label,
            deviceId: finding.deviceId,
            firstSeenAt: finding.firstSeenAt,
            ageDays: ageInDays(finding.firstSeenAt, now),
            severity: evaluation.check.severity,
            detail: finding.detail,
          });
        }
      }
    }
    return rows;
  });

/** The main evidence export: every open finding, grouped by control, with full detail. */
export const findingsByControlCsv = (rows: readonly ControlFindingRow[]): string =>
  toCsv(
    [
      "control",
      "control_label",
      "framework",
      "check",
      "check_label",
      "device_id",
      "first_seen_at",
      "open_days",
      "severity",
      "detail",
    ],
    rows.map((row) => [
      row.controlId,
      row.controlLabel,
      row.framework,
      row.checkId,
      row.checkLabel,
      row.deviceId,
      row.firstSeenAt.toISOString(),
      row.ageDays,
      row.severity,
      JSON.stringify(row.detail),
    ]),
  );

/** The named "open findings" export ("Open findings CSV (control, severity, open-since)"). */
export const openFindingsCsv = (rows: readonly ControlFindingRow[]): string =>
  toCsv(
    ["control", "check", "device_id", "severity", "open_since"],
    rows.map((row) => [
      row.controlId,
      row.checkId,
      row.deviceId,
      row.severity,
      row.firstSeenAt.toISOString(),
    ]),
  );

/**
 * The named "asset inventory" export ("Asset inventory
 * CSV (owner, encryption, drift, patch status)"). Drift status comes from
 * the "no undeclared software" check (unit 8) when it's registered, else
 * reports "unknown" rather than guessing. Encryption and patch status are
 * derived from real, already-tracked facts — `cloud_devices.provider` and
 * `upgrade_attempts` — see the inline comments on those two columns below
 * for exactly what each does and does not claim to know.
 */
export const assetInventoryCsv = (orgId: string): Effect.Effect<string, never, Db> =>
  Effect.gen(function* () {
    const db = yield* Db;

    const rows = yield* Effect.promise(() =>
      db
        .select({
          id: devices.id,
          name: devices.name,
          state: devices.state,
          // Null for a device that is not a cloud VM.
          provider: cloudDevices.provider,
          hardeningBaseline: devices.hardeningBaseline,
          ownerEmail: people.email,
          kind: devices.kind,
          posture: devices.posture,
          postureReportedAt: devices.postureReportedAt,
          securityUpdatesPendingSince: devices.securityUpdatesPendingSince,
          // Null for a device that is not a laptop.
          physicalSerial: physicalDevices.serialNumber,
          physicalModel: physicalDevices.model,
          physicalOsVersion: physicalDevices.osVersion,
        })
        .from(devices)
        .leftJoin(cloudDevices, eq(cloudDevices.deviceId, devices.id))
        .leftJoin(physicalDevices, eq(physicalDevices.deviceId, devices.id))
        .leftJoin(people, eq(devices.ownerPersonId, people.id))
        .where(eq(devices.orgId, orgId)),
    );

    const driftCheck = COMPLIANCE_CHECKS.find((check) => check.id === "no-undeclared-software");
    let driftedDeviceIds: ReadonlySet<string> | null = null;
    if (driftCheck) {
      const applies = yield* driftCheck.appliesTo({ orgId });
      const findings = applies ? yield* driftCheck.evaluate({ orgId }) : [];
      driftedDeviceIds = new Set(
        findings.flatMap((finding) => (finding.deviceId ? [finding.deviceId] : [])),
      );
    }

    // Most recent upgrade attempt per device (success or failure) — the
    // real, tracked source for patch status below. `upgrade_attempts` is
    // append-only (see its own table comment), so "most recent by
    // `attemptedAt`" is the row that reflects the device's current image.
    const upgradeRows = yield* Effect.promise(() =>
      db
        .select({
          deviceId: upgradeAttempts.deviceId,
          outcome: upgradeAttempts.outcome,
        })
        .from(upgradeAttempts)
        .where(eq(upgradeAttempts.orgId, orgId))
        .orderBy(desc(upgradeAttempts.attemptedAt)),
    );
    const latestUpgradeByDevice = new Map<string, (typeof upgradeRows)[number]>();
    for (const row of upgradeRows) {
      if (!latestUpgradeByDevice.has(row.deviceId)) {
        latestUpgradeByDevice.set(row.deviceId, row);
      }
    }

    // Vulnerability scanning, from the same rules the console and the compliance check use.
    // "disabled" is an answer, not a gap: the org has not switched scanning on.
    const scanSettings = yield* readVulnerabilityScanSettings(db, orgId).pipe(Effect.orDie);
    const deviceIds = rows.map((device) => device.id);
    const lastScans = yield* latestCompletedScans(db, deviceIds).pipe(Effect.orDie);
    const openFindings = yield* openFindingsFor(db, deviceIds).pipe(Effect.orDie);
    const openBySeverity = (deviceId: string, severity: string): number =>
      openFindings.filter((row) => row.deviceId === deviceId && row.severity === severity).length;
    const exportedAt = new Date();

    return toCsv(
      [
        "device_id",
        "device_name",
        "owner",
        "state",
        "encryption_status",
        "drift_status",
        "patch_status",
        "hardening_baseline",
        "vulnerability_scan_status",
        "last_scan_at",
        "open_critical",
        "open_high",
        // Posture (decision D9). Appended, so the columns before keep their place.
        "kind",
        "os_name",
        "os_version",
        "serial_number",
        "model",
        "disk_encryption_source",
        "firewall",
        "firewall_source",
        "pending_security_updates",
        "security_updates_pending_since",
        "auto_updates",
        "posture_reported_at",
        // The running kernel, and the open findings in a kernel that is installed but not
        // running (shown, but not counted by the check). Appended.
        "running_kernel",
        "open_in_not_running_kernel",
      ],
      rows.map((device) => {
        const posture = effectivePosture({
          posture: device.posture ?? null,
          postureReportedAt: device.postureReportedAt,
          securityUpdatesPendingSince: device.securityUpdatesPendingSince,
          provider: device.provider,
        });
        const reported = posture.reported;
        // "on", "off", or "unknown" when nobody could read it. Never blank for a fact.
        const onOff = (value: boolean | null | undefined) =>
          value === true ? "on" : value === false ? "off" : "unknown";
        return [
          device.id,
          device.name,
          device.ownerEmail ?? "unowned",
          device.state,
          // Real, not guessed: Azure managed disks are encrypted at rest by
          // Storage Service Encryption unconditionally, and
          // `ProvisioningService.azure.ts` never opts out of it — so any
          // `provider: "azure"` device really is encrypted at rest. Any other device
          // says what its own agent read (FileVault on a Mac): "encrypted" or
          // "not_encrypted". Docker and Fake devices have no platform guarantee and
          // their agent cannot tell, so they honestly report "unknown".
          device.provider === "azure"
            ? "encrypted_at_rest"
            : posture.diskEncrypted.value === true
              ? "encrypted"
              : posture.diskEncrypted.value === false
                ? "not_encrypted"
                : "unknown",
          // A Mac reports no software inventory in Phase 1, so the drift check does not look
          // at it. "clean" would claim a look that never happened.
          device.kind !== "cloud"
            ? "not_applicable"
            : driftedDeviceIds === null
              ? "unknown"
              : driftedDeviceIds.has(device.id)
                ? "drifted"
                : "clean",
          // Real, not guessed: reflects the device's own upgrade-attempt
          // history (`upgrade_attempts`). This is the *image* patch level (was
          // the last attempt to move to a newer OS image a success). Live OS
          // package patch state is in the posture columns at the end of the row.
          (() => {
            const latest = latestUpgradeByDevice.get(device.id);
            if (!latest) return "never_upgraded";
            return latest.outcome === "success" ? "up_to_date" : "upgrade_failed";
          })(),
          // What the device's own stamp file said at its last report (docs/hardening.md).
          // "none" is an answer, not a gap: no stamp means the baseline was never applied
          // or did not finish, and an auditor reading the column should see exactly that.
          device.hardeningBaseline ?? "none",
          deviceScanStatus({
            enabled: scanSettings.enabled,
            scanDays: scanSettings.scanDays,
            deviceState: device.state,
            lastCompleted: toLastCompleted(lastScans.get(device.id)),
            now: exportedAt,
          }),
          lastScans.get(device.id)?.finishedAt.toISOString() ?? "",
          openBySeverity(device.id, "critical"),
          openBySeverity(device.id, "high"),
          device.kind,
          reported?.osName ?? "",
          reported?.osVersion ?? device.physicalOsVersion ?? "",
          reported?.serialNumber ?? device.physicalSerial ?? "",
          reported?.model ?? device.physicalModel ?? "",
          // `agent`, `azure_platform`, or empty when nothing could tell.
          posture.diskEncrypted.source ?? "",
          onOff(posture.firewallEnabled.value),
          posture.firewallEnabled.source ?? "",
          reported?.pendingSecurityUpdates ?? "",
          posture.securityUpdatesPendingSince ?? "",
          onOff(reported?.autoUpdatesEnabled),
          posture.reportedAt ?? "",
          runningKernelOf(reported) ?? "",
          openFindings.filter(
            (row) =>
              row.deviceId === device.id &&
              isOpenInNotRunningKernel(row, runningKernelOf(reported)),
          ).length,
        ];
      }),
    );
  });

/**
 * The vulnerabilities export: one row per finding, open and resolved, for every device in the
 * org. Resolved findings are kept for as long as the org's event retention window, which is what
 * lets an auditor see how long a vulnerability took to fix, not only what is open today.
 *
 * Findings of a device that has since been archived are included. The record of what was found
 * and when it was fixed does not stop being evidence because the device was archived.
 */
export const vulnerabilitiesCsv = (orgId: string): Effect.Effect<string, never, Db> =>
  Effect.gen(function* () {
    const db = yield* Db;
    const now = new Date();
    const rows = yield* Effect.promise(() =>
      db
        .select({
          deviceId: devices.id,
          deviceName: devices.name,
          posture: devices.posture,
          finding: deviceVulnerabilities,
        })
        .from(deviceVulnerabilities)
        .innerJoin(devices, eq(deviceVulnerabilities.deviceId, devices.id))
        .where(eq(devices.orgId, orgId))
        .orderBy(devices.name, deviceVulnerabilities.vulnerabilityId),
    );

    return toCsv(
      [
        "device_id",
        "device_name",
        "vulnerability_id",
        "package",
        "ecosystem",
        "installed_version",
        "fixed_version",
        "severity",
        "status",
        "first_seen_at",
        "open_days",
        "fix_available_since",
        "last_seen_at",
        "resolved_at",
        // `yes` for an open finding in a kernel that is installed but not running. It does not
        // count towards the check. Appended.
        "kernel_not_running",
      ],
      rows.map(({ deviceId, deviceName, posture, finding }) => [
        deviceId,
        deviceName,
        finding.vulnerabilityId,
        finding.packageName,
        finding.ecosystem,
        finding.installedVersion,
        finding.fixedVersion ?? "",
        finding.severity,
        finding.resolvedAt ? "resolved" : "open",
        finding.firstSeenAt.toISOString(),
        ageInDays(finding.firstSeenAt, finding.resolvedAt ?? now),
        finding.fixAvailableSince?.toISOString() ?? "",
        finding.lastSeenAt.toISOString(),
        finding.resolvedAt?.toISOString() ?? "",
        isOpenInNotRunningKernel(finding, runningKernelOf(posture ?? null)) ? "yes" : "",
      ]),
    );
  });
