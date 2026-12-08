import { HttpApiBuilder } from "@effect/platform";
import { Effect } from "effect";
import { authorizeDevice } from "../../domain/authz";
import {
  createEnrollToken,
  listEnrollment,
  revokeDeviceCredential,
  revokeEnrollToken,
} from "../../domain/enrollment/enrollment";
import { Api } from "../api";
import { CurrentUserTag } from "../middleware/auth";

// The owner or an admin, for every endpoint here (`DeviceAction` "enroll", decision D5).
export const EnrollmentLive = HttpApiBuilder.group(Api, "enrollment", (handlers) =>
  handlers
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
