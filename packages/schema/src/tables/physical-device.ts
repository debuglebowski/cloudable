import { pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { devices } from "./device";
import { people } from "./person";

/**
 * What only a physical device has: a laptop a person holds. One row per device whose
 * `kind` is `physical`, keyed by the device's id. Here for Mac support. Adding a Mac writes the
 * row; the posture report fills `serial_number`, `model` and `os_version`. Owner, state and the rest stay on `devices`.
 *
 * Cascade on delete for the same reason as `cloud_devices`: the row is part of its device.
 */
export const physicalDevices = pgTable("physical_devices", {
  deviceId: uuid("device_id")
    .primaryKey()
    .references(() => devices.id, { onDelete: "cascade" }),
  // The hardware serial, as the agent first reports it. Null from when the device is added
  // until its first posture report: a person adds the Mac before its agent runs. Not unique:
  // a laptop wiped and enrolled again becomes a new device, and the old record stays
  // (invariant 6).
  serialNumber: text("serial_number"),
  // Hardware model and OS version, as the agent last reported them. Null until it does.
  model: text("model"),
  osVersion: text("os_version"),
  // The person who enrolled the laptop. Null when no person did, e.g. automated enrollment.
  enrolledByPersonId: uuid("enrolled_by_person_id").references(() => people.id),
  // When the laptop was reported lost. Null while it is not.
  lostAt: timestamp("lost_at", { withTimezone: true }),
});
