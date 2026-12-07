import { devices } from "@cloudable/schema";
import { Effect } from "effect";
import { Db } from "../db/layer";
import { DeviceService } from "../domain/device/DeviceService";
import type { DeviceStatus } from "../services/ProvisioningService";
import type { RefreshInput } from "./loop";

/** Mirrors `archive/sub-state.ts`'s own list — kept separate (not imported) since that
 * module's states carry archive-lifecycle meaning this file doesn't need. */
const ARCHIVED_DB_STATES = new Set(["archived_restorable", "archived_expired"]);

/** Maps this build's 6 DB device states onto `ProvisioningService`'s narrower
 * `DeviceStatus.state`, for the one thing the pass uses it for: telling a device that
 * exists from one that is archived or missing. `"stopped"` and `"running"` both exist, so
 * a stopped device is observed like any other, never created or started: `reconcile`
 * only reads its power state, and a deallocated VM reads `stopped` again. */
export function toLastKnownStatus(row: {
  id: string;
  state: string;
  externalResourceId: string | null;
}): DeviceStatus {
  const state: DeviceStatus["state"] = ARCHIVED_DB_STATES.has(row.state)
    ? "archived"
    : row.state === "error"
      ? "error"
      : row.state === "provisioning"
        ? "provisioning"
        : "running";
  return { deviceId: row.id, state, externalId: row.externalResourceId };
}

/**
 * Real `StatusRefreshLoopConfig["listDevices"]` — `./loop.ts`'s own doc
 * comment left this deliberately unimplemented ("wire a real implementation
 * once that repository exists"); it does now (`DeviceService`).
 *
 * `E = never`: a transient failure reading the fleet must not end the whole
 * daemon loop (`runStatusRefreshLoop` only stops on a `listDevices` failure,
 * per its own doc comment) — logged and skipped for this pass instead, same
 * posture as a single device's own reconcile failure (`refreshAllOnce`'s
 * `onError`).
 */
export const listRefreshableDevices: Effect.Effect<
  ReadonlyArray<RefreshInput>,
  never,
  Db | DeviceService
> = Effect.gen(function* () {
  const db = yield* Db;
  const deviceService = yield* DeviceService;

  const rows = yield* Effect.tryPromise({
    try: () => db.select().from(devices),
    catch: (cause) => cause,
  }).pipe(
    Effect.catchAll((cause) =>
      Effect.logError(`status-refresh: failed to list devices: ${String(cause)}`).pipe(
        Effect.as([] as (typeof devices.$inferSelect)[]),
      ),
    ),
  );

  const inputs = yield* Effect.forEach(
    rows,
    (row) =>
      deviceService.getById(row.id, row.orgId).pipe(
        Effect.map(
          (detail): RefreshInput => ({
            desired: {
              deviceId: detail.id,
              orgId: detail.orgId,
              provider: detail.provider,
              region: detail.region,
              sizeSku: detail.sizeSku,
              lifecycle: ARCHIVED_DB_STATES.has(detail.state) ? "archived" : "live",
            },
            lastKnown: toLastKnownStatus(detail),
          }),
        ),
        Effect.catchAll((cause) =>
          Effect.logError(
            `status-refresh: skipping device ${row.id} this pass: ${String(cause)}`,
          ).pipe(Effect.as(null)),
        ),
      ),
    // Sequential, not "unbounded": this loop's own concurrency budget is
    // spent on devices in parallel already (`refreshAllOnce`) — no need
    // to also fan out N simultaneous `getById` reads on top of that for a
    // background pass with no latency deadline.
    { concurrency: 4 },
  );

  return inputs.filter((input): input is RefreshInput => input !== null);
});
