import { cloudDevices, deviceCredentials, devices, physicalDevices } from "@cloudable/schema";
import { eq, getTableColumns, sql } from "drizzle-orm";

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

export const physicalDeviceJoin = eq(physicalDevices.deviceId, devices.id);

/**
 * The physical facts a device view carries. `deviceId` comes first on purpose: Drizzle
 * decides whether a left-joined nested object is null from its first column alone, and the
 * other columns stay null until the agent reports. `toDeviceView` drops it again.
 */
const physicalSummaryColumns = {
  deviceId: physicalDevices.deviceId,
  serialNumber: physicalDevices.serialNumber,
  model: physicalDevices.model,
  osVersion: physicalDevices.osVersion,
  enrolledByPersonId: physicalDevices.enrolledByPersonId,
  lostAt: physicalDevices.lostAt,
};

export interface PhysicalSummary {
  serialNumber: string | null;
  model: string | null;
  osVersion: string | null;
  enrolledByPersonId: string | null;
  lostAt: Date | null;
  /** When its agent first enrolled: its first device credential. Null until then. */
  enrolledAt: Date | null;
}

/**
 * When the device's first credential was issued, i.e. when its agent enrolled. Null for a
 * device that never enrolled through an enroll token. Kept outside the nested `physical`
 * object so Drizzle can still null that object when the left join finds no row.
 */
const firstCredentialAt =
  sql<Date | null>`(select min(${deviceCredentials.createdAt}) from ${deviceCredentials} where ${deviceCredentials.deviceId} = ${devices.id})`.mapWith(
    (value: string | Date) => (value instanceof Date ? value : new Date(value)),
  );

/**
 * Any device, as the API shows it: the shared columns, plus `cloud` holding its cloud
 * facts and `physical` its laptop facts, each null when the device is not of that kind.
 * Use with two left joins:
 *
 *   db.select(deviceViewColumns).from(devices)
 *     .leftJoin(cloudDevices, cloudDeviceJoin)
 *     .leftJoin(physicalDevices, physicalDeviceJoin)
 *
 * Drizzle turns a nested object into null when its joined row is missing. Run the rows
 * through `toDeviceView` to fold `firstCredentialAt` into `physical`.
 */
export const deviceViewColumns = {
  ...getTableColumns(devices),
  cloud: cloudSummaryColumns,
  physical: physicalSummaryColumns,
  firstCredentialAt,
};

export type DeviceViewRow = typeof devices.$inferSelect & {
  cloud: CloudSummary | null;
  physical: (Omit<PhysicalSummary, "enrolledAt"> & { deviceId: string }) | null;
  firstCredentialAt: Date | null;
};

export type DeviceView = typeof devices.$inferSelect & {
  cloud: CloudSummary | null;
  physical: PhysicalSummary | null;
};

export const toDeviceView = ({
  firstCredentialAt: enrolledAt,
  physical,
  ...row
}: DeviceViewRow): DeviceView => ({
  ...row,
  physical: physical === null ? null : physicalSummaryOf(physical, enrolledAt),
});

const physicalSummaryOf = (
  { deviceId: _deviceId, ...facts }: NonNullable<DeviceViewRow["physical"]>,
  enrolledAt: Date | null,
): PhysicalSummary => ({ ...facts, enrolledAt });
