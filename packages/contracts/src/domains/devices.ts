import type { PageInfo, PaginatedRequest } from "../common";
import type { AgentUpdateReport } from "./agent-update";
import type { DevicePostureView } from "./posture";

/**
 * The single Unix user every Cloudable device is provisioned with
 * (`ProvisioningService.azure.ts`'s `osProfile.adminUsername`).
 *
 * Shared rather than repeated because the CLI has to agree with the
 * provisioner exactly: `cloudable connect` hands this to `su` on the
 * device, and `cloudable login` bakes it into the certificate's sole
 * principal. Both used to default to the *local* username instead, which
 * works only if your laptop account happens to be named the same as a user
 * on a VM you have never logged into — so `connect` failed with "su: user
 * kalle does not exist" for everyone whose account is not called
 * "cloudable".
 *
 * One device, one owner, one OS user (invariant 3). There is no per-person
 * account to look up, so this is a constant and not a lookup.
 */
export const DEVICE_OS_USER = "cloudable";

/**
 * Where the device's persistent volume is mounted.
 *
 * The data disk is mounted here, and `/home` IS that mount — see
 * `homeVolumeSection` in the azure provisioner. It is the one path that survives a
 * reimage, so it is also the only path worth measuring when sizing a snapshot.
 *
 * Shared for the same reason `DEVICE_OS_USER` is: the agent measures this path and
 * the provisioner mounts it, and the two must not drift apart.
 */
export const DEVICE_PERSISTENT_VOLUME_PATH = "/home";

/**
 * Where a device records which security baseline its first boot applied.
 *
 * The provisioner writes it (`services/hardening.ts`) and the agent reads it, so the
 * path lives here for the same reason `DEVICE_PERSISTENT_VOLUME_PATH` does. The file
 * is JSON; the agent reads only `baseline`.
 */
export const HARDENING_STAMP_PATH = "/etc/cloudable/hardening.json";

/**
 * What a baseline label looks like. Both ends enforce it: the agent before it reports,
 * the control plane before it stores, because the value ends up in an audit export.
 */
export const HARDENING_BASELINE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export type DeviceState =
  | "provisioning"
  | "running"
  | "stopped"
  | "archived_restorable"
  | "archived_expired"
  | "error";

/** Where a resolved manifest entry's value came from — org → profile → device, lowest wins. */
export type ManifestScope = "org" | "profile" | "device";

/** Which `ProvisioningService` backend a device runs on — a per-device,
 * org-enabled choice (see `docs/frontend.md`'s Integrations page). Not every
 * provider supports every field: only `"azure"` has regions, and only
 * `"azure"`'s image is a curated catalog rather than free text. */
export type DeviceProvider = "azure" | "docker" | "fake";

/** `cloud`: a VM Cloudable provisioned. `physical`: a laptop, a Mac in Phase 1. */
export type DeviceKind = "cloud" | "physical";

/**
 * What only a physical device (a Mac) has. Serial, model and OS version come from its agent's
 * posture report, so they are null until it first reports.
 */
export interface PhysicalDeviceFacts {
  serialNumber: string | null;
  model: string | null;
  osVersion: string | null;
  /** Who added it: the owner or an admin. Null when no person did. */
  enrolledByPersonId: string | null;
  /** When its agent first enrolled (its first device credential). Null until then. ISO 8601. */
  enrolledAt: string | null;
  /** When it was reported lost. Null while it is not lost. ISO 8601. */
  lostAt: string | null;
}

/** What only a cloud device has. */
export interface CloudDeviceFacts {
  provider: DeviceProvider;
  /** `null` for providers with no region concept (docker/fake). */
  region: string | null;
  sizeSku: string;
  image: string;
  /** The last failed cloud operation's message (create, start, stop, resize, restore). */
  lastError: string | null;
}

export interface DeviceSummary {
  id: string;
  orgId: string;
  profileId: string | null;
  ownerPersonId: string | null;
  name: string;
  kind: DeviceKind;
  /** Set when `kind` is `cloud`, else null. */
  cloud: CloudDeviceFacts | null;
  /**
   * Set when `kind` is `physical`, else null. Optional and additive: an older control plane
   * does not send it.
   */
  physical?: PhysicalDeviceFacts | null;
  state: DeviceState;
  lastVerifiedAt: string | null; // ISO 8601, null until the agent's first check-in
  createdAt: string; // ISO 8601
  /**
   * Security posture: what the agent last reported, plus what the platform guarantees.
   * Optional and additive: an older control plane does not send it.
   */
  posture?: DevicePostureView;
}

export interface CreateDeviceRequest {
  /** Optional — a friendly, org-unique default is generated when omitted or blank. */
  name?: string;
  /** Provider, size and image may be left out when the profile sets them. */
  provider?: DeviceProvider;
  /** Required iff `provider === "azure"` (and must name one of the org's
   * enabled Azure regions) — omitted/ignored for every other provider. */
  region?: string;
  sizeSku?: string;
  image?: string;
  /** A device always has exactly one owner, always a person. */
  ownerPersonId: string;
  /** The profile it links to. What the profile sets cannot be given a different value here. */
  profileId?: string | null;
}

/** `PUT /api/v1/devices/:id/profile`: move a device to another profile, or off one. */
export interface SetDeviceProfileRequest {
  profileId: string | null;
}

// `orgId`/`actorPersonId` are gone from every request below: the server
// derives both from the caller's session (`CurrentUserTag`), not the wire —
// see `apps/control-plane/src/http/middleware/auth.ts`.
export type ListDevicesRequest = PaginatedRequest;

export interface ListDevicesResponse {
  items: DeviceSummary[];
  pageInfo: PageInfo;
}

/**
 * What Cloudable does about a declared package.
 *
 * - `allowed`: a device may have it. A person installs it.
 * - `ensure_installed`: Cloudable installs it when it is missing.
 * - `ensure_latest`: Cloudable also updates it when the package repository has
 *   a newer version. Cannot be combined with a version pin.
 *
 * Setting a package to either ensure value, or between them, needs an
 * approval (`package_ensure`). The installs it then causes do not.
 */
export type PackageSetting = "allowed" | "ensure_installed" | "ensure_latest";

export const PACKAGE_SETTINGS: readonly PackageSetting[] = [
  "allowed",
  "ensure_installed",
  "ensure_latest",
];

export const isEnsureSetting = (setting: PackageSetting): boolean => setting !== "allowed";

/** A declared package manifest entry: a name and an optional version pin. No dependency resolution. */
export interface PackageManifestEntry {
  packageName: string;
  versionPin: string | null;
  locked: boolean;
  /**
   * Device scope only: this package must not be on this device, overriding
   * the org. Different from having no entry, which means "inherit". An
   * excluded entry is not part of the declared install set, so a device that
   * reports it installed drifts.
   */
  excluded: boolean;
  /**
   * The declared package this one is part of, or null. A part is allowed only
   * while its parent is: Playwright's Chromium and the apt libraries it
   * needs are declared as parts of `npm:playwright`. Remove the parent and the
   * parts read as undeclared again.
   */
  partOf?: string | null;
  /** Why this package is allowed, in a person's words. Nothing acts on it. */
  description?: string | null;
  /** Absent reads as `allowed`. */
  setting?: PackageSetting;
}

export interface ResolvedPackageManifestEntry extends PackageManifestEntry {
  /** Which scope level's row won resolution — feeds `LineageGutter`/`SettingRow` (docs/frontend.md). */
  source: ManifestScope;
  resolvedFromScopeId: string;
}

/**
 * A resolved org → profile → device setting, lowest level wins.
 * Shared wire shape for every single-value device setting that
 * isn't a manifest entry — currently `persistentPaths` and
 * `accessMethodsEnabled` below. Written via the generic
 * `PATCH /api/v1/config/settings` endpoint (`packages/contracts/src/
 * domains/config.ts`'s `PatchSettingRequest`), read back here.
 */
export interface ResolvedDeviceSetting<T> {
  value: T;
  source: ManifestScope;
  resolvedFromScopeId: string;
}

/** Disposable — persistent paths survive; the OS does not. A list of
 * absolute paths on the device that survive an OS reimage/upgrade. */
export type PersistentPaths = string[];

/**
 * Which access methods are turned on for a device. Admin-disablable at any level in the
 * org -> profile -> device chain, and disabling one terminates its live sessions
 * (`domain/config/apply-setting-change.ts`) rather than merely refusing new ones.
 *
 * `files` is a separate flag from `webTerminal` on purpose. It is the lower of the two
 * elevation levels in `docs/spec.md` §15 — file recovery cannot read injected secrets the
 * way an interactive shell can — so an admin can be granted file access to a device they
 * do not own without also being granted a shell on it. Folding it into `webTerminal` would
 * collapse that distinction and leave `elevations.level = "file_recovery"` with nothing to
 * authorize.
 *
 * A stored value predating `files` simply lacks the key and falls back to
 * `DEFAULT_ACCESS_METHODS_ENABLED` (`apps/control-plane/src/domain/device/settings.ts`),
 * so this addition needs no migration.
 */
export interface AccessMethodsEnabled {
  webTerminal: boolean;
  ssh: boolean;
  files: boolean;
  /**
   * Read-only browsing of an archived device's snapshot (`docs/lifecycle.md`).
   *
   * Separate from `files` even though both browse files, because they are separately
   * worth turning off: `files` reaches a LIVE device and can write to it, while this
   * reaches a frozen copy of a device that may no longer have an owner. An org that
   * wants recovery from archives without live file access, or the reverse, can have
   * either — and neither flag implies the other.
   *
   * Same no-migration story as `files`: a stored value predating this key lacks it and
   * falls back to the default.
   */
  snapshotInspect: boolean;
}

export interface DeviceDetail extends DeviceSummary {
  agentUpdate?: Omit<AgentUpdateReport, "observations"> | null;
  desiredAgentRelease?: { version: string; releaseId: string } | null;
  /** A stop or start under way, else null. `state` changes once it is done. */
  powerTransition?: DevicePowerTransition | null;
  manifest: ResolvedPackageManifestEntry[];
  persistentPaths: ResolvedDeviceSetting<PersistentPaths>;
  accessMethodsEnabled: ResolvedDeviceSetting<AccessMethodsEnabled>;
}

/**
 * One edit to one entry. Every field but the name is optional, and an omitted
 * field keeps whatever the device's own existing row had rather than
 * resetting it — so excluding a package does not silently drop its version
 * pin, and re-pinning does not silently un-exclude it.
 */
export interface PackageManifestEdit {
  packageName: string;
  versionPin?: string | null;
  locked?: boolean;
  excluded?: boolean;
  /** Parent declaration; null clears it. Omitted keeps the current value. */
  partOf?: string | null;
  /** Why it is allowed; null clears it. Omitted keeps the current value. */
  description?: string | null;
  /**
   * Omitted keeps the current value. Moving to an ensure setting, or between
   * the two, does not apply straight away: it asks for a `package_ensure`
   * approval, and the edit is written once that is granted.
   */
  setting?: PackageSetting;
}

/**
 * Edits are always applied at the `device` scope (this endpoint edits one
 * device's manifest). `upserts` add or replace a device-level entry by
 * `packageName`; `removals` drop a device-level override, falling back to
 * whatever the org/profile chain resolves to. See `docs/inheritance.md`.
 *
 * Removal and exclusion are different things: removing drops this device's
 * own row so the org's entry applies again, while excluding writes a row that
 * says the package must not be here at all.
 */
export interface UpdateDevicePackagesRequest {
  upserts?: PackageManifestEdit[];
  removals?: string[];
}

export interface UpdateDevicePackagesResponse {
  manifest: ResolvedPackageManifestEntry[];
  /**
   * One per edit that set an ensure setting. Those edits are not in `manifest`
   * yet: each waits for its approval, unless the org's `package_ensure` mode is
   * `none`, in which case `status` is already `approved` and it was applied.
   */
  ensureApprovals?: PackageEnsureApprovalView[];
}

export interface PackageEnsureApprovalView {
  packageName: string;
  approvalId: string;
  status: "pending" | "approved" | "rejected" | "expired";
}

/** 422 body detail when an edit would override a locked entry below its scope. */
export interface PackageLockConflict {
  packageName: string;
  lockedAtScope: ManifestScope;
  lockedAtScopeId: string;
  lockedVersionPin: string | null;
}

/**
 * Whether a package may be on a device.
 *
 * `null` means nobody has said: the agent found it installed and no manifest
 * entry covers it. That is a real and common state — it is what somebody
 * installing something over the terminal looks like — so it is a value here
 * rather than an absence.
 */
export type PackagePermission = "allowed" | "disallowed" | null;

/**
 * Whether the package is on the device, according to the agent's last report.
 *
 * `"unknown"` is not `"not_installed"`. A device that has never reported has
 * told us nothing, and rendering that as "not installed" would be a claim
 * nobody made.
 */
export type PackageInstallState = "installed" | "not_installed" | "unknown";

export type PackageActionOp = "install" | "uninstall";

export type PackageActionStatus = "pending" | "running" | "succeeded" | "failed" | "expired";

/** Why a package action exists: a person asked, or an ensure setting required it. */
export type PackageActionTrigger = "person" | "ensure_installed" | "ensure_latest";

export interface PendingPackageActionView {
  id: string;
  op: PackageActionOp;
  /** Absent reads as `person`. */
  trigger?: PackageActionTrigger;
  status: PackageActionStatus;
  requestedAt: string;
  failureReason?: string;
}

/**
 * One row of a device's packages table: the union of what the manifest
 * declares and what the agent reported, joined on the package name.
 *
 * Permission and installation move independently on purpose. A package can be
 * allowed and absent (nobody has installed it yet), or disallowed and present
 * (somebody installed it anyway, which is precisely what the compliance check
 * is looking for).
 */
export interface DevicePackageRow {
  packageName: string;
  permission: PackagePermission;
  /** The pin in force from the manifest, null for "any version". */
  versionPin: string | null;
  /** Which scope the permission came from; null when there is no manifest entry. */
  source: ManifestScope | null;
  /**
   * When `source` is `profile`: which profile. The device's own, or the base profile its
   * profile extends.
   */
  sourceProfileId?: string;
  installed: PackageInstallState;
  /** The version the agent reported, when it could determine one. */
  installedVersion?: string;
  /**
   * True when there is a pin and the installed version does not match it.
   * Asking for `nodejs 20` and getting 18 is not a clean install, and the
   * table says so rather than showing a green tick.
   */
  versionMismatch: boolean;
  /**
   * Part of the image this device was provisioned from. Hidden by default in
   * the console — a real Ubuntu server image is several hundred packages, and
   * listing them all buries the handful anyone cares about.
   */
  isBaseline: boolean;
  /** The declared parent this package is part of, from the manifest. */
  partOf?: string | null;
  /** The manifest entry's description, if any. */
  description?: string | null;
  /**
   * Installed only because another package needed it (apt's own record). Not
   * judged on its own by the "no undeclared software" check: the package that
   * pulled it in is. False when the agent did not report which packages were
   * installed on purpose.
   */
  installedAsDependency?: boolean;
  /** Set while an action is outstanding, so the row can show progress. */
  pendingAction?: PendingPackageActionView;
  /** The manifest entry's setting; absent when there is no entry or it is `allowed`. */
  setting?: PackageSetting;
  /**
   * The newest version the device's package repository offers, as the agent
   * last reported it. Only reported for allowed apt packages, and only by
   * agents new enough to know how.
   */
  availableVersion?: string;
  /**
   * Set when Cloudable's last ensure install of this package failed or
   * expired. It tries again at `nextAttemptAt`, after the org's retry wait.
   */
  ensureFailure?: {
    failedAt: string;
    reason: string;
    nextAttemptAt: string;
  };
}

export interface DevicePackagesResponse {
  items: DevicePackageRow[];
  /** Null when the device has never reported, which is why `installed` reads "unknown". */
  lastReportedAt: string | null;
}

/**
 * `POST /devices/:id/packages/:name/actions` — ask the device to install or
 * uninstall one package.
 *
 * Nothing happens at the moment of the request beyond recording it. The agent
 * collects the action on its next poll and reports the outcome on its next
 * report, so the honest answer to "is it installed" stays whatever the device
 * last said, not what was asked for.
 */
export interface CreatePackageActionRequest {
  op: PackageActionOp;
}

export interface CreatePackageActionResponse {
  action: PendingPackageActionView;
}

/** One hour of a device's CPU, as the cloud provider measured it. */
export interface DeviceComputePoint {
  /** Start of the hour, ISO 8601. */
  at: string;
  /** Average CPU use across all vCPUs, 0 to 100. Null when there is no reading. */
  cpuAverage: number | null;
  cpuMax: number | null;
  /** Lowest CPU credit balance in the hour. Null on a size without credits. */
  creditsMin: number | null;
}

/** `GET /api/v1/devices/:id/compute`: how hard the device works, and whether it is throttled. */
export interface DeviceCompute {
  sizeSku: string;
  /** False when the provider has no numbers (docker, fake) or they could not be read. */
  available: boolean;
  /** Why not, in words, when `available` is false. */
  unavailableReason?: string;
  /** True on a size with CPU credits (Azure's B series), which slows to a base rate without them. */
  burstable: boolean;
  hours: number;
  points: DeviceComputePoint[];
  summary: {
    /** Mean of the hourly averages over the window, 0 to 100. Null without readings. */
    cpuAverage: number | null;
    /** The busiest hour's maximum, 0 to 100. */
    cpuPeak: number | null;
    /** Credit balance in the latest hour. Null on a size without credits. */
    creditsNow: number | null;
    /** Hours in the window that ran out of credits (balance under 1), so ran at the base rate. */
    hoursWithoutCredits: number | null;
  };
}

/** `POST /api/v1/devices/:id/resize`: ask for a new size. Waits for a `device_resize` approval. */
export interface ResizeDeviceRequest {
  sizeSku: string;
  reason: string;
}

export interface ResizeDeviceResponse {
  approvalId: string;
  status: "pending" | "approved" | "rejected" | "expired";
}

/**
 * `POST /api/v1/devices/:id/stop` and `/start`: the stop or start is under way. It runs in
 * the background and takes a few minutes on Azure. The device's `state` changes when it is
 * done; until then the device reads `powerTransition`.
 */
export interface DevicePowerResponse {
  deviceId: string;
  state: DevicePowerTransition;
}

/** A stop or start under way on a device. */
export type DevicePowerTransition = "stopping" | "starting";
