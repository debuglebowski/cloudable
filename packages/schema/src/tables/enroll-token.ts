import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { devices } from "./device";
import { orgs } from "./org";
import { people } from "./person";

/**
 * A one-time key that lets one device prove who it is, once. The owner or an admin creates
 * it for a specific device. The device presents it on its first attest and gets back its own
 * device credential (`device_credentials`). After that the key is spent.
 *
 * Only a hash is stored. The plain key is shown once, when it is created.
 *
 * A key works while `used_at`, `revoked_at` are null and `expires_at` is in the future.
 * Each of those changes is recorded as an event. See `docs/agents.md`, "Enroll tokens".
 */
export const enrollTokens = pgTable(
  "enroll_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id),
    deviceId: uuid("device_id")
      .notNull()
      .references(() => devices.id),
    // SHA-256 of the plain key, hex. The key is random and long, so a plain hash is enough.
    tokenHash: text("token_hash").notNull().unique(),
    createdByPersonId: uuid("created_by_person_id")
      .notNull()
      .references(() => people.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    // When a device presented it and got a credential. Set once; a key works only once.
    usedAt: timestamp("used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedByPersonId: uuid("revoked_by_person_id").references(() => people.id),
  },
  (table) => [index("enroll_tokens_device_idx").on(table.deviceId)],
);

/**
 * The secret a device uses to attest after it enrolled. Issued by the control plane when an
 * enroll token is used. The agent keeps it in a root-only file on the device.
 *
 * Only a hash is stored. A credential works while `revoked_at` is null. A device has at most
 * one working credential: enrolling again revokes the old one (`revoked_reason: replaced`).
 */
export const deviceCredentials = pgTable(
  "device_credentials",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id),
    deviceId: uuid("device_id")
      .notNull()
      .references(() => devices.id),
    // The enroll token that produced it.
    enrollTokenId: uuid("enroll_token_id").references(() => enrollTokens.id),
    // SHA-256 of the plain credential, hex.
    credentialHash: text("credential_hash").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // Last successful attest with it.
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    // Null when nobody revoked it by hand: a newer credential replaced it.
    revokedByPersonId: uuid("revoked_by_person_id").references(() => people.id),
    revokedReason: text("revoked_reason", { enum: ["revoked", "replaced"] }),
  },
  (table) => [index("device_credentials_device_idx").on(table.deviceId)],
);
