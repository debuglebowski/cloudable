import { HttpApiSchema } from "@effect/platform";
import { Schema } from "effect";
import { ulid } from "ulid";

/**
 * Typed HTTP errors for the devices API. Declared with `Schema.TaggedError`
 * so the same class is both the `DeviceService`/domain failure type and the
 * `HttpApiEndpoint.addError` schema — no separate mapping layer between the
 * two. Fields nest under `error` to keep the wire shape consistent with
 * `@cloudable/contracts`' `ApiErrorBody`.
 */
export class DeviceNotFoundError extends Schema.TaggedError<DeviceNotFoundError>(
  "DeviceNotFoundError",
)("DeviceNotFoundError", {
  error: Schema.Struct({
    code: Schema.Literal("not_found"),
    message: Schema.String,
    requestId: Schema.String,
  }),
}) {}

/**
 * A create-device request whose provider/region/image combination doesn't
 * hold — region supplied for a provider that has none, region missing for
 * one that requires it, or a region/image that isn't in the org's enabled
 * catalog. The dropdown already restricts the happy path client-side; this
 * is what stops a raw API call from bypassing it.
 */
export class InvalidDeviceRequestError extends Schema.TaggedError<InvalidDeviceRequestError>(
  "InvalidDeviceRequestError",
)("InvalidDeviceRequestError", {
  error: Schema.Struct({
    code: Schema.Literal("invalid_device_request"),
    message: Schema.String,
    requestId: Schema.String,
  }),
}) {}

/** A malformed `cursor` query param on `GET /api/v1/devices` — a client input error, not an infra failure. */
export class InvalidCursorError extends Schema.TaggedError<InvalidCursorError>(
  "InvalidCursorError",
)("InvalidCursorError", {
  error: Schema.Struct({
    code: Schema.Literal("invalid_cursor"),
    message: Schema.String,
    requestId: Schema.String,
  }),
}) {}

/** Restart only makes sense for a live, running device — a stopped, archived,
 * errored, or still-provisioning one has nothing to reboot. */
export class DeviceNotRunningError extends Schema.TaggedError<DeviceNotRunningError>(
  "DeviceNotRunningError",
)("DeviceNotRunningError", {
  error: Schema.Struct({
    code: Schema.Literal("device_not_running"),
    message: Schema.String,
    requestId: Schema.String,
  }),
}) {}

/** Stop or start asked of a device in the wrong state for it: stopping one that is not
 * running, starting one that is not stopped, or either while the last one is still under
 * way. The message says what to do instead. */
export class DevicePowerConflictError extends Schema.TaggedError<DevicePowerConflictError>(
  "DevicePowerConflictError",
)("DevicePowerConflictError", {
  error: Schema.Struct({
    code: Schema.Literal("device_not_running", "device_not_stopped", "device_busy"),
    message: Schema.String,
    requestId: Schema.String,
  }),
}) {}

const LockConflictSchema = Schema.Struct({
  packageName: Schema.String,
  lockedAtScope: Schema.Literal("org", "profile", "device"),
  lockedAtScopeId: Schema.String,
  lockedVersionPin: Schema.NullOr(Schema.String),
});

/**
 * Overriding a locked manifest entry below its scope is a
 * validation error at edit time (HTTP 422), never a silent no-op.
 */
export class PackageLockConflictError extends Schema.TaggedError<PackageLockConflictError>(
  "PackageLockConflictError",
)("PackageLockConflictError", {
  error: Schema.Struct({
    code: Schema.Literal("locked_entry_conflict"),
    message: Schema.String,
    requestId: Schema.String,
    details: Schema.Struct({
      conflicts: Schema.Array(LockConflictSchema),
    }),
  }),
}) {}

/**
 * A package action the control plane declined to record (HTTP 422).
 *
 * Refusals, not failures: the device was never asked. `baseline_package`
 * covers the deliberate refusal to install or remove anything the image
 * shipped with — uninstalling `systemd` through a button with no undo is not a
 * capability worth having. `already_pending` stops a second request stacking
 * up behind one the agent has not answered yet.
 */
export class PackageActionRejected extends Schema.TaggedError<PackageActionRejected>(
  "PackageActionRejected",
)("PackageActionRejected", {
  error: Schema.Struct({
    code: Schema.Literal(
      "invalid_package_name",
      "baseline_package",
      "already_pending",
      "write_failed",
      "reason_required",
      // Uninstalling a package set to Ensure: Cloudable would put it straight back.
      "ensured_package",
      // A physical device (a Mac): only brew: packages can be installed or removed on it.
      // Added later, additive.
      "read_only_device",
      // An install of a pinned brew: entry: Homebrew installs only the current version.
      "version_pin_not_installable",
    ),
    message: Schema.String,
    requestId: Schema.String,
  }),
}) {}

/**
 * An edit whose *Ensure* setting cannot hold: the package is not one Cloudable
 * can install, or *Ensure latest version* is combined with a version pin.
 * HTTP 422, checked before anything is written or any approval is asked for.
 */
export class PackageEnsureSettingError extends Schema.TaggedError<PackageEnsureSettingError>(
  "PackageEnsureSettingError",
)("PackageEnsureSettingError", {
  error: Schema.Struct({
    code: Schema.Literal("invalid_ensure_setting"),
    message: Schema.String,
    requestId: Schema.String,
    details: Schema.Struct({
      problems: Schema.Array(
        Schema.Struct({
          packageName: Schema.String,
          reason: Schema.Literal(
            "not_installable",
            "ensure_latest_with_pin",
            "invalid_version_pin",
            // A pinned brew: entry: Homebrew installs only the current version. Additive.
            "version_pin_not_installable",
          ),
          message: Schema.String,
        }),
      ),
    }),
  }),
}) {}

/**
 * An action that does not apply to this kind of device (HTTP 422). A Mac has no power, restart,
 * size, image, snapshots or live access through Cloudable; a cloud device cannot be lost. Not a
 * 404: the device exists and the caller may see it. The message says so in words. The rule is
 * `deviceActionAppliesTo` in `@cloudable/contracts`. Declared on every endpoint (`http/api.ts`).
 */
export class DeviceKindNotSupportedError extends Schema.TaggedError<DeviceKindNotSupportedError>(
  "DeviceKindNotSupportedError",
)(
  "DeviceKindNotSupportedError",
  {
    error: Schema.Struct({
      code: Schema.Literal("not_supported_for_physical_device", "not_supported_for_cloud_device"),
      message: Schema.String,
      requestId: Schema.String,
    }),
  },
  HttpApiSchema.annotations({ status: 422 }),
) {}

export const physicalDeviceNotSupported = (what: string): DeviceKindNotSupportedError =>
  new DeviceKindNotSupportedError({
    error: {
      code: "not_supported_for_physical_device",
      message: `This device is a Mac. ${what} works on cloud devices only.`,
      requestId: ulid(),
    },
  });

export const cloudDeviceNotSupported = (what: string): DeviceKindNotSupportedError =>
  new DeviceKindNotSupportedError({
    error: {
      code: "not_supported_for_cloud_device",
      message: `This is a cloud device. ${what} works on Macs only.`,
      requestId: ulid(),
    },
  });

export const ensureSettingError = (
  problems: ReadonlyArray<{
    packageName: string;
    reason:
      | "not_installable"
      | "ensure_latest_with_pin"
      | "invalid_version_pin"
      | "version_pin_not_installable";
    message: string;
  }>,
): PackageEnsureSettingError =>
  new PackageEnsureSettingError({
    error: {
      code: "invalid_ensure_setting",
      message: problems.map((problem) => problem.message).join(" "),
      requestId: ulid(),
      details: { problems: [...problems] },
    },
  });
