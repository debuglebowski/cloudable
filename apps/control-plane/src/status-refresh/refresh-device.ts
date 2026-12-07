import { Data, Effect } from "effect";
import {
  type DeviceStatus,
  type ProvisioningError,
  ProvisioningServiceTag,
} from "../services/ProvisioningService";
import type { DesiredDeviceState, RefreshDeviceResult } from "./types";

export class StatusRefreshError extends Data.TaggedError("StatusRefreshError")<{
  reason: "archived_requires_restore";
  deviceId: string;
}> {
  /** Same reasoning as `ProvisioningError`'s: without this, every renderer prints the
   * tag alone and the fields that identify the failure are lost. */
  override get message(): string {
    return `${this.reason} (device ${this.deviceId})`;
  }
}

/**
 * Re-observes one device's real state through the provider, and archives one
 * whose desired lifecycle says it should be gone.
 *
 * This is a safety net, not a control loop. It exists because a device whose
 * agent never checks in — cloud-init failed, network is dead — would otherwise
 * sit at whatever state creation left it in forever, with nothing ever looking
 * again. Everything else about a device's state comes from the agent.
 *
 * - **It changes no software.** Packages are permission plus explicit
 *   per-package actions now; this pass neither installs, removes, nor compares
 *   anything about them.
 * - **It never revives an archived device.** Desired state going from
 *   `"archived"` back to `"live"` is a restore, which is approval-gated and
 *   escalates through data/config/full modes (`docs/lifecycle.md`) — not
 *   something an unattended pass should do by calling `create()` again. This
 *   surfaces as `StatusRefreshError`.
 */
export const refreshDeviceStatus = (
  desired: DesiredDeviceState,
  lastKnown: DeviceStatus | null,
): Effect.Effect<
  RefreshDeviceResult,
  ProvisioningError | StatusRefreshError,
  ProvisioningServiceTag
> =>
  Effect.gen(function* () {
    const provisioning = yield* ProvisioningServiceTag;

    if (desired.lifecycle === "archived") {
      if (lastKnown === null || lastKnown.state === "archived" || lastKnown.state === "missing") {
        // Nothing live exists to archive — already at the desired rest state.
        return {
          deviceId: desired.deviceId,
          action: {
            kind: "already_archived",
            status: lastKnown ?? {
              deviceId: desired.deviceId,
              state: "archived",
              externalId: null,
            },
          },
        } satisfies RefreshDeviceResult;
      }

      const status = yield* provisioning.archive(
        desired.deviceId,
        desired.provider,
        lastKnown.externalId,
      );
      return {
        deviceId: desired.deviceId,
        action: { kind: "archived", status },
      } satisfies RefreshDeviceResult;
    }

    // desired.lifecycle === "live"
    if (lastKnown === null || lastKnown.state === "missing") {
      const status = yield* provisioning.create({
        deviceId: desired.deviceId,
        orgId: desired.orgId,
        provider: desired.provider,
        region: desired.region,
        sizeSku: desired.sizeSku,
        // This pass declares no software. Packages are permission plus
        // explicit per-package actions, and neither reaches the provider here.
        packages: [],
      });
      return {
        deviceId: desired.deviceId,
        action: { kind: "created", status },
      } satisfies RefreshDeviceResult;
    }

    if (lastKnown.state === "archived") {
      return yield* Effect.fail(
        new StatusRefreshError({
          reason: "archived_requires_restore",
          deviceId: desired.deviceId,
        }),
      );
    }

    const status = yield* provisioning.reconcile(
      desired.deviceId,
      desired.provider,
      lastKnown.externalId,
    );
    return {
      deviceId: desired.deviceId,
      action: { kind: "observed", status },
    } satisfies RefreshDeviceResult;
  });
