import { HttpApiBuilder } from "@effect/platform";
import { Effect } from "effect";
import { ulid } from "ulid";
import { getAgentRelease } from "../../domain/agent-update/release";
import { authorizeDevice, ownOnlyFilter, requireAdminUser } from "../../domain/authz";
import { DeviceService } from "../../domain/device/DeviceService";
import { DEFAULT_COMPUTE_HOURS, deviceCompute } from "../../domain/device/compute";
import { DeviceNotFoundError } from "../../domain/device/errors";
import { toActionView } from "../../domain/device/package-actions";
import { requestDeviceManifestEdit } from "../../domain/device/package-ensure";
import { requestPackageAction } from "../../domain/device/package-request";
import { postureViewOf, withPostureView } from "../../domain/device/posture";
import { powerTransitionFor, requestDevicePower } from "../../domain/device/power";
import { requestDeviceResize } from "../../domain/device/resize";
import { TunnelRelay } from "../../tunnel/relay";
import { Api } from "../api";
import { CurrentUserTag } from "../middleware/auth";
import { toApprovalWire } from "../routes/approvals";

export const DevicesLive = HttpApiBuilder.group(Api, "devices", (handlers) =>
  handlers
    .handle("create", ({ payload }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        // Members do not create devices. An admin creates one for a person, and
        // `DeviceService.create` checks that person is active, in this org, and has no
        // other live device.
        yield* requireAdminUser(currentUser, "Only an admin can create a device.");
        const deviceService = yield* DeviceService;
        return yield* deviceService
          .create({
            orgId: currentUser.orgId,
            ...(payload.name !== undefined ? { name: payload.name } : {}),
            provider: payload.provider,
            region: payload.region ?? null,
            sizeSku: payload.sizeSku,
            image: payload.image,
            ownerPersonId: payload.ownerPersonId,
            profileId: payload.profileId ?? null,
            actorPersonId: currentUser.personId,
          })
          .pipe(Effect.map(withPostureView), Effect.catchTag("DeviceServiceError", Effect.die));
      }),
    )
    .handle("list", ({ urlParams }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        const deviceService = yield* DeviceService;
        const result = yield* deviceService
          .list({
            orgId: currentUser.orgId,
            ownerPersonId: ownOnlyFilter(currentUser),
            cursor: urlParams.cursor,
            limit: urlParams.limit,
          })
          .pipe(Effect.catchTag("DeviceServiceError", Effect.die));
        return {
          items: result.items.map(withPostureView),
          pageInfo: { nextCursor: result.nextCursor, hasMore: result.hasMore },
        };
      }),
    )
    .handle("byId", ({ path }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        yield* authorizeDevice(currentUser, path.id);
        const deviceService = yield* DeviceService;
        const device = yield* deviceService
          .getById(path.id, currentUser.orgId)
          .pipe(Effect.catchTag("DeviceServiceError", Effect.die));
        const release = getAgentRelease();
        return {
          ...device,
          posture: postureViewOf(device),
          powerTransition: powerTransitionFor(device.id),
          desiredAgentRelease: release
            ? { version: release.version, releaseId: release.releaseId }
            : null,
        };
      }),
    )
    .handle("compute", ({ path, urlParams }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        // The same people who may restart it: the owner or an admin.
        yield* authorizeDevice(currentUser, path.id, "restart");
        const hours = Math.min(
          Math.max(Math.round(urlParams.hours ?? DEFAULT_COMPUTE_HOURS), 1),
          720,
        );
        const compute = yield* deviceCompute(path.id, currentUser.orgId, hours);
        if (!compute) {
          return yield* Effect.fail(
            new DeviceNotFoundError({
              error: {
                code: "not_found",
                message: `Device ${path.id} not found`,
                requestId: ulid(),
              },
            }),
          );
        }
        return compute;
      }),
    )
    .handle("resize", ({ path, payload }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        yield* authorizeDevice(currentUser, path.id, "resize");
        return yield* requestDeviceResize({
          deviceId: path.id,
          orgId: currentUser.orgId,
          personId: currentUser.personId,
          sizeSku: payload.sizeSku,
          reason: payload.reason,
        });
      }),
    )
    .handle("stop", ({ path }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        yield* authorizeDevice(currentUser, path.id, "power");
        const accepted = yield* requestDevicePower({
          deviceId: path.id,
          orgId: currentUser.orgId,
          personId: currentUser.personId,
          action: "stop",
        });
        // The device is going away: end its live terminal, file and SSH sessions now and
        // tell the browser, the same as a restart does. The tunnel refuses new ones while it
        // is stopping.
        const tunnelRelay = yield* TunnelRelay;
        yield* tunnelRelay
          .terminateSessionsForDevice({
            orgId: currentUser.orgId,
            deviceId: path.id,
            reason: "device_stopped",
          })
          .pipe(Effect.catchTag("TunnelError", (e) => Effect.die(e)));
        return accepted;
      }),
    )
    .handle("start", ({ path }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        yield* authorizeDevice(currentUser, path.id, "power");
        return yield* requestDevicePower({
          deviceId: path.id,
          orgId: currentUser.orgId,
          personId: currentUser.personId,
          action: "start",
        });
      }),
    )
    .handle("setProfile", ({ path, payload }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        // Which profile a device is on is configuration, the same as creating it on one.
        yield* requireAdminUser(currentUser, "Only an admin can move a device to another profile.");
        const deviceService = yield* DeviceService;
        return yield* deviceService
          .setProfile({
            deviceId: path.id,
            orgId: currentUser.orgId,
            profileId: payload.profileId,
            actorPersonId: currentUser.personId,
          })
          .pipe(Effect.map(withPostureView), Effect.catchTag("DeviceServiceError", Effect.die));
      }),
    )
    .handle("updatePackages", ({ path, payload }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        yield* authorizeDevice(currentUser, path.id, "editManifest");
        // An edit that sets a package to Ensure waits for its approval; everything else applies now.
        return yield* requestDeviceManifestEdit({
          deviceId: path.id,
          orgId: currentUser.orgId,
          personId: currentUser.personId,
          upserts: payload.upserts,
          removals: payload.removals,
        }).pipe(Effect.catchTag("DeviceServiceError", Effect.die));
      }),
    )
    .handle("packages", ({ path }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        yield* authorizeDevice(currentUser, path.id);
        const deviceService = yield* DeviceService;
        return yield* deviceService
          .packagesView(path.id, currentUser.orgId)
          .pipe(Effect.catchTag("DeviceServiceError", Effect.die));
      }),
    )
    .handle("createPackageAction", ({ path, payload }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        // The owner may ask on their own device, an admin on any. An install then waits for
        // an approver unless the org set `package_install` to "none"; a removal is queued.
        yield* authorizeDevice(currentUser, path.id, "packages");
        const result = yield* requestPackageAction({
          deviceId: path.id,
          orgId: currentUser.orgId,
          personId: currentUser.personId,
          packageName: path.packageName,
          op: payload.op,
          reason: payload.reason,
        });
        return {
          action: result.action ? toActionView(result.action) : null,
          approval: result.approval ? toApprovalWire(result.approval) : null,
        };
      }),
    )
    .handle("manifestHistory", ({ path, urlParams }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        yield* authorizeDevice(currentUser, path.id);
        const deviceService = yield* DeviceService;
        return yield* deviceService
          .manifestHistory({
            orgId: currentUser.orgId,
            deviceId: path.id,
            limit: urlParams.limit,
            cursor: urlParams.cursor,
          })
          .pipe(Effect.catchTag("ManifestHistoryError", Effect.die));
      }),
    ),
);
