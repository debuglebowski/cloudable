import { jsonb, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { devices } from "./device";

/**
 * What only a cloud device has: a VM that Cloudable provisioned and runs. One row per
 * device whose `kind` is `cloud`, keyed by the device's id. Everything every device has
 * (owner, profile, state, check-ins, software) stays on `devices`.
 *
 * Cascade on delete because the row is part of its device, not a thing of its own.
 * Devices are never deleted in a running system (invariant 6); only tests delete them.
 */
export const cloudDevices = pgTable("cloud_devices", {
  deviceId: uuid("device_id")
    .primaryKey()
    .references(() => devices.id, { onDelete: "cascade" }),
  // Which ProvisioningService backend created the VM. Fixed at creation: a live device
  // never moves between backends.
  provider: text("provider", { enum: ["azure", "docker", "fake"] }).notNull(),
  // Only azure has regions, see `PROVIDER_CAPABILITIES` in
  // packages/contracts/src/domains/providers.ts. Null for docker and fake.
  region: text("region"),
  // The VM size. Cloudable picks it; a laptop's hardware is not a choice.
  sizeSku: text("size_sku").notNull(),
  // The OS image the VM was created from. A reimage changes it.
  image: text("image").notNull(),
  // The cloud provider's resource id for the VM, once provisioned.
  externalResourceId: text("external_resource_id"),
  // The message of the last failed cloud operation: create, start, stop, resize or restore.
  // The detail behind an `error` state, shown in the console so nobody has to dig through
  // events for it. Cleared when the next attempt succeeds or the agent attests.
  lastError: text("last_error"),
  /**
   * The device's own measurement of its filesystems, from its last report:
   * `{ persistent: {usedBytes,totalBytes}, root: {usedBytes,totalBytes}, at: ISO }`.
   *
   * Cloud only: `persistent` is the VM's data disk mounted at /home, and its one use is
   * sizing a snapshot of that disk. No provider reports it. A snapshot resource carries the
   * PROVISIONED size of its source disk and nothing else, which is why every snapshot once
   * recorded an identical 64 GiB. Only the device can see its own filesystems.
   *
   * One jsonb rather than a column per number: it is one observation, written and read as
   * a unit. `at` is kept so a stale measurement is recognisable.
   */
  volumeUsage: jsonb("volume_usage"),
});
