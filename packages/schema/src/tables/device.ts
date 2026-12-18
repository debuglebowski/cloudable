import { boolean, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { orgs } from "./org";
import { people } from "./person";
import { profiles } from "./profile";

/** Mirrors `DevicePosture` in `@cloudable/contracts`. */
export interface StoredDevicePosture {
  collectedAt: string;
  platform: "linux" | "darwin";
  osName: string | null;
  osVersion: string | null;
  diskEncrypted: boolean | null;
  firewallEnabled: boolean | null;
  pendingUpdates: number | null;
  pendingSecurityUpdates: number | null;
  autoUpdatesEnabled: boolean | null;
  sipEnabled: boolean | null;
  gatekeeperEnabled: boolean | null;
  screenLockEnabled: boolean | null;
  serialNumber: string | null;
  model: string | null;
  /** `uname -r`. Absent from a posture stored before agents reported it. */
  kernelRelease?: string | null;
  /**
   * Mac only: apps found at two or more paths. Absent from a posture stored before agents
   * reported it, and from a Linux device's. Null: not read.
   */
  appCopies?: Array<{
    bundleId: string;
    copies: Array<{ path: string; version: string | null }>;
  }> | null;
}

/**
 * A governed device: a cloud VM or a laptop. Exactly one owner, always a person, or none
 * during offboarding. Holds what every kind shares. Facts only one kind has live in
 * `cloud_devices` or `physical_devices`, picked by `kind`.
 */
export const devices = pgTable("devices", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => orgs.id),
  // The profile this device links to, if any (org → profile → device). An admin
  // sets it at creation and can move the device later; each move is recorded as
  // `device.profile_assigned`. See `docs/inheritance.md`.
  profileId: uuid("profile_id").references(() => profiles.id),
  // Nullable because the owner is cleared (not the row deleted) during offboarding —
  // a device's history must survive its owner leaving.
  ownerPersonId: uuid("owner_person_id").references(() => people.id),
  name: text("name").notNull(),
  // Which kind of device this is, fixed at creation. A `cloud` device has one
  // `cloud_devices` row, a `physical` one has one `physical_devices` row.
  kind: text("kind", { enum: ["cloud", "physical"] }).notNull(),
  state: text("state", {
    enum: [
      "provisioning",
      "running",
      "stopped",
      "archived_restorable",
      "archived_expired",
      "error",
    ],
  })
    .notNull()
    .default("provisioning"),
  // Last time the control agent successfully checked in — feeds the
  // "devices are reporting" compliance check.
  lastVerifiedAt: timestamp("last_verified_at", { withTimezone: true }),
  // The last `DeviceReportedState` (see apps/control-plane/src/domain/device/types.ts)
  // received from this device's agent, as raw JSON. Feature unit 6's
  // event-derivation engine (services/reconcile-diff.ts) is the only writer:
  // it diffs each new report against this column via `deriveEvents`, then
  // overwrites it with the new report. Reused rather than a dedicated
  // `deviceLastKnownState` table — it's a 1:1 relationship with `devices`,
  // and null (no report yet) is exactly the "never reported" case
  // `deriveEvents` treats as `previous: undefined`.
  lastReportedState: jsonb("last_reported_state"),
  /** Last updater observation; stale/offline is determined by lastVerifiedAt. */
  agentUpdate: jsonb("agent_update").$type<{
    installedVersion: string;
    desiredVersion: string | null;
    releaseId: string | null;
    status: string;
  }>(),
  /**
   * The security baseline label the device's agent last reported from its own stamp file
   * (see `HARDENING_STAMP_PATH` in contracts). Null means no baseline: the device predates
   * it, its first-boot baseline failed, or it has not reported yet. Overwritten each report,
   * so a stamp that disappears reads as none rather than as the last thing it once said.
   * Read by the asset inventory export as `hardening_baseline`.
   */
  hardeningBaseline: text("hardening_baseline"),
  /**
   * The package names the agent reported at its most recent check-in, as a
   * JSON array of strings. Overwritten each report — this is current state,
   * not history; history is the event log.
   *
   * A jsonb array rather than a row-per-package table: a real Ubuntu server
   * image carries several hundred packages, so a table would churn ~800 rows
   * per device every 30 seconds to answer a question ("is X installed") that
   * one array answers in a single read. The cost is losing per-package
   * first-seen timestamps, which nothing needs yet.
   */
  installedPackages: jsonb("installed_packages"),
  /**
   * What `installedPackages` held at this device's FIRST report — i.e. what
   * the image shipped with, before anyone touched it.
   *
   * Load-bearing for the packages table and for the "no undeclared software"
   * compliance check: without it, every one of the image's own several hundred
   * packages reads as undeclared software installed by nobody. Captured once
   * and never rewritten, so a package removed from the image later still reads
   * as part of the baseline, which is what it was.
   */
  baselinePackages: jsonb("baseline_packages"),
  /**
   * The part of `installedPackages` someone installed on purpose, from the
   * agent's last report (`apt-mark showmanual`). The rest came in as
   * dependencies. Null when the agent could not tell; the "no undeclared
   * software" check then treats every installed package as possibly intended.
   */
  manuallyInstalledPackages: jsonb("manually_installed_packages"),
  baselineCapturedAt: timestamp("baseline_captured_at", { withTimezone: true }),
  /**
   * Installed version per package, for declared packages only — the set a
   * version pin could apply to. Used to flag a package sitting at a version
   * other than the one it was pinned to.
   *
   * Not the whole inventory: versions for all several hundred packages would
   * be tens of KB rewritten every 30 seconds to answer a question about a
   * handful of them.
   */
  declaredPackageVersions: jsonb("declared_package_versions"),
  /**
   * For the same declared set: the newest version the device's package
   * repository offers, as the agent last saw it. Compared with
   * `declaredPackageVersions` to decide whether an *Ensure latest version*
   * package needs updating. Null until an agent that reports it checks in.
   */
  availablePackageVersions: jsonb("available_package_versions"),
  /**
   * The vulnerability scanner the agent last reported as installed, and its version. Both null
   * until one is. Overwritten each report so a scanner that has gone reads as none; the control
   * plane compares the reported version with this column to derive `device.scanner_installed`.
   * The scans themselves live in `device_vulnerability_scans`.
   */
  scanner: text("scanner"),
  scannerVersion: text("scanner_version"),
  /**
   * The other scan tools the agent last reported (cargo-auditable, vulnix), as
   * `[{ name, version }]`. Null until an agent that reports them checks in. Compared the same
   * way as `scannerVersion`, each change recorded as `device.scanner_installed`.
   */
  scanTools: jsonb("scan_tools").$type<Array<{ name: string; version: string }>>(),
  /**
   * The latest "scan now" request no scan has answered yet: its id, when it was made and by
   * whom. All null when there is none. Set by `POST /api/v1/devices/:id/scan` (recorded as
   * `device.scan_requested`), cleared when a scan report names the id. Past
   * `SCAN_REQUEST_EXPIRY_HOURS` it reads as expired and is left as it is until the next request
   * replaces it. See `docs/vulnerability-scanning.md`, "Scan now".
   */
  scanRequestId: text("scan_request_id"),
  scanRequestedAt: timestamp("scan_requested_at", { withTimezone: true }),
  scanRequestedBy: uuid("scan_requested_by").references(() => people.id),
  /**
   * The apt sources the agent last found on the device (`AptSourceReport[]`), and which of
   * the org's approved repositories it has in place (ids). Raw report, kept so a change can
   * be told apart from a repeat.
   */
  aptSources: jsonb("apt_sources").$type<{ file: string; uri: string }[]>(),
  aptRepositoryIds: jsonb("apt_repository_ids").$type<string[]>(),
  /**
   * The apt source URIs from `aptSources` that neither Ubuntu nor the org's approved
   * repositories explain, as of the last report. Drift: recorded as
   * `device.drift_detected` when it changes, and read by the "no unapproved apt sources"
   * compliance check. Null until the agent first reports sources.
   */
  undeclaredAptSources: jsonb("undeclared_apt_sources").$type<string[]>(),
  /**
   * The security posture the agent last reported (`DevicePosture` in `@cloudable/contracts`,
   * mirrored here because this package depends on nothing). Null until an agent that reports
   * posture checks in. Overwritten each report; changes are recorded as
   * `device.posture_changed`. Azure's own encryption and network security group are not
   * stored here: the control plane adds them when it reads (`domain/device/posture.ts`).
   */
  posture: jsonb("posture").$type<StoredDevicePosture>(),
  /** When the control plane last received a posture from this device. */
  postureReportedAt: timestamp("posture_reported_at", { withTimezone: true }),
  /**
   * Since when the device's reports have shown at least one pending security update.
   * Set by the control plane when the count goes from none to some, cleared when it is zero
   * again, kept when the agent could not read it. Read by the "OS patched" compliance check.
   * A column, not a query over events, so it survives the event retention sweep.
   */
  securityUpdatesPendingSince: timestamp("security_updates_pending_since", {
    withTimezone: true,
  }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  legalHold: boolean("legal_hold").notNull().default(false),
  /**
   * The version/ETag the agent's poll endpoint serves, so a poll with nothing
   * new costs a 304 instead of a body.
   *
   * Bumped when a package action is enqueued. Previously bumped by a
   * confirmation-gated reconcile trigger that no reader ever consulted — the
   * poll served a hardcoded constant — so this column claimed to be an ETag
   * for a long time before it was one.
   */
  desiredStateVersion: integer("desired_state_version").notNull().default(0),
});
