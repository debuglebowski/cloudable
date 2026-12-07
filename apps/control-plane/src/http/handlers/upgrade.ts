import type { ApiErrorBody } from "@cloudable/contracts";
import { HttpApiBuilder, HttpServerResponse } from "@effect/platform";
import { Effect } from "effect";
import { ulid } from "ulid";
import { authorizeDevice } from "../../domain/authz";
import { DeviceService } from "../../domain/device/DeviceService";
import { upgradeDevice } from "../../domain/upgrade/UpgradeService";
import { UpgradeError } from "../../domain/upgrade/types";
import { Api } from "../api";
import { CurrentUserTag } from "../middleware/auth";
import { mapErrorToResponse } from "../middleware/error-mapper";

const statusFor = (error: UpgradeError): number => {
  switch (error.reason) {
    case "device_not_found":
      return 404;
    case "not_eligible":
    case "device_stopped":
      return 409;
    default:
      return 500;
  }
};

const errorBodyFor = (error: UpgradeError): ApiErrorBody => ({
  error: {
    code: error.reason,
    message:
      error.reason === "not_eligible"
        ? `Device is not eligible for another upgrade attempt until ${error.nextEligibleAt?.toISOString()}.`
        : error.reason === "device_not_found"
          ? "Device not found."
          : error.reason === "device_stopped"
            ? "The device is stopped. Start it first."
            : "An unexpected error occurred while upgrading the device.",
    requestId: ulid(),
    // `exactOptionalPropertyTypes`: only include `details` when there's
    // something to put in it, rather than assigning it `undefined`.
    ...(error.nextEligibleAt
      ? { details: { nextEligibleAt: error.nextEligibleAt.toISOString() } }
      : {}),
  },
});

export const UpgradeLive = HttpApiBuilder.group(Api, "upgrade", (handlers) =>
  handlers.handle("triggerUpgrade", ({ path, payload }) =>
    // The owner or an admin; the upgrade is recorded with who asked. Checked outside the
    // catch-all below, which would turn a refusal into a 500.
    Effect.flatMap(CurrentUserTag, (currentUser) =>
      authorizeDevice(currentUser, path.deviceId, "upgrade"),
    ).pipe(
      Effect.zipRight(
        Effect.gen(function* () {
          const currentUser = yield* CurrentUserTag;
          // `upgradeDevice`'s own signature doesn't take an `orgId` — this
          // scoped fetch is the tenant-ownership gate in front of it, same
          // reasoning as `archive`/`offboarding`'s handlers. Reusing
          // `DeviceService.getById`'s existing org check rather than
          // duplicating a second device query here.
          const deviceService = yield* DeviceService;
          yield* deviceService.getById(path.deviceId, currentUser.orgId).pipe(
            Effect.catchTags({
              DeviceNotFoundError: () =>
                Effect.fail(
                  new UpgradeError({ reason: "device_not_found", cause: path.deviceId }),
                ),
              DeviceServiceError: (cause) =>
                Effect.fail(new UpgradeError({ reason: "db_error", cause })),
            }),
          );
          return yield* upgradeDevice(
            path.deviceId,
            payload.targetImage,
            payload.snapshotScope,
            currentUser.personId,
          );
        }).pipe(
          Effect.map((result) => ({
            ...result,
            nextEligibleAt: result.nextEligibleAt.toISOString(),
          })),
          // Precondition failures (device not found / still in backoff) map to
          // their own status codes. `HttpServerResponse.json` can itself fail to
          // serialize (`HttpBodyError`) — practically never for these plain
          // literal bodies, so `orDie` closes that channel rather than
          // threading it through the endpoint's (currently `never`) error type.
          Effect.catchTag("UpgradeError", (error) =>
            HttpServerResponse.json(errorBodyFor(error), { status: statusFor(error) }).pipe(
              Effect.orDie,
            ),
          ),
          // Anything else (an EventBus write failure, an unexpected defect) is a
          // genuine infra fault, not a modeled outcome — collapse to a 500.
          Effect.catchAll((cause) => mapErrorToResponse(cause, ulid()).pipe(Effect.orDie)),
        ),
      ),
    ),
  ),
);
