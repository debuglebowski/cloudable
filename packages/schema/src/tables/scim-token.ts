import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { orgs } from "./org";
import { people } from "./person";

/**
 * A bearer token the identity provider (Microsoft Entra ID) uses to call this org's SCIM
 * endpoint (`/scim/v2`). An admin creates it and pastes it into Entra as the Secret Token.
 *
 * Only a hash is stored. The plain token is shown once, when it is created. It is not a cloud
 * credential: it lets Entra tell Cloudable who joined, changed or left, nothing more.
 *
 * A token works while `revoked_at` is null. Creating and revoking one are recorded as events.
 * See `docs/access.md`, "SCIM provisioning".
 */
export const scimTokens = pgTable(
  "scim_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id),
    // SHA-256 of the plain token, hex. The token is random and long, so a plain hash is enough.
    tokenHash: text("token_hash").notNull().unique(),
    createdByPersonId: uuid("created_by_person_id")
      .notNull()
      .references(() => people.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // Last SCIM request that presented it. What the console shows as the last sync.
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedByPersonId: uuid("revoked_by_person_id").references(() => people.id),
  },
  (table) => [index("scim_tokens_org_idx").on(table.orgId)],
);
