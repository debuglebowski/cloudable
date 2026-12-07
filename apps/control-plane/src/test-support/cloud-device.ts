import { cloudDevices, devices } from "@cloudable/schema";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { CloudDeviceRow } from "../domain/device/cloud-device";

/** One test cloud device: the `devices` columns and its `cloud_devices` facts, flat. */
export type CloudDeviceSeed = Omit<typeof devices.$inferInsert, "kind"> &
  Omit<typeof cloudDevices.$inferInsert, "deviceId">;

/**
 * Inserts cloud devices the way the control plane creates them: a `devices` row with
 * `kind = 'cloud'` and its `cloud_devices` row. Returns them as flat rows, in order.
 * Only `insert` is used, so any Drizzle handle or transaction works.
 */
export async function insertCloudDevices(
  db: Pick<PostgresJsDatabase<Record<string, unknown>>, "insert">,
  values: CloudDeviceSeed | readonly CloudDeviceSeed[],
): Promise<CloudDeviceRow[]> {
  const seeds: readonly CloudDeviceSeed[] = Array.isArray(values)
    ? values
    : [values as CloudDeviceSeed];
  const rows: CloudDeviceRow[] = [];
  for (const seed of seeds) {
    const {
      provider,
      region,
      sizeSku,
      image,
      externalResourceId,
      lastError,
      volumeUsage,
      ...shared
    } = seed;
    const [device] = await db
      .insert(devices)
      .values({ ...shared, kind: "cloud" })
      .returning();
    if (!device) throw new Error("test device insert returned no row");
    const [cloud] = await db
      .insert(cloudDevices)
      .values({
        deviceId: device.id,
        provider,
        region,
        sizeSku,
        image,
        externalResourceId,
        lastError,
        volumeUsage,
      })
      .returning();
    if (!cloud) throw new Error("test cloud device insert returned no row");
    const { deviceId: _deviceId, ...cloudFacts } = cloud;
    rows.push({ ...device, ...cloudFacts });
  }
  return rows;
}
