// ---------------------------------------------------------------------------
// Role checks for HTTP handlers. The rules live in `@cloudable/contracts`
// (`domains/roles.ts`) so the console hides exactly what the control plane
// refuses. This module turns them into Effects a handler can `yield*`.
//
// Two failures, both declared on every endpoint by `http/api.ts`:
//
//   - `DeviceNotVisibleError` (404): the caller may not see this device at
//     all. Same answer as a device that does not exist, so a member cannot
//     learn which device ids are real.
//   - `NotPermittedError` (403): the caller can see the thing but may not do
//     this to it, or is not allowed this kind of action at all.
//
// `AdminRoleRequiredError` (403, `domain/people/authorization.ts`) is kept for
// the admin-only checks, since the console already reads it.
// ---------------------------------------------------------------------------
import {
  type DeviceAction,
  type RoleSubject,
  canActOnDevice,
  canDecideApprovals,
  canSeeDevice,
  deviceActionAppliesTo,
  isAdminRole,
} from "@cloudable/contracts";
import { devices } from "@cloudable/schema";
import { HttpApiSchema } from "@effect/platform";
import { eq } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { Db } from "../../db/layer";
import type { CurrentUser } from "../../http/middleware/auth";
import {
  type DeviceKindNotSupportedError,
  cloudDeviceNotSupported,
  physicalDeviceNotSupported,
} from "../device/errors";
import { AdminRoleRequiredError } from "../people/authorization";

export class NotPermittedError extends Schema.TaggedError<NotPermittedError>()(
  "NotPermittedError",
  { reason: Schema.String },
  HttpApiSchema.annotations({ status: 403 }),
) {}

export class DeviceNotVisibleError extends Schema.TaggedError<DeviceNotVisibleError>()(
  "DeviceNotVisibleError",
  { deviceId: Schema.String },
  HttpApiSchema.annotations({ status: 404 }),
) {}

export const subjectOf = (user: CurrentUser): RoleSubject => ({
  personId: user.personId,
  role: user.role,
  approver: user.approver,
});

export const isAdmin = (user: CurrentUser): boolean => isAdminRole(user.role);

export const isApproverOrAdmin = (user: CurrentUser): boolean =>
  canDecideApprovals(subjectOf(user));

/** Fails unless the caller is an admin. The role was read live by the auth middleware. */
export const requireAdminUser = (
  user: CurrentUser,
  reason = "Only an admin can do this.",
): Effect.Effect<void, AdminRoleRequiredError> =>
  isAdmin(user) ? Effect.void : Effect.fail(new AdminRoleRequiredError({ reason }));

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface DeviceAccessRow {
  readonly id: string;
  readonly orgId: string;
  readonly ownerPersonId: string | null;
  readonly kind: "cloud" | "physical";
}

const ACTION_REFUSAL: Record<DeviceAction, string> = {
  connect: "Only the device's owner can connect to it.",
  archive:
    "Only the device's owner can archive it. To archive someone else's device, offboard them.",
  restart: "Only the device's owner or an admin can restart it.",
  upgrade: "Only the device's owner or an admin can upgrade it.",
  snapshot: "Only the device's owner or an admin can take a snapshot of it.",
  packages: "Only the device's owner or an admin can ask for a package change.",
  resize: "Only the device's owner or an admin can ask to change its size.",
  power: "Only the device's owner or an admin can stop or start it.",
  editManifest: "Only an admin can change which packages a device may have.",
  enroll: "Only the device's owner or an admin can manage its enroll tokens and credential.",
  reportLost: "Only the device's owner or an admin can report it lost or found.",
  scan: "Only the device's owner or an admin can ask it to scan now.",
};

/** How each action reads in a "does not apply to this kind" message. */
const ACTION_NAME: Record<DeviceAction, string> = {
  connect: "Terminal, files and SSH",
  archive: "Archiving",
  restart: "Restart",
  upgrade: "Upgrade",
  snapshot: "Taking a snapshot",
  packages: "Asking for a package",
  resize: "Changing the size",
  power: "Stop and start",
  editManifest: "Changing the packages it may have",
  enroll: "Enrollment",
  reportLost: "Reporting lost or found",
  scan: "Vulnerability scanning",
};

/**
 * Reads the device and checks the caller against it. Fails with `DeviceNotVisibleError` when the
 * device does not exist, is in another org, or is not the caller's to see; with
 * `NotPermittedError` when they can see it but not do `action`; with `DeviceKindNotSupportedError`
 * (422) when they may, but the action does not apply to this kind of device (restart on a Mac,
 * report lost on a cloud device). `action` omitted means "see it".
 */
export const authorizeDevice = (
  user: CurrentUser,
  deviceId: string,
  action?: DeviceAction,
): Effect.Effect<
  DeviceAccessRow,
  DeviceNotVisibleError | NotPermittedError | DeviceKindNotSupportedError,
  Db
> =>
  Effect.gen(function* () {
    if (!UUID_PATTERN.test(deviceId)) {
      return yield* Effect.fail(new DeviceNotVisibleError({ deviceId }));
    }
    const db = yield* Db;
    const rows = yield* Effect.tryPromise(() =>
      db
        .select({
          id: devices.id,
          orgId: devices.orgId,
          ownerPersonId: devices.ownerPersonId,
          kind: devices.kind,
        })
        .from(devices)
        .where(eq(devices.id, deviceId))
        .limit(1),
    ).pipe(Effect.orDie);
    const device = rows[0];
    const subject = subjectOf(user);
    if (!device || device.orgId !== user.orgId || !canSeeDevice(subject, device)) {
      return yield* Effect.fail(new DeviceNotVisibleError({ deviceId }));
    }
    if (action !== undefined && !canActOnDevice(subject, device, action)) {
      return yield* Effect.fail(new NotPermittedError({ reason: ACTION_REFUSAL[action] }));
    }
    if (action !== undefined && !deviceActionAppliesTo(action, device.kind)) {
      return yield* Effect.fail(
        device.kind === "physical"
          ? physicalDeviceNotSupported(ACTION_NAME[action])
          : cloudDeviceNotSupported(ACTION_NAME[action]),
      );
    }
    return device;
  });

/** Whether the caller may see everything of a kind (admin), or only their own. */
export const ownOnlyFilter = (user: CurrentUser): string | undefined =>
  isAdmin(user) ? undefined : user.personId;
