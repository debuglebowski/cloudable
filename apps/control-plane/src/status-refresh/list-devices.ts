import { cloudDevices, devices } from "@cloudable/schema";
import { Effect } from "effect";
import { Db } from "../db/layer";
import {
  type CloudDeviceRow,
  cloudDeviceColumns,
  cloudDeviceJoin,
} from "../domain/device/cloud-device";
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
 * Real `StatusRefreshLoopConfig["listDevices"]`: every cloud device, read in one query.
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
  Db
> = Effect.gen(function* () {
  const db = yield* Db;

  // Cloud devices only: this pass asks the cloud provider about each one.
  const rows = yield* Effect.tryPromise({
    try: () => db.select(cloudDeviceColumns).from(devices).innerJoin(cloudDevices, cloudDeviceJoin),
    catch: (cause) => cause,
  }).pipe(
    Effect.catchAll((cause) =>
      Effect.logError(`status-refresh: failed to list devices: ${String(cause)}`).pipe(
        Effect.as([] as CloudDeviceRow[]),
      ),
    ),
  );

  return rows.map(
    (row): RefreshInput => ({
      desired: {
        deviceId: row.id,
        orgId: row.orgId,
        provider: row.provider,
        region: row.region,
        sizeSku: row.sizeSku,
        lifecycle: ARCHIVED_DB_STATES.has(row.state) ? "archived" : "live",
      },
      lastKnown: toLastKnownStatus(row),
    }),
  );
});
