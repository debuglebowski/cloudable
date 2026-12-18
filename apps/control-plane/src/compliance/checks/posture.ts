import type { DevicePostureView } from "@cloudable/contracts";
import { cloudDevices, devices } from "@cloudable/schema";
import { type SQL, and, eq, notInArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Db } from "../../db/layer";
import type {
  ComplianceCheck,
  ComplianceFinding,
  ComplianceSeverity,
} from "../../domain/compliance/types";
import { effectivePosture } from "../../domain/device/posture";
import { clearResolvedFindings, upsertFindingFirstSeen } from "../finding-store";

/**
 * Posture checks (decision D9): disk encryption, firewall, OS patches, automatic updates,
 * SIP and Gatekeeper, screen lock, duplicate app copies on a Mac. Each reads the posture the agent last reported, through
 * `effectivePosture`, so an Azure device's platform encryption and network security group
 * count. Current state, not events, like `devices-reporting`. One finding per device,
 * `detailKey` the device id, every reason in `detail.reasons`.
 *
 * What a device that cannot show the fact counts as, the same for every posture check:
 * - A fact that fails (`false`, or updates overdue) fails on every device that is not
 *   archived, running or stopped. A stopped device still has the disk it had.
 * - A fact that is unknown fails only on a RUNNING device: `not_reported` when its agent has
 *   never sent a posture (an older agent), `unknown` when it sent one without this fact. A
 *   device gets 24 hours from creation before `not_reported`, like `never_scanned`. A stopped
 *   device cannot report, and `devices-reporting` is the check that notices a quiet one.
 *
 * See `docs/compliance.md`, "Posture checks".
 */

/** How long security updates may stay pending before "OS patched" fails. */
export const SECURITY_UPDATE_WINDOW_DAYS = 14;
/** How long a new device has to send its first posture before it counts as not reported. */
export const POSTURE_GRACE_HOURS = 24;

const DAY_MS = 24 * 60 * 60 * 1000;

const ARCHIVED_STATES: Array<"archived_restorable" | "archived_expired"> = [
  "archived_restorable",
  "archived_expired",
];

export interface PostureDevice {
  readonly id: string;
  readonly state: string;
  readonly createdAt: Date;
  readonly view: DevicePostureView;
}

/** What one check says about one device. `unknown`: the fact is not there to judge. */
export type PostureVerdict =
  | { readonly kind: "pass" }
  | { readonly kind: "fail"; readonly reasons: readonly string[] }
  | { readonly kind: "unknown" };

const pass: PostureVerdict = { kind: "pass" };
const unknown: PostureVerdict = { kind: "unknown" };
const fail = (...reasons: string[]): PostureVerdict => ({ kind: "fail", reasons });

/** The reasons a device fails, or null when it does not. The rule above, in one place. */
export const postureFindingReasons = (
  device: PostureDevice,
  verdict: PostureVerdict,
  now: Date,
): readonly string[] | null => {
  if (verdict.kind === "pass") return null;
  if (verdict.kind === "fail") return verdict.reasons;
  if (device.state !== "running") return null;
  if (device.view.reported !== null) return ["unknown"];
  const graceEnds = device.createdAt.getTime() + POSTURE_GRACE_HOURS * 60 * 60 * 1000;
  return now.getTime() >= graceEnds ? ["not_reported"] : null;
};

interface PostureCheckSpec {
  readonly id: string;
  readonly label: string;
  readonly severity: ComplianceSeverity;
  readonly controlRefs: string[];
  /** Narrows which org devices the check is about. Absent: every device that is not archived. */
  readonly deviceFilter?: SQL;
  readonly judge: (device: PostureDevice, now: Date) => PostureVerdict;
  /** The facts an auditor needs beside the reasons. */
  readonly detail: (device: PostureDevice) => Record<string, unknown>;
}

const loadDevices = (orgId: string, filter: SQL | undefined) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* Effect.tryPromise(() =>
      db
        .select({
          id: devices.id,
          state: devices.state,
          createdAt: devices.createdAt,
          posture: devices.posture,
          postureReportedAt: devices.postureReportedAt,
          securityUpdatesPendingSince: devices.securityUpdatesPendingSince,
          provider: cloudDevices.provider,
        })
        .from(devices)
        .leftJoin(cloudDevices, eq(cloudDevices.deviceId, devices.id))
        .where(and(eq(devices.orgId, orgId), notInArray(devices.state, ARCHIVED_STATES), filter)),
    ).pipe(Effect.orDie);
    return rows.map(
      (row): PostureDevice => ({
        id: row.id,
        state: row.state,
        createdAt: row.createdAt,
        view: effectivePosture({
          posture: row.posture ?? null,
          postureReportedAt: row.postureReportedAt,
          securityUpdatesPendingSince: row.securityUpdatesPendingSince,
          provider: row.provider,
        }),
      }),
    );
  });

const makePostureCheck = (spec: PostureCheckSpec): ComplianceCheck => ({
  id: spec.id,
  label: spec.label,
  severity: spec.severity,
  controlRefs: spec.controlRefs,

  appliesTo: ({ orgId }) =>
    Effect.gen(function* () {
      const db = yield* Db;
      const rows = yield* Effect.tryPromise(() =>
        db
          .select({ id: devices.id })
          .from(devices)
          .where(
            and(
              eq(devices.orgId, orgId),
              notInArray(devices.state, ARCHIVED_STATES),
              spec.deviceFilter,
            ),
          )
          .limit(1),
      ).pipe(Effect.orDie);
      return rows.length > 0;
    }),

  evaluate: ({ orgId }) =>
    Effect.gen(function* () {
      const now = new Date();
      const live = yield* loadDevices(orgId, spec.deviceFilter);
      const findings: ComplianceFinding[] = [];
      const open: string[] = [];
      for (const device of live) {
        const reasons = postureFindingReasons(device, spec.judge(device, now), now);
        if (!reasons) continue;
        open.push(device.id);
        const firstSeenAt = yield* upsertFindingFirstSeen({
          checkId: spec.id,
          orgId,
          deviceId: device.id,
          detailKey: device.id,
        }).pipe(Effect.orDie);
        findings.push({
          checkId: spec.id,
          orgId,
          deviceId: device.id,
          firstSeenAt,
          detail: { reasons, ...spec.detail(device) },
        });
      }
      yield* clearResolvedFindings(spec.id, orgId, open).pipe(Effect.orDie);
      return findings;
    }),
});

const flag = (value: boolean | null | undefined, reason: string): PostureVerdict =>
  value === true ? pass : value === false ? fail(reason) : unknown;

/** Judges the effective disk encryption fact. Exported for the unit test. */
export const judgeDiskEncrypted = (device: PostureDevice): PostureVerdict =>
  flag(device.view.diskEncrypted.value, "not_encrypted");

export const judgeFirewall = (device: PostureDevice): PostureVerdict =>
  flag(device.view.firewallEnabled.value, "firewall_off");

export const judgeAutoUpdates = (device: PostureDevice): PostureVerdict =>
  flag(device.view.reported?.autoUpdatesEnabled, "auto_updates_off");

/**
 * Fails when security updates have been pending for longer than the window. The clock is
 * `securityUpdatesPendingSince`: the first report that showed any, kept while some remain.
 */
export const judgeOsPatched = (device: PostureDevice, now: Date): PostureVerdict => {
  const since = device.view.securityUpdatesPendingSince;
  if (since !== null) {
    const overdue =
      now.getTime() - new Date(since).getTime() > SECURITY_UPDATE_WINDOW_DAYS * DAY_MS;
    return overdue ? fail("security_updates_overdue") : pass;
  }
  return device.view.reported?.pendingSecurityUpdates == null ? unknown : pass;
};

export const judgeSipGatekeeper = (device: PostureDevice): PostureVerdict => {
  const sip = device.view.reported?.sipEnabled;
  const gatekeeper = device.view.reported?.gatekeeperEnabled;
  const reasons = [
    ...(sip === false ? ["sip_off"] : []),
    ...(gatekeeper === false ? ["gatekeeper_off"] : []),
  ];
  if (reasons.length > 0) return fail(...reasons);
  return sip === true && gatekeeper === true ? pass : unknown;
};

export const judgeScreenLock = (device: PostureDevice): PostureVerdict =>
  flag(device.view.reported?.screenLockEnabled, "screen_lock_off");

/** Fails when a Mac has an app at two or more paths. */
export const judgeAppCopies = (device: PostureDevice): PostureVerdict => {
  const appCopies = device.view.reported?.appCopies;
  if (appCopies == null) return unknown;
  return appCopies.length > 0 ? fail("duplicate_app_copies") : pass;
};

const isDarwin = sql`${devices.posture}->>'platform' = 'darwin'`;
const reportsScreenLock = sql`${devices.posture}->>'platform' = 'darwin' AND ${devices.posture}->>'screenLockEnabled' IS NOT NULL`;
const reportsAppCopies = sql`${devices.posture}->>'platform' = 'darwin' AND jsonb_typeof(${devices.posture}->'appCopies') = 'array'`;

export const diskEncryptedCheck = makePostureCheck({
  id: "disk-encrypted",
  label: "Disks are encrypted",
  severity: "high",
  controlRefs: ["cryptography", "asset-management"],
  judge: judgeDiskEncrypted,
  detail: (device) => ({
    diskEncrypted: device.view.diskEncrypted.value,
    source: device.view.diskEncrypted.source,
  }),
});

export const firewallEnabledCheck = makePostureCheck({
  id: "firewall-enabled",
  label: "Firewall is on",
  severity: "medium",
  controlRefs: ["network-security"],
  judge: judgeFirewall,
  detail: (device) => ({
    firewallEnabled: device.view.firewallEnabled.value,
    source: device.view.firewallEnabled.source,
  }),
});

export const osPatchedCheck = makePostureCheck({
  id: "os-patched",
  label: "OS security updates are installed on time",
  severity: "medium",
  controlRefs: ["vulnerability-management"],
  judge: judgeOsPatched,
  detail: (device) => ({
    pendingSecurityUpdates: device.view.reported?.pendingSecurityUpdates ?? null,
    pendingSince: device.view.securityUpdatesPendingSince,
    windowDays: SECURITY_UPDATE_WINDOW_DAYS,
    osName: device.view.reported?.osName ?? null,
    osVersion: device.view.reported?.osVersion ?? null,
  }),
});

export const autoUpdatesEnabledCheck = makePostureCheck({
  id: "auto-updates-enabled",
  label: "Automatic security updates are on",
  severity: "low",
  controlRefs: ["vulnerability-management"],
  judge: judgeAutoUpdates,
  detail: (device) => ({
    autoUpdatesEnabled: device.view.reported?.autoUpdatesEnabled ?? null,
  }),
});

/** Macs only: the devices whose posture says darwin. Not applicable to an org without one. */
export const sipGatekeeperEnabledCheck = makePostureCheck({
  id: "sip-gatekeeper-enabled",
  label: "SIP and Gatekeeper are on",
  severity: "medium",
  controlRefs: ["asset-management"],
  deviceFilter: isDarwin,
  judge: judgeSipGatekeeper,
  detail: (device) => ({
    sipEnabled: device.view.reported?.sipEnabled ?? null,
    gatekeeperEnabled: device.view.reported?.gatekeeperEnabled ?? null,
  }),
});

/**
 * Macs whose agent can read screen lock (decision D10: it may not, from a root daemon). Not
 * applicable until one does, so a missing reading is never a finding here.
 */
export const screenLockEnabledCheck = makePostureCheck({
  id: "screen-lock-enabled",
  label: "Screen lock is on",
  severity: "medium",
  controlRefs: ["access-management"],
  deviceFilter: reportsScreenLock,
  judge: judgeScreenLock,
  detail: (device) => ({
    screenLockEnabled: device.view.reported?.screenLockEnabled ?? null,
  }),
});

/**
 * Macs whose agent reports app copies. Not applicable until one does: an older agent never
 * says, so a missing reading is never a finding here. An old copy of an app beside the one
 * people use (an unpatched `iTerm Rosetta.app` from 2021) still runs, and nothing updates it.
 */
export const noDuplicateAppCopiesCheck = makePostureCheck({
  id: "no-duplicate-app-copies",
  label: "No duplicate app copies",
  severity: "low",
  controlRefs: ["asset-management"],
  deviceFilter: reportsAppCopies,
  judge: judgeAppCopies,
  detail: (device) => ({ appCopies: device.view.reported?.appCopies ?? null }),
});
