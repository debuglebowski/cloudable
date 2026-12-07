import type { Duration } from "effect";
import { Effect, Schedule } from "effect";
import type {
  DeviceStatus,
  ProvisioningError,
  ProvisioningServiceTag,
} from "../services/ProvisioningService";
import { type StatusRefreshError, refreshDeviceStatus } from "./refresh-device";
import type { DesiredDeviceState, RefreshDeviceResult } from "./types";

/** One device's desired state paired with its last-known observed status. */
export interface RefreshInput {
  desired: DesiredDeviceState;
  lastKnown: DeviceStatus | null;
}

export interface StatusRefreshLoopConfig<E, R> {
  /**
   * Lists every device the loop should reconcile this pass, with its
   * desired state and last-known status. Deliberately abstract: this unit
   * owns reconciliation orchestration, not device/desired-state
   * persistence (the `devices` + settings tables in `packages/schema`) —
   * wire a real implementation once that repository exists.
   */
  listDevices: Effect.Effect<ReadonlyArray<RefreshInput>, E, R>;
  /** Time between the end of one pass and the start of the next. */
  interval: Duration.DurationInput;
  /**
   * Called once per device with its result. Optional — logging/metrics
   * only; turning results into `device.drift_detected` etc. events is
   * unit 6's job — event derivation is pure and happens above the
   * provisioning port.
   */
  onResult?: (result: RefreshDeviceResult) => Effect.Effect<void>;
  /** Called once per device whose reconcile call failed this pass. */
  onError?: (
    deviceId: string,
    error: ProvisioningError | StatusRefreshError,
  ) => Effect.Effect<void>;
}

/**
 * Runs one reconcile pass across every device `listDevices` returns.
 *
 * A single device's failure never aborts the pass or the caller's `Effect`
 * — it's caught and routed to `onError` so one bad device can't starve the
 * rest of the fleet (or, in `runStatusRefreshLoop`, stop the loop itself).
 */
export const refreshAllOnce = <E, R>(
  config: StatusRefreshLoopConfig<E, R>,
): Effect.Effect<void, E, R | ProvisioningServiceTag> =>
  Effect.gen(function* () {
    const devices = yield* config.listDevices;

    yield* Effect.forEach(
      devices,
      ({ desired, lastKnown }) =>
        refreshDeviceStatus(desired, lastKnown).pipe(
          Effect.tap((result) => config.onResult?.(result) ?? Effect.void),
          Effect.catchAll((error) => config.onError?.(desired.deviceId, error) ?? Effect.void),
        ),
      { concurrency: "unbounded", discard: true },
    );
  });

/**
 * Repeats `refreshAllOnce` on a fixed spacing, forever, as an Effect
 * `Schedule`. Per-device failures are already absorbed by `onError` inside
 * `refreshAllOnce`; only a failure in `listDevices` itself (the `E` type
 * parameter) can end the loop, since there is nothing meaningful left to
 * reconcile against.
 *
 * Callers decide how to run this — e.g. `Effect.forkDaemon` it during
 * server startup — since wiring it into `server.ts`/`layers.ts` belongs to
 * whichever unit owns application bootstrap for this loop.
 */
export const runStatusRefreshLoop = <E, R>(
  config: StatusRefreshLoopConfig<E, R>,
): Effect.Effect<void, E, R | ProvisioningServiceTag> =>
  refreshAllOnce(config).pipe(Effect.repeat(Schedule.spaced(config.interval)), Effect.asVoid);
