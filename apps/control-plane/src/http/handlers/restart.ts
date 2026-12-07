import { HttpApiBuilder } from "@effect/platform";
import { Effect } from "effect";
import { authorizeDevice } from "../../domain/authz";
import { restartDevice } from "../../domain/device/restart";
import { TunnelRelay } from "../../tunnel/relay";
import { Api } from "../api";
import { CurrentUserTag } from "../middleware/auth";

export const RestartLive = HttpApiBuilder.group(Api, "restart", (handlers) =>
  handlers.handle("restartDevice", ({ path }) =>
    Effect.gen(function* () {
      const currentUser = yield* CurrentUserTag;
      // The owner or an admin. Either way the restart is recorded with who asked.
      yield* authorizeDevice(currentUser, path.deviceId, "restart");
      const result = yield* restartDevice(path.deviceId, currentUser.orgId, currentUser.personId);
      // Restarting kills the container/VM process, so any live web terminal against it
      // is already dead — tell the browser rather than let it hang, same requirement
      // `ArchiveLive`'s `archiveDevice` handler honors.
      const tunnelRelay = yield* TunnelRelay;
      yield* tunnelRelay.terminateSessionsForDevice({
        orgId: currentUser.orgId,
        deviceId: path.deviceId,
        reason: "device_restarted",
      });
      return result;
    }).pipe(
      // `DeviceNotFoundError`/`DeviceNotRunningError` are declared via `.addError` in
      // ../routes/restart.ts and flow through untouched. Everything else here is our
      // own infra breaking, not a meaningful outcome for an API caller.
      Effect.catchTags({
        ProvisioningError: (e) => Effect.die(e),
        DeviceRestartDbError: (e) => Effect.die(e),
        TunnelError: (e) => Effect.die(e),
      }),
    ),
  ),
);
