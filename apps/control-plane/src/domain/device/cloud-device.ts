import { cloudDevices, devices } from "@cloudable/schema";
import { eq, getTableColumns } from "drizzle-orm";

/**
 * A cloud device read as one flat row: the shared `devices` columns plus its
 * `cloud_devices` facts. For code that only ever acts on a cloud VM: provisioning,
 * power, resize, restart, snapshots, restore, reimage, status refresh.
 *
 * Use with an inner join, so a device without cloud facts (a laptop) is simply not found:
 *
 *   db.select(cloudDeviceColumns).from(devices).innerJoin(cloudDevices, cloudDeviceJoin)
 */
export const cloudDeviceColumns = {
  ...getTableColumns(devices),
  provider: cloudDevices.provider,
  region: cloudDevices.region,
  sizeSku: cloudDevices.sizeSku,
  image: cloudDevices.image,
  externalResourceId: cloudDevices.externalResourceId,
  lastError: cloudDevices.lastError,
  volumeUsage: cloudDevices.volumeUsage,
};

export const cloudDeviceJoin = eq(cloudDevices.deviceId, devices.id);

export type CloudDeviceRow = typeof devices.$inferSelect &
  Omit<typeof cloudDevices.$inferSelect, "deviceId">;

/** The cloud facts a device view carries. */
const cloudSummaryColumns = {
  provider: cloudDevices.provider,
  region: cloudDevices.region,
  sizeSku: cloudDevices.sizeSku,
  image: cloudDevices.image,
  lastError: cloudDevices.lastError,
};

export interface CloudSummary {
  provider: "azure" | "docker" | "fake";
  region: string | null;
  sizeSku: string;
  image: string;
  lastError: string | null;
}

/**
 * Any device, as the API shows it: the shared columns, plus `cloud` holding its cloud
 * facts, or null when it is not a cloud VM. Use with a left join:
 *
 *   db.select(deviceViewColumns).from(devices).leftJoin(cloudDevices, cloudDeviceJoin)
 *
 * Drizzle turns the nested `cloud` object into null when the joined row is missing.
 */
export const deviceViewColumns = {
  ...getTableColumns(devices),
  cloud: cloudSummaryColumns,
};

export type DeviceView = typeof devices.$inferSelect & { cloud: CloudSummary | null };
