import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "@effect/platform";
import { Schema } from "effect";
import { DeviceNotFoundError, DeviceNotRunningError } from "../../domain/device/errors";
import { CurrentUserAuthentication } from "../middleware/auth";

/**
 * `POST /api/v1/devices/:deviceId/restart` — reboots a running device's underlying
 * compute in place. See `apps/control-plane/src/domain/device/restart.ts` for the
 * actual `ProvisioningService.restart()` + `device.stopped`/`device.started` event
 * pair this endpoint drives.
 */
export const RestartResponse = Schema.Struct({
  deviceId: Schema.String,
  state: Schema.Literal("running"),
  restartedAt: Schema.String,
});

export const RestartGroup = HttpApiGroup.make("restart")
  .add(
    HttpApiEndpoint.post(
      "restartDevice",
    )`/api/v1/devices/${HttpApiSchema.param("deviceId", Schema.String)}/restart`
      .addSuccess(RestartResponse)
      .addError(DeviceNotFoundError, { status: 404 })
      .addError(DeviceNotRunningError, { status: 409 }),
  )
  .middleware(CurrentUserAuthentication);
