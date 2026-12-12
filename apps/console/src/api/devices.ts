import type { AuditActorType } from "@/api/audit";
import { ApiError, apiGet, apiPatch, apiPost } from "@/lib/api-client";
import type {
  AddPhysicalDeviceResponse,
  ApiErrorBody,
  DeviceCompute,
  DevicePostureView,
  DevicePowerResponse,
  DevicePowerTransition,
  MacPackageEnrollment,
  MarkDeviceFoundResponse,
  PackageActionTrigger,
  PackageEnsureApprovalView,
  PackageSetting,
  PhysicalDeviceFacts,
  ReportDeviceLostResponse,
  ReportLostRevoked,
  ResizeDeviceRequest,
  ResizeDeviceResponse,
} from "@cloudable/contracts";
import { useQuery } from "@tanstack/react-query";

export type {
  DeviceCompute,
  DevicePostureView,
  PhysicalDeviceFacts,
  ReportLostRevoked,
  PackageActionTrigger,
  PackageEnsureApprovalView,
  PackageSetting,
};

export type DeviceState =
  | "provisioning"
  | "running"
  | "stopped"
  | "archived_restorable"
  | "archived_expired"
  | "error";

export type DeviceProvider = "azure" | "docker" | "fake";

/** `cloud`: a VM Cloudable provisioned. `physical`: a laptop. */
export type DeviceKind = "cloud" | "physical";

/** What only a cloud device has. */
export interface CloudDeviceFacts {
  provider: DeviceProvider;
  /** `null` for a provider with no region concept (docker/fake). */
  region: string | null;
  sizeSku: string;
  image: string;
  /** The last failed cloud operation's message, if any. Set when `state` is `"error"`;
   * cleared by a later successful attempt. */
  lastError: string | null;
}

export interface Device {
  id: string;
  orgId: string;
  profileId: string | null;
  ownerPersonId: string | null;
  name: string;
  kind: DeviceKind;
  /** Set for a cloud device, null for any other kind. */
  cloud: CloudDeviceFacts | null;
  /** Set for a physical device (a Mac), null for any other kind. */
  physical: PhysicalDeviceFacts | null;
  state: DeviceState;
  lastVerifiedAt: string | null;
  createdAt: string;
  archivedAt: string | null;
  /** A stop or start under way. Only the device detail endpoint says; null elsewhere. */
  powerTransition: DevicePowerTransition | null;
  /** Security posture. Null from a control plane that does not send it. */
  posture: DevicePostureView | null;
}

/** Mirrors control-plane's `REPORTING_STALENESS_THRESHOLD_MINUTES`
 * (`compliance/checks/devices-reporting.ts`) — can't import cross-app, kept
 * as the same literal value with this comment instead. */
const STALE_THRESHOLD_MS = 5 * 60 * 1000;

/** Mirrors control-plane's `PHYSICAL_REPORTING_STALENESS_THRESHOLD_DAYS` (same file). A laptop
 * sleeps and travels, so a Mac counts as not reporting only after 7 days without a check-in. */
export const PHYSICAL_STALE_THRESHOLD_DAYS = 7;
const PHYSICAL_STALE_THRESHOLD_MS = PHYSICAL_STALE_THRESHOLD_DAYS * 24 * 60 * 60 * 1000;

/** `null` means "no agent poll has landed yet" — a normal, non-alarming
 * "not yet verified" state for a brand-new device (see call sites' own
 * fallback text), not staleness, so this only ever returns `true` for a
 * device that reported before and has since gone quiet. A physical device gets the longer
 * threshold. */
export function isDeviceStale(
  lastVerifiedAt: string | null,
  kind: DeviceKind = "cloud",
  now: number = Date.now(),
): boolean {
  const threshold = kind === "physical" ? PHYSICAL_STALE_THRESHOLD_MS : STALE_THRESHOLD_MS;
  return lastVerifiedAt != null && now - new Date(lastVerifiedAt).getTime() > threshold;
}

export type SettingLevel = "org" | "profile" | "device";

export interface ManifestEntry {
  package: string;
  /** `null` means "any" version — no pin. */
  version: string | null;
  source: SettingLevel;
  /** Lock: cannot be overridden below. */
  locked: boolean;
  /**
   * This device declares the package must not be here, overriding the org.
   * Different from the package simply not being listed, which means "inherit".
   */
  excluded: boolean;
  /** The declared parent this package is part of, or null. */
  partOf: string | null;
  /** Why it is allowed, or null. */
  description: string | null;
  /** What Cloudable does about it: only allow it, or ensure it. */
  setting: PackageSetting;
  /** Count of devices that override this entry below the level shown here. No real endpoint
   * aggregates this yet (see `getDeviceManifest` below) — always undefined against real data. */
  overriddenBelow?: number;
}

export class ManifestOverrideError extends Error {
  readonly body: ApiErrorBody;
  constructor(body: ApiErrorBody) {
    super(body.error.message);
    this.name = "ManifestOverrideError";
    this.body = body;
  }
}

export type PackagePermission = "allowed" | "disallowed" | null;
export type PackageInstallState = "installed" | "not_installed" | "unknown";
export type PackageActionOp = "install" | "uninstall";
export type PackageActionStatus = "pending" | "running" | "succeeded" | "failed" | "expired";

export interface PendingPackageActionView {
  id: string;
  op: PackageActionOp;
  /** Absent when a person asked. Set when an ensure setting made Cloudable queue it. */
  trigger?: PackageActionTrigger;
  status: PackageActionStatus;
  requestedAt: string;
  failureReason?: string;
}

/** One row of the packages table. See `DevicePackageRow` in the contracts package. */
export interface DevicePackageRow {
  packageName: string;
  permission: PackagePermission;
  versionPin: string | null;
  source: SettingLevel | null;
  /** When `source` is `profile`: the device's profile, or the base profile it extends. */
  sourceProfileId?: string;
  installed: PackageInstallState;
  installedVersion?: string;
  versionMismatch: boolean;
  isBaseline: boolean;
  partOf?: string | null;
  description?: string | null;
  installedAsDependency?: boolean;
  pendingAction?: PendingPackageActionView;
  /** The manifest entry's setting; absent when there is no entry or it is `allowed`. */
  setting?: PackageSetting;
  /** The newest version the device's package repository offers, as last reported. */
  availableVersion?: string;
  /** Cloudable's last ensure install of this package failed; it tries again at `nextAttemptAt`. */
  ensureFailure?: {
    failedAt: string;
    reason: string;
    nextAttemptAt: string;
  };
}

export interface DevicePackagesResponse {
  items: DevicePackageRow[];
  lastReportedAt: string | null;
}

export class PackageActionError extends Error {
  readonly body: ApiErrorBody;
  constructor(body: ApiErrorBody) {
    super(body.error.message);
    this.name = "PackageActionError";
    this.body = body;
  }
}

export const devicesKeys = {
  all: ["devices"] as const,
  lists: () => [...devicesKeys.all, "list"] as const,
  list: (orgId?: string) => [...devicesKeys.lists(), orgId ?? "current"] as const,
  details: () => [...devicesKeys.all, "detail"] as const,
  detail: (deviceId: string) => [...devicesKeys.details(), deviceId] as const,
  manifest: (deviceId: string) => [...devicesKeys.all, "manifest", deviceId] as const,
  manifestHistory: (deviceId: string) =>
    [...devicesKeys.all, "manifest-history", deviceId] as const,
  packages: (deviceId: string) => [...devicesKeys.all, "packages", deviceId] as const,
};

interface DeviceSummaryWire {
  id: string;
  orgId: string;
  profileId: string | null;
  ownerPersonId: string | null;
  name: string;
  kind: DeviceKind;
  cloud: CloudDeviceFacts | null;
  physical?: PhysicalDeviceFacts | null;
  state: DeviceState;
  lastVerifiedAt: string | null;
  createdAt: string;
  powerTransition?: DevicePowerTransition | null;
  posture?: DevicePostureView;
}

function toDevice(wire: DeviceSummaryWire): Device {
  return {
    id: wire.id,
    orgId: wire.orgId,
    profileId: wire.profileId,
    ownerPersonId: wire.ownerPersonId,
    name: wire.name,
    kind: wire.kind,
    cloud: wire.cloud,
    physical: wire.physical ?? null,
    state: wire.state,
    lastVerifiedAt: wire.lastVerifiedAt,
    createdAt: wire.createdAt,
    // The real devices table has no archivedAt-on-summary field distinct from
    // `state` — "archived" is the state itself. Kept as a separate field here only
    // because the Devices/Archive pages both read it; derive it from state.
    archivedAt: wire.state.startsWith("archived") ? wire.lastVerifiedAt : null,
    powerTransition: wire.powerTransition ?? null,
    posture: wire.posture ?? null,
  };
}

interface ResolvedManifestEntryWire {
  packageName: string;
  versionPin: string | null;
  locked: boolean;
  excluded: boolean;
  partOf?: string | null;
  description?: string | null;
  setting?: PackageSetting;
  source: SettingLevel;
  resolvedFromScopeId: string;
}

interface DeviceDetailWire extends DeviceSummaryWire {
  manifest: ResolvedManifestEntryWire[];
}

function toManifestEntry(wire: ResolvedManifestEntryWire): ManifestEntry {
  return {
    package: wire.packageName,
    version: wire.versionPin,
    source: wire.source,
    locked: wire.locked,
    excluded: wire.excluded,
    partOf: wire.partOf ?? null,
    description: wire.description ?? null,
    setting: wire.setting ?? "allowed",
  };
}

export async function listDevices(): Promise<Device[]> {
  const res = await apiGet<{ items: DeviceSummaryWire[] }>("/api/v1/devices");
  return res.items.map(toDevice);
}

export interface CreateDeviceInput {
  /** Optional — a friendly, org-unique default is generated when omitted. */
  name?: string;
  provider: DeviceProvider;
  /** Required iff `provider === "azure"` — omitted for docker/fake, which have no region. */
  region?: string;
  sizeSku: string;
  image: string;
  /** A device always has exactly one owner, always a person. */
  ownerPersonId: string;
  /** The profile it links to. What the profile sets must match, or the server refuses it. */
  profileId?: string;
}

/** `orgId`/`actorPersonId` are derived server-side from the caller's session — not sent here. */
export async function createDevice(input: CreateDeviceInput): Promise<Device> {
  const wire = await apiPost<DeviceSummaryWire>("/api/v1/devices", input);
  return toDevice(wire);
}

export async function getDevice(deviceId: string): Promise<Device | undefined> {
  const wire = await apiGet<DeviceDetailWire>(`/api/v1/devices/${deviceId}`).catch(() => undefined);
  return wire ? toDevice(wire) : undefined;
}

export async function getDeviceManifest(deviceId: string): Promise<ManifestEntry[]> {
  const wire = await apiGet<DeviceDetailWire>(`/api/v1/devices/${deviceId}`);
  return wire.manifest.map(toManifestEntry);
}

export interface DevicePackageEdit {
  packageName: string;
  /** Omit to keep the device row's current pin rather than clearing it. */
  versionPin?: string | null;
  excluded?: boolean;
  /** The declared parent; null clears it, omitted keeps it. */
  partOf?: string | null;
  /** Why it is allowed; null clears it, omitted keeps it. */
  description?: string | null;
  /**
   * Omitted keeps it. Moving to an ensure setting waits for an approval, so
   * the edit is not in the returned manifest until then (see `ensureApprovals`).
   */
  setting?: PackageSetting;
}

export interface UpdateDevicePackagesResult {
  manifest: ManifestEntry[];
  /** One per edit that set an ensure setting. `approved` means it was applied already. */
  ensureApprovals: PackageEnsureApprovalView[];
}

/**
 * `PATCH /devices/:id/packages` — every device-scope manifest write goes
 * through here: declaring a package this device alone needs, changing the
 * version of one inherited from the org, excluding an org package, and
 * dropping a device row so the org's entry applies again.
 *
 * `locked` is deliberately never sent. A lock means "cannot be overridden
 * below", and nothing sits below a device, so it is an org control; the
 * server still rejects a device edit that collides with an org lock (422,
 * `locked_entry_conflict`), which is what `ManifestOverrideError` carries.
 * It also carries the 422 for an ensure setting the entry cannot take
 * (`invalid_ensure_setting`): a non-apt name, or Ensure latest version with
 * a version pin.
 */
export async function updateDevicePackages(
  deviceId: string,
  edits: { upserts?: DevicePackageEdit[]; removals?: string[] },
): Promise<UpdateDevicePackagesResult> {
  try {
    const res = await apiPatch<{
      manifest: ResolvedManifestEntryWire[];
      ensureApprovals?: PackageEnsureApprovalView[];
    }>(`/api/v1/devices/${deviceId}/packages`, edits);
    return {
      manifest: res.manifest.map(toManifestEntry),
      ensureApprovals: res.ensureApprovals ?? [],
    };
  } catch (err) {
    if (err instanceof ApiError && err.body) {
      throw new ManifestOverrideError(err.body as ApiErrorBody);
    }
    throw err;
  }
}

/**
 * One side of a recorded manifest change. `null` means the package had no
 * entry at that point, so an add reads as `null -> value`.
 */
export interface ManifestHistoryState {
  versionPin: string | null;
  locked: boolean;
  excluded: boolean;
  partOf?: string | null;
  description?: string | null;
  /** Absent on changes recorded before settings existed: those were all `allowed`. */
  setting?: PackageSetting;
}

export interface ManifestHistoryEntry {
  id: string;
  occurredAt: string;
  recordedAt: string;
  actorType: AuditActorType;
  actorId: string;
  correlationId: string;
  /** Which scope the edit was made at. Org edits change what this device resolves too. */
  scope: SettingLevel;
  packageName: string;
  previous: ManifestHistoryState | null;
  current: ManifestHistoryState | null;
}

/**
 * `GET /devices/:id/manifest-history` — every package manifest change that
 * affects this device, newest first, its own and the org's.
 *
 * Unlike the Activity tab, which filters the org's latest 100 events
 * client-side, this is a server-side query scoped to one device, so a
 * manifest change can never fall off the page because the org was busy.
 */
export async function getDeviceManifestHistory(deviceId: string): Promise<ManifestHistoryEntry[]> {
  const res = await apiGet<{ items: ManifestHistoryEntry[]; nextCursor: string | null }>(
    `/api/v1/devices/${deviceId}/manifest-history`,
  );
  return res.items;
}

/**
 * Kept as a thin wrapper over `updateDevicePackages` for the version-override
 * form, which wants the single updated entry back rather than the whole
 * manifest.
 */
export async function overrideManifestEntry(
  deviceId: string,
  packageName: string,
  nextVersion: string | null,
): Promise<ManifestEntry> {
  try {
    const res = await apiPatch<{ manifest: ResolvedManifestEntryWire[] }>(
      `/api/v1/devices/${deviceId}/packages`,
      { upserts: [{ packageName, versionPin: nextVersion }] },
    );
    const entry = res.manifest.find((e) => e.packageName === packageName);
    if (!entry) {
      throw new ManifestOverrideError({
        error: {
          code: "NOT_FOUND",
          message: `No manifest entry named "${packageName}" on this device.`,
          requestId: crypto.randomUUID(),
        },
      });
    }
    return toManifestEntry(entry);
  } catch (err) {
    if (err instanceof ApiError && err.body) {
      throw new ManifestOverrideError(err.body as ApiErrorBody);
    }
    throw err;
  }
}

export type UpgradeOutcome = "success" | "rolled_back" | "aborted" | "rollback_failed";

export interface UpgradeResult {
  outcome: UpgradeOutcome;
  previousImage: string;
  currentImage: string;
  targetImage: string;
  nextEligibleAt: string;
  driftUrl?: string;
  failureReason?: string;
}

/**
 * Real `POST /api/v1/devices/:id/upgrade` — the transactional snapshot ->
 * apply -> verify -> rollback-on-failure flow. A non-"success"
 * outcome is not itself a thrown error — it's a legitimate, informative
 * result the caller renders (see `UpgradeDeviceDialog`).
 */
/** Which disks the pre-upgrade snapshot captures. "full" copies the OS disk as well as
 * the persistent one; "shallow" copies only the persistent disk, which is where /home
 * lives and the only part an image rebuild cannot recreate. */
export type SnapshotScope = "full" | "shallow";

export async function triggerUpgrade(
  deviceId: string,
  targetImage: string,
  snapshotScope: SnapshotScope = "full",
): Promise<UpgradeResult> {
  return apiPost<UpgradeResult>(`/api/v1/devices/${deviceId}/upgrade`, {
    targetImage,
    snapshotScope,
  });
}

export interface ArchiveDeviceResult {
  deviceId: string;
  state: "archived_restorable";
  /** Null for a Mac: Cloudable never held its data, so archiving it takes no snapshot. */
  snapshotId: string | null;
  retentionExpiresAt: string | null;
}

/**
 * Real `POST /api/v1/archive/devices/:id/archive` — one-way `live ->
 * archived_restorable` (archived, never deleted). Not itself
 * on the approval-consumer list (`docs/lifecycle.md`), so `approvalId`
 * is omitted here rather than threaded through from the console for
 * attribution.
 */
export async function archiveDevice(deviceId: string): Promise<ArchiveDeviceResult> {
  return apiPost<ArchiveDeviceResult>(`/api/v1/archive/devices/${deviceId}/archive`, {});
}

export interface RestartDeviceResult {
  deviceId: string;
  state: "running";
  restartedAt: string;
}

/**
 * Real `POST /api/v1/devices/:id/restart` — reboots the device's underlying
 * compute in place (same identity, same declared packages). Only valid for a
 * `"running"` device; ends any live terminal/SSH session against it.
 */
export async function restartDevice(deviceId: string): Promise<RestartDeviceResult> {
  return apiPost<RestartDeviceResult>(`/api/v1/devices/${deviceId}/restart`, {});
}

/**
 * `GET /devices/:id/packages` — the packages table.
 *
 * One row per package across the union of what the manifest allows and what
 * the agent reported is installed, so a package can appear here because
 * someone declared it, because it is on the device, or both.
 */
export async function getDevicePackages(deviceId: string): Promise<DevicePackagesResponse> {
  return apiGet<DevicePackagesResponse>(`/api/v1/devices/${deviceId}/packages`);
}

/**
 * `POST /devices/:id/packages/:name/actions` — ask the device to install or
 * remove one package.
 *
 * A removal is queued at once: the agent collects it on its next poll, so the
 * row shows it as pending until the device reports back. An install usually
 * waits for an approver first, and then comes back with no action and the
 * pending approval; it is queued when the approval is granted. If the org lets
 * installs through without sign-off, both come back.
 */
export interface PackageActionRequestResult {
  action: PendingPackageActionView | null;
  approval: { id: string; status: "pending" | "approved" | "rejected" | "expired" } | null;
}

export async function createPackageAction(
  deviceId: string,
  packageName: string,
  op: PackageActionOp,
  reason?: string,
): Promise<PackageActionRequestResult> {
  try {
    return await apiPost<PackageActionRequestResult>(
      `/api/v1/devices/${deviceId}/packages/${encodeURIComponent(packageName)}/actions`,
      reason ? { op, reason } : { op },
    );
  } catch (err) {
    if (err instanceof ApiError && err.body && (err.body as { error?: unknown }).error) {
      throw new PackageActionError(err.body as ApiErrorBody);
    }
    throw err;
  }
}

/** `GET /api/v1/devices/:id/compute`: CPU use and, on a burstable size, CPU credits. */
export function useDeviceCompute(deviceId: string, enabled: boolean) {
  return useQuery({
    enabled,
    queryKey: [...devicesKeys.detail(deviceId), "compute"] as const,
    queryFn: () => apiGet<DeviceCompute>(`/api/v1/devices/${deviceId}/compute`),
    staleTime: 5 * 60_000,
  });
}

/**
 * `POST /api/v1/devices/:id/stop` or `/start`. Returns at once; the stop or start runs in
 * the background and the device's `powerTransition` says so until it is done. A refusal
 * comes back as an `Error` carrying the control plane's own sentence.
 */
export async function setDevicePower(
  deviceId: string,
  action: "stop" | "start",
): Promise<DevicePowerResponse> {
  try {
    return await apiPost<DevicePowerResponse>(`/api/v1/devices/${deviceId}/${action}`, {});
  } catch (error) {
    if (error instanceof ApiError && error.body && typeof error.body === "object") {
      const message = (error.body as { error?: { message?: unknown } }).error?.message;
      if (typeof message === "string") throw new Error(message);
    }
    throw error;
  }
}

/** Asks for a new size. Waits for a `device_resize` approval. */
export async function resizeDevice(
  deviceId: string,
  input: ResizeDeviceRequest,
): Promise<ResizeDeviceResponse> {
  try {
    return await apiPost<ResizeDeviceResponse>(`/api/v1/devices/${deviceId}/resize`, input);
  } catch (error) {
    if (error instanceof ApiError && error.body && typeof error.body === "object") {
      const message = (error.body as { message?: unknown }).message;
      if (typeof message === "string") throw new Error(message);
    }
    throw error;
  }
}

/**
 * `POST /api/v1/devices/physical`: add a Mac. A member adds one for themselves (omit the owner);
 * an admin for anyone. The plain `command` comes back this once.
 */
export async function addMac(input: {
  ownerPersonId?: string | undefined;
  name?: string;
}): Promise<{
  device: Device;
  command: string;
  expiresAt: string;
  macPackage: MacPackageEnrollment | null;
}> {
  const res = await apiPost<AddPhysicalDeviceResponse>("/api/v1/devices/physical", {
    platform: "darwin",
    ...(input.ownerPersonId ? { ownerPersonId: input.ownerPersonId } : {}),
    ...(input.name?.trim() ? { name: input.name.trim() } : {}),
  });
  return {
    device: toDevice(res.device as unknown as DeviceSummaryWire),
    command: res.command,
    expiresAt: res.enrollToken.expiresAt,
    macPackage: res.macPackage ?? null,
  };
}

/** `POST /api/v1/devices/:id/report-lost`. The owner or an admin. */
export async function reportDeviceLost(
  deviceId: string,
): Promise<{ device: Device; revoked: ReportLostRevoked }> {
  const res = await apiPost<ReportDeviceLostResponse>(
    `/api/v1/devices/${deviceId}/report-lost`,
    {},
  );
  return { device: toDevice(res.device as unknown as DeviceSummaryWire), revoked: res.revoked };
}

/** `POST /api/v1/devices/:id/mark-found`. The owner or an admin. Restores nothing. */
export async function markDeviceFound(deviceId: string): Promise<Device> {
  const res = await apiPost<MarkDeviceFoundResponse>(`/api/v1/devices/${deviceId}/mark-found`, {});
  return toDevice(res.device as unknown as DeviceSummaryWire);
}
