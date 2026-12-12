import { HttpApiBuilder } from "@effect/platform";
import { Effect } from "effect";
import { NotPermittedError, authorizeDevice, isAdmin } from "../../domain/authz";
import { DeviceService } from "../../domain/device/DeviceService";
import { markDeviceFound, reportDeviceLost } from "../../domain/device/physical-lifecycle";
import { withPostureView } from "../../domain/device/posture";
import {
  createEnrollToken,
  listEnrollment,
  revokeDeviceCredential,
  revokeEnrollToken,
} from "../../domain/enrollment/enrollment";
import { addPhysicalDevice } from "../../domain/enrollment/physical-device";
import { Api } from "../api";
import { CurrentUserTag } from "../middleware/auth";

// The owner or an admin, for every endpoint here (`DeviceAction` "enroll", decision D5).
export const EnrollmentLive = HttpApiBuilder.group(Api, "enrollment", (handlers) =>
  handlers
    .handle("addPhysical", ({ payload }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        const ownerPersonId = payload.ownerPersonId ?? currentUser.personId;
        if (ownerPersonId !== currentUser.personId && !isAdmin(currentUser)) {
          return yield* Effect.fail(
            new NotPermittedError({
              reason:
                "A member can add a Mac only for themselves. An admin can add one for anyone.",
            }),
          );
        }
        const added = yield* addPhysicalDevice({
          orgId: currentUser.orgId,
          actorPersonId: currentUser.personId,
          ownerPersonId,
          name: payload.name,
          platform: payload.platform,
        });
        const deviceService = yield* DeviceService;
        const device = yield* deviceService
          .getById(added.deviceId, currentUser.orgId)
          .pipe(Effect.orDie);
        return {
          device: withPostureView(device),
          enrollToken: added.enrollToken,
          token: added.token,
          command: added.command,
          macPackage: added.macPackage ?? null,
        };
      }),
    )
    .handle("createToken", ({ path }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        yield* authorizeDevice(currentUser, path.id, "enroll");
        return yield* createEnrollToken({
          deviceId: path.id,
          orgId: currentUser.orgId,
          personId: currentUser.personId,
        });
      }),
    )
    .handle("list", ({ path }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        yield* authorizeDevice(currentUser, path.id, "enroll");
        return yield* listEnrollment({ deviceId: path.id });
      }),
    )
    .handle("revokeToken", ({ path }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        yield* authorizeDevice(currentUser, path.id, "enroll");
        return yield* revokeEnrollToken({
          deviceId: path.id,
          orgId: currentUser.orgId,
          tokenId: path.tokenId,
          personId: currentUser.personId,
        });
      }),
    )
    .handle("reportLost", ({ path }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        yield* authorizeDevice(currentUser, path.id, "reportLost");
        const { revoked } = yield* reportDeviceLost({
          deviceId: path.id,
          orgId: currentUser.orgId,
          actorPersonId: currentUser.personId,
        });
        // Read with the request's own org; the person's sign-in may be revoked by now, which
        // ends their next request, not this one.
        const deviceService = yield* DeviceService;
        const device = yield* deviceService.getById(path.id, currentUser.orgId).pipe(Effect.orDie);
        return { device: withPostureView(device), revoked };
      }),
    )
    .handle("markFound", ({ path }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        yield* authorizeDevice(currentUser, path.id, "reportLost");
        yield* markDeviceFound({
          deviceId: path.id,
          orgId: currentUser.orgId,
          actorPersonId: currentUser.personId,
        });
        const deviceService = yield* DeviceService;
        const device = yield* deviceService.getById(path.id, currentUser.orgId).pipe(Effect.orDie);
        return { device: withPostureView(device) };
      }),
    )
    .handle("revokeCredential", ({ path }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        yield* authorizeDevice(currentUser, path.id, "enroll");
        return yield* revokeDeviceCredential({
          deviceId: path.id,
          orgId: currentUser.orgId,
          credentialId: path.credentialId,
          personId: currentUser.personId,
        });
      }),
    ),
);
