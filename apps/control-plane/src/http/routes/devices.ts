import { type AccessMethodsEnabled, isValidDeclaredPackageName } from "@cloudable/contracts";
import { HttpApiEndpoint, HttpApiGroup } from "@effect/platform";
import { Schema } from "effect";
import {
  DeviceNotFoundError,
  DevicePowerConflictError,
  InvalidCursorError,
  InvalidDeviceRequestError,
  PackageActionRejected,
  PackageEnsureSettingError,
  PackageLockConflictError,
} from "../../domain/device/errors";
import { ResizeRefusedError } from "../../domain/device/resize";
import { CurrentUserAuthentication } from "../middleware/auth";
import { ApprovalResource } from "./approvals";

const deviceProviderSchema = Schema.Literal("azure", "docker", "fake");

const deviceStateSchema = Schema.Literal(
  "provisioning",
  "running",
  "stopped",
  "archived_restorable",
  "archived_expired",
  "error",
);

const manifestScopeSchema = Schema.Literal("org", "profile", "device");

// What Cloudable does about a declared package. See `PackageSetting` in the contracts package.
export const packageSettingSchema = Schema.Literal("allowed", "ensure_installed", "ensure_latest");

export const ensureApprovalSchema = Schema.Struct({
  packageName: Schema.String,
  approvalId: Schema.String,
  status: Schema.Literal("pending", "approved", "rejected", "expired"),
});

const resolvedManifestEntrySchema = Schema.Struct({
  packageName: Schema.String,
  versionPin: Schema.NullOr(Schema.String),
  locked: Schema.Boolean,
  excluded: Schema.Boolean,
  partOf: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  setting: packageSettingSchema,
  source: manifestScopeSchema,
  resolvedFromScopeId: Schema.String,
});

const resolvedPersistentPathsSchema = Schema.Struct({
  value: Schema.Array(Schema.String),
  source: manifestScopeSchema,
  resolvedFromScopeId: Schema.String,
});

/**
 * Every key of `AccessMethodsEnabled` must appear here. An Effect `Schema.Struct` STRIPS
 * fields it does not declare when encoding the response, so a key missing from this list
 * is computed correctly server-side and then silently deleted on the way out — which is
 * exactly what happened when `files` was added: the resolver merged it, the policy gate
 * honoured it, and the wire never carried it, so the CLI and console both reported a
 * device as having only a web terminal and SSH.
 *
 * TypeScript cannot catch that on its own, because a Schema is a runtime value and not the
 * interface. The `satisfies` below is the link: it fails to compile if this struct and
 * `AccessMethodsEnabled` ever disagree about which keys exist.
 */
const accessMethodsEnabledValueSchema = Schema.Struct({
  webTerminal: Schema.Boolean,
  ssh: Schema.Boolean,
  files: Schema.Boolean,
  snapshotInspect: Schema.Boolean,
});

const _accessMethodsKeysMatchContract = {} as Schema.Schema.Type<
  typeof accessMethodsEnabledValueSchema
> satisfies AccessMethodsEnabled;

const resolvedAccessMethodsEnabledSchema = Schema.Struct({
  value: accessMethodsEnabledValueSchema,
  source: manifestScopeSchema,
  resolvedFromScopeId: Schema.String,
});

// Device posture (decision D9), as `DevicePostureView` in contracts.
const postureSourceSchema = Schema.NullOr(Schema.Literal("agent", "azure_platform"));
const postureFactSchema = Schema.Struct({
  value: Schema.NullOr(Schema.Boolean),
  source: postureSourceSchema,
});
const reportedPostureSchema = Schema.Struct({
  collectedAt: Schema.String,
  platform: Schema.Literal("linux", "darwin"),
  osName: Schema.NullOr(Schema.String),
  osVersion: Schema.NullOr(Schema.String),
  diskEncrypted: Schema.NullOr(Schema.Boolean),
  firewallEnabled: Schema.NullOr(Schema.Boolean),
  pendingUpdates: Schema.NullOr(Schema.Number),
  pendingSecurityUpdates: Schema.NullOr(Schema.Number),
  autoUpdatesEnabled: Schema.NullOr(Schema.Boolean),
  sipEnabled: Schema.NullOr(Schema.Boolean),
  gatekeeperEnabled: Schema.NullOr(Schema.Boolean),
  screenLockEnabled: Schema.NullOr(Schema.Boolean),
  serialNumber: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  // Absent from a posture stored before agents reported it.
  kernelRelease: Schema.optional(Schema.NullOr(Schema.String)),
  // Mac only. Absent from a posture stored before agents reported it.
  appCopies: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          bundleId: Schema.String,
          copies: Schema.Array(
            Schema.Struct({ path: Schema.String, version: Schema.NullOr(Schema.String) }),
          ),
        }),
      ),
    ),
  ),
});
const postureViewSchema = Schema.Struct({
  reported: Schema.NullOr(reportedPostureSchema),
  reportedAt: Schema.NullOr(Schema.String),
  diskEncrypted: postureFactSchema,
  firewallEnabled: postureFactSchema,
  securityUpdatesPendingSince: Schema.NullOr(Schema.String),
});

const deviceSummaryFields = {
  id: Schema.UUID,
  orgId: Schema.UUID,
  profileId: Schema.NullOr(Schema.UUID),
  ownerPersonId: Schema.NullOr(Schema.UUID),
  name: Schema.String,
  kind: Schema.Literal("cloud", "physical"),
  // Set for a cloud device, null for any other kind.
  cloud: Schema.NullOr(
    Schema.Struct({
      provider: deviceProviderSchema,
      region: Schema.NullOr(Schema.String),
      sizeSku: Schema.String,
      image: Schema.String,
      lastError: Schema.NullOr(Schema.String),
    }),
  ),
  // Set for a physical device (a Mac), null for any other kind. Optional: additive.
  physical: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        serialNumber: Schema.NullOr(Schema.String),
        model: Schema.NullOr(Schema.String),
        osVersion: Schema.NullOr(Schema.String),
        enrolledByPersonId: Schema.NullOr(Schema.String),
        enrolledAt: Schema.NullOr(Schema.DateFromString),
        lostAt: Schema.NullOr(Schema.DateFromString),
      }),
    ),
  ),
  state: deviceStateSchema,
  lastVerifiedAt: Schema.NullOr(Schema.DateFromString),
  createdAt: Schema.DateFromString,
  // Optional: additive, and absent from an older control plane.
  posture: Schema.optional(postureViewSchema),
};

export const deviceSummarySchema = Schema.Struct(deviceSummaryFields);

// Logging tier resolves org → device, same chain as everything
// else — `source` is "org" when the device has no override of its own,
// "device" when it does (never "profile" in v1 — the layer is inert).
const effectiveLoggingTierSchema = Schema.Struct({
  tier: Schema.Literal(1, 2),
  source: manifestScopeSchema,
});

const deviceDetailSchema = Schema.Struct({
  agentUpdate: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        installedVersion: Schema.String,
        desiredVersion: Schema.NullOr(Schema.String),
        releaseId: Schema.NullOr(Schema.String),
        status: Schema.String,
      }),
    ),
  ),
  desiredAgentRelease: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        version: Schema.String,
        releaseId: Schema.String,
      }),
    ),
  ),
  // A stop or start under way, else null. `state` changes once it is done.
  powerTransition: Schema.optional(Schema.NullOr(Schema.Literal("stopping", "starting"))),
  ...deviceSummaryFields,
  manifest: Schema.Array(resolvedManifestEntrySchema),
  persistentPaths: resolvedPersistentPathsSchema,
  accessMethodsEnabled: resolvedAccessMethodsEnabledSchema,
  loggingTier: effectiveLoggingTierSchema,
});

const pageInfoSchema = Schema.Struct({
  nextCursor: Schema.NullOr(Schema.String),
  hasMore: Schema.Boolean,
});

const createDevicePayloadSchema = Schema.Struct({
  // Optional — DeviceService.create generates a friendly, org-unique
  // default when omitted or blank.
  name: Schema.optional(Schema.String.pipe(Schema.minLength(1))),
  // Provider, size and image may be left out when the profile sets them.
  provider: Schema.optional(deviceProviderSchema),
  // Required iff provider === "azure" (and must name an org-enabled
  // region); forbidden otherwise — enforced in `DeviceService.create`,
  // not at the wire-schema level, since it needs the org's catalog to check
  // against.
  region: Schema.optional(Schema.String.pipe(Schema.minLength(1))),
  sizeSku: Schema.optional(Schema.String.pipe(Schema.minLength(1))),
  image: Schema.optional(Schema.String.pipe(Schema.minLength(1))),
  // Required, never omitted — a device always has exactly one owner,
  // always a person.
  ownerPersonId: Schema.UUID,
  profileId: Schema.optional(Schema.NullOr(Schema.UUID)),
});

const listDevicesUrlParamsSchema = Schema.Struct({
  cursor: Schema.optional(Schema.String),
  limit: Schema.optional(Schema.NumberFromString),
});

const listDevicesResponseSchema = Schema.Struct({
  items: Schema.Array(deviceSummarySchema),
  pageInfo: pageInfoSchema,
});

const deviceIdPathSchema = Schema.Struct({ id: Schema.UUID });

const computePointSchema = Schema.Struct({
  at: Schema.String,
  cpuAverage: Schema.NullOr(Schema.Number),
  cpuMax: Schema.NullOr(Schema.Number),
  creditsMin: Schema.NullOr(Schema.Number),
});

const deviceComputeSchema = Schema.Struct({
  sizeSku: Schema.String,
  available: Schema.Boolean,
  unavailableReason: Schema.optional(Schema.String),
  burstable: Schema.Boolean,
  hours: Schema.Number,
  points: Schema.Array(computePointSchema),
  summary: Schema.Struct({
    cpuAverage: Schema.NullOr(Schema.Number),
    cpuPeak: Schema.NullOr(Schema.Number),
    creditsNow: Schema.NullOr(Schema.Number),
    hoursWithoutCredits: Schema.NullOr(Schema.Number),
  }),
});

const resizeDevicePayloadSchema = Schema.Struct({
  sizeSku: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(64)),
  reason: Schema.String.pipe(Schema.maxLength(2000)),
});

const devicePowerResponseSchema = Schema.Struct({
  deviceId: Schema.String,
  state: Schema.Literal("stopping", "starting"),
});

const resizeDeviceResponseSchema = Schema.Struct({
  approvalId: Schema.String,
  status: Schema.Literal("pending", "approved", "rejected", "expired"),
});

// Moves a device to another profile, or off one (null).
const setDeviceProfilePayloadSchema = Schema.Struct({ profileId: Schema.NullOr(Schema.UUID) });

// An apt name, or `<manager>:<name>` (`npm:playwright`, `home:playwright-chromium`).
// See `PACKAGE_MANAGERS` in the contracts package.
const declaredPackageNameSchema = Schema.String.pipe(
  Schema.filter(isValidDeclaredPackageName, {
    message: () =>
      "not a valid package name: use an apt name or <npm|pipx|cargo|nix|home|mac|brew>:<name>",
  }),
);

const packageManifestEntrySchema = Schema.Struct({
  packageName: declaredPackageNameSchema,
  versionPin: Schema.optional(Schema.NullOr(Schema.String)),
  locked: Schema.optional(Schema.Boolean),
  // `true` writes "not on this device", overriding the org's entry. An
  // omitted field keeps the device row's current value, so this never
  // silently resets a pin (see `DeviceService.updatePackages`).
  excluded: Schema.optional(Schema.Boolean),
  // The declared parent this package is part of. Null clears it.
  partOf: Schema.optional(Schema.NullOr(declaredPackageNameSchema)),
  // Why it is allowed. Free text for people; nothing acts on it.
  description: Schema.optional(Schema.NullOr(Schema.String.pipe(Schema.maxLength(500)))),
  // Moving to an ensure setting waits for a `package_ensure` approval.
  setting: Schema.optional(packageSettingSchema),
}).pipe(
  Schema.filter((entry) => entry.partOf !== entry.packageName, {
    message: () => "a package cannot be part of itself",
  }),
);

const updateDevicePackagesPayloadSchema = Schema.Struct({
  upserts: Schema.optional(Schema.Array(packageManifestEntrySchema)),
  removals: Schema.optional(Schema.Array(Schema.String.pipe(Schema.minLength(1)))),
});

const updateDevicePackagesResponseSchema = Schema.Struct({
  manifest: Schema.Array(resolvedManifestEntrySchema),
  // One per edit that set an ensure setting; those wait for their approval.
  ensureApprovals: Schema.optional(Schema.Array(ensureApprovalSchema)),
});

const manifestHistoryStateSchema = Schema.Struct({
  versionPin: Schema.NullOr(Schema.String),
  locked: Schema.Boolean,
  excluded: Schema.Boolean,
  partOf: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  // Absent on changes recorded before settings existed: those were all `allowed`.
  setting: Schema.optional(packageSettingSchema),
});

/**
 * One recorded manifest change. `previous`/`current` are `null` when the
 * package had no entry on that side, so an add reads as `null -> value` and a
 * removal as `value -> null`.
 */
const manifestHistoryEntrySchema = Schema.Struct({
  id: Schema.String,
  occurredAt: Schema.String,
  recordedAt: Schema.String,
  actorType: Schema.Literal("person", "system", "agent", "idp"),
  actorId: Schema.String,
  correlationId: Schema.String,
  scope: Schema.Literal("org", "profile", "device"),
  packageName: Schema.String,
  previous: Schema.NullOr(manifestHistoryStateSchema),
  current: Schema.NullOr(manifestHistoryStateSchema),
});

const packageRowSchema = Schema.Struct({
  packageName: Schema.String,
  // `null` is a real value here, not a missing one: the agent found the
  // package installed and no manifest entry covers it.
  permission: Schema.NullOr(Schema.Literal("allowed", "disallowed")),
  versionPin: Schema.NullOr(Schema.String),
  source: Schema.NullOr(manifestScopeSchema),
  sourceProfileId: Schema.optional(Schema.String),
  // "unknown" is not "not_installed" — a device that has never reported has
  // told us nothing.
  installed: Schema.Literal("installed", "not_installed", "unknown"),
  installedVersion: Schema.optional(Schema.String),
  versionMismatch: Schema.Boolean,
  isBaseline: Schema.Boolean,
  partOf: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  installedAsDependency: Schema.optional(Schema.Boolean),
  pendingAction: Schema.optional(
    Schema.Struct({
      id: Schema.String,
      op: Schema.Literal("install", "uninstall"),
      trigger: Schema.optional(Schema.Literal("person", "ensure_installed", "ensure_latest")),
      status: Schema.Literal("pending", "running", "succeeded", "failed", "expired"),
      requestedAt: Schema.String,
      failureReason: Schema.optional(Schema.String),
    }),
  ),
  setting: Schema.optional(packageSettingSchema),
  availableVersion: Schema.optional(Schema.String),
  ensureFailure: Schema.optional(
    Schema.Struct({
      failedAt: Schema.String,
      reason: Schema.String,
      nextAttemptAt: Schema.String,
    }),
  ),
});

const devicePackagesResponseSchema = Schema.Struct({
  items: Schema.Array(packageRowSchema),
  lastReportedAt: Schema.NullOr(Schema.String),
});

const packageActionPathSchema = Schema.Struct({
  id: Schema.UUID,
  packageName: Schema.String.pipe(Schema.minLength(1)),
});

const createPackageActionPayloadSchema = Schema.Struct({
  op: Schema.Literal("install", "uninstall"),
  // Shown to the approver of an install. Defaults to "Install <package>".
  reason: Schema.optional(Schema.String),
});

// An install that waits for an approver comes back with `action: null` and the pending
// `approval`; the action is queued when it is granted. A removal, or an install the org lets
// through without sign-off, comes back with the queued `action`.
const createPackageActionResponseSchema = Schema.Struct({
  action: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      op: Schema.Literal("install", "uninstall"),
      status: Schema.Literal("pending", "running", "succeeded", "failed", "expired"),
      requestedAt: Schema.String,
      failureReason: Schema.optional(Schema.String),
    }),
  ),
  approval: Schema.NullOr(ApprovalResource),
});

const manifestHistoryUrlParamsSchema = Schema.Struct({
  limit: Schema.optional(Schema.NumberFromString),
  cursor: Schema.optional(Schema.String),
});

const manifestHistoryResponseSchema = Schema.Struct({
  items: Schema.Array(manifestHistoryEntrySchema),
  nextCursor: Schema.NullOr(Schema.String),
});

/**
 * Device desired-state API. All endpoints live under
 * `/api/v1/devices`; `.prefix()` is called last (after every `.add()`) since
 * `HttpApiGroup#prefix` only prefixes endpoints already added to the group.
 */
export const DevicesGroup = HttpApiGroup.make("devices")
  .add(
    HttpApiEndpoint.post("create", "/")
      .setPayload(createDevicePayloadSchema)
      .addSuccess(deviceSummarySchema, { status: 201 })
      .addError(InvalidDeviceRequestError, { status: 422 }),
  )
  .add(
    HttpApiEndpoint.get("list", "/")
      .setUrlParams(listDevicesUrlParamsSchema)
      .addSuccess(listDevicesResponseSchema)
      .addError(InvalidCursorError, { status: 400 }),
  )
  .add(
    HttpApiEndpoint.get("byId", "/:id")
      .setPath(deviceIdPathSchema)
      .addSuccess(deviceDetailSchema)
      .addError(DeviceNotFoundError, { status: 404 }),
  )
  .add(
    // How hard the device works, from the cloud provider's own measurements: hourly CPU and,
    // on a burstable size, CPU credits. The owner or an admin.
    HttpApiEndpoint.get("compute", "/:id/compute")
      .setPath(deviceIdPathSchema)
      .setUrlParams(Schema.Struct({ hours: Schema.optional(Schema.NumberFromString) }))
      .addSuccess(deviceComputeSchema)
      .addError(DeviceNotFoundError, { status: 404 }),
  )
  .add(
    // Ask for a new size. Waits for a `device_resize` approval; carried out in the background.
    HttpApiEndpoint.post("resize", "/:id/resize")
      .setPath(deviceIdPathSchema)
      .setPayload(resizeDevicePayloadSchema)
      .addSuccess(resizeDeviceResponseSchema, { status: 202 })
      .addError(ResizeRefusedError, { status: 422 }),
  )
  .add(
    // Stop the device to save money: deallocated, no compute cost, disks stay. The owner or
    // an admin, no approval. Carried out in the background.
    HttpApiEndpoint.post("stop", "/:id/stop")
      .setPath(deviceIdPathSchema)
      .addSuccess(devicePowerResponseSchema, { status: 202 })
      .addError(DeviceNotFoundError, { status: 404 })
      .addError(DevicePowerConflictError, { status: 409 }),
  )
  .add(
    // Start a stopped device, exactly as it was. Same people, same background run.
    HttpApiEndpoint.post("start", "/:id/start")
      .setPath(deviceIdPathSchema)
      .addSuccess(devicePowerResponseSchema, { status: 202 })
      .addError(DeviceNotFoundError, { status: 404 })
      .addError(DevicePowerConflictError, { status: 409 }),
  )
  .add(
    // An admin moves a device to another profile, or off one. Recorded as
    // `device.profile_assigned`.
    HttpApiEndpoint.put("setProfile", "/:id/profile")
      .setPath(deviceIdPathSchema)
      .setPayload(setDeviceProfilePayloadSchema)
      .addSuccess(deviceSummarySchema)
      .addError(DeviceNotFoundError, { status: 404 })
      .addError(InvalidDeviceRequestError, { status: 422 }),
  )
  .add(
    HttpApiEndpoint.patch("updatePackages", "/:id/packages")
      .setPath(deviceIdPathSchema)
      .setPayload(updateDevicePackagesPayloadSchema)
      .addSuccess(updateDevicePackagesResponseSchema)
      .addError(DeviceNotFoundError, { status: 404 })
      .addError(PackageLockConflictError, { status: 422 })
      .addError(PackageEnsureSettingError, { status: 422 }),
  )
  .add(
    // The packages table: what the manifest allows, joined with what the agent
    // reported is actually installed.
    HttpApiEndpoint.get("packages", "/:id/packages")
      .setPath(deviceIdPathSchema)
      .addSuccess(devicePackagesResponseSchema)
      .addError(DeviceNotFoundError, { status: 404 }),
  )
  .add(
    // Asks the device to install or remove one package. Nothing happens at
    // the moment of the request beyond recording it — the agent collects it on
    // its next poll.
    HttpApiEndpoint.post("createPackageAction", "/:id/packages/:packageName/actions")
      .setPath(packageActionPathSchema)
      .setPayload(createPackageActionPayloadSchema)
      .addSuccess(createPackageActionResponseSchema, { status: 202 })
      .addError(DeviceNotFoundError, { status: 404 })
      .addError(PackageActionRejected, { status: 422 }),
  )
  .add(
    // Read-only projection over the append-only event log: every package
    // manifest change that affects this device, its own and the org's.
    HttpApiEndpoint.get("manifestHistory", "/:id/manifest-history")
      .setPath(deviceIdPathSchema)
      .setUrlParams(manifestHistoryUrlParamsSchema)
      .addSuccess(manifestHistoryResponseSchema)
      .addError(DeviceNotFoundError, { status: 404 }),
  )
  .prefix("/api/v1/devices")
  .middleware(CurrentUserAuthentication);
