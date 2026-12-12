// ---------------------------------------------------------------------------
// SCIM tokens: the bearer token Microsoft Entra ID presents to `/scim/v2`.
//
// An admin creates one and pastes it into Entra as the Secret Token. The plain
// token is returned once, at creation. Only its SHA-256 hash is stored, the
// same as enroll tokens: it is long and random, so a slow hash adds nothing.
//
// It is not a cloud credential (invariant 1). It lets the identity provider
// tell Cloudable who joined, changed or left, and nothing more.
// ---------------------------------------------------------------------------
import * as crypto from "node:crypto";
import { events, scimTokens } from "@cloudable/schema";
import { and, desc, eq, isNull } from "drizzle-orm";
import { Data, Effect } from "effect";
import { ulid } from "ulid";
import { config } from "../../config";
import { Db } from "../../db/layer";
import { toEventRows } from "../../services/EventBus";
import { hasShape, hashSecret } from "../../services/attestation/enroll-secrets";
import { buildEvent } from "../build-event";

export const SCIM_TOKEN_PREFIX = "cst_";
export const scimEndpoint = () => `${config.controlPlaneBaseUrl.replace(/\/+$/, "")}/scim/v2`;

export class ScimTokenDbError extends Data.TaggedError("ScimTokenDbError")<{
  reason: string;
  cause?: unknown;
}> {}

export class ScimTokenNotFoundError extends Data.TaggedError("ScimTokenNotFoundError")<{
  tokenId: string;
}> {}

export interface ScimTokenView {
  id: string;
  createdAt: string;
  createdByPersonId: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

/** The org and token a SCIM request authenticated as. */
export interface ScimCaller {
  orgId: string;
  tokenId: string;
}

type ScimTokenRow = typeof scimTokens.$inferSelect;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const dbTry = <A>(reason: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new ScimTokenDbError({ reason, cause }) });

const toView = (row: ScimTokenRow): ScimTokenView => ({
  id: row.id,
  createdAt: row.createdAt.toISOString(),
  createdByPersonId: row.createdByPersonId,
  lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
  revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
});

/** Newest first, revoked ones included: they are part of the record. */
export const listScimTokens = (
  orgId: string,
): Effect.Effect<ScimTokenView[], ScimTokenDbError, Db> =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* dbTry("listing scim tokens", () =>
      db
        .select()
        .from(scimTokens)
        .where(eq(scimTokens.orgId, orgId))
        .orderBy(desc(scimTokens.createdAt)),
    );
    return rows.map(toView);
  });

/** Creates a token and records `org.scim_token_created`. The plain token is in the result only. */
export const createScimToken = (input: {
  orgId: string;
  personId: string;
}): Effect.Effect<ScimTokenView & { token: string }, ScimTokenDbError, Db> =>
  Effect.gen(function* () {
    const db = yield* Db;
    const token = `${SCIM_TOKEN_PREFIX}${crypto.randomBytes(32).toString("base64url")}`;
    const row = yield* dbTry("creating scim token", () =>
      db.transaction(async (tx) => {
        const [created] = await tx
          .insert(scimTokens)
          .values({
            orgId: input.orgId,
            tokenHash: hashSecret(token),
            createdByPersonId: input.personId,
          })
          .returning();
        if (!created) throw new Error("scim token insert returned no row");
        await tx.insert(events).values(
          toEventRows([
            buildEvent("org.scim_token_created", {
              orgId: input.orgId,
              actorType: "person",
              actorId: input.personId,
              deviceId: null,
              correlationId: ulid(),
              payload: { tokenId: created.id },
            }),
          ]),
        );
        return created;
      }),
    );
    return { ...toView(row), token };
  });

/** Revokes a token and records `org.scim_token_revoked`. Revoking a revoked token is a no-op. */
export const revokeScimToken = (input: {
  orgId: string;
  tokenId: string;
  personId: string;
}): Effect.Effect<ScimTokenView, ScimTokenDbError | ScimTokenNotFoundError, Db> =>
  Effect.gen(function* () {
    if (!UUID.test(input.tokenId)) {
      return yield* Effect.fail(new ScimTokenNotFoundError({ tokenId: input.tokenId }));
    }
    const db = yield* Db;
    const row = yield* dbTry("revoking scim token", () =>
      db.transaction(async (tx) => {
        const [existing] = await tx
          .select()
          .from(scimTokens)
          .where(and(eq(scimTokens.id, input.tokenId), eq(scimTokens.orgId, input.orgId)))
          .for("update")
          .limit(1);
        if (!existing || existing.revokedAt !== null) return existing;
        const [updated] = await tx
          .update(scimTokens)
          .set({ revokedAt: new Date(), revokedByPersonId: input.personId })
          .where(eq(scimTokens.id, existing.id))
          .returning();
        await tx.insert(events).values(
          toEventRows([
            buildEvent("org.scim_token_revoked", {
              orgId: input.orgId,
              actorType: "person",
              actorId: input.personId,
              deviceId: null,
              correlationId: ulid(),
              payload: { tokenId: existing.id },
            }),
          ]),
        );
        return updated;
      }),
    );
    if (!row) return yield* Effect.fail(new ScimTokenNotFoundError({ tokenId: input.tokenId }));
    return toView(row);
  });

/**
 * The org a SCIM bearer token belongs to, or undefined for a missing, malformed, unknown or
 * revoked one. Stamps `last_used_at`, which the console shows as the last sync.
 */
export const authenticateScimToken = (
  token: string,
): Effect.Effect<ScimCaller | undefined, ScimTokenDbError, Db> =>
  Effect.gen(function* () {
    if (!hasShape(token, SCIM_TOKEN_PREFIX)) return undefined;
    const db = yield* Db;
    const [row] = yield* dbTry("authenticating scim token", () =>
      db
        .update(scimTokens)
        .set({ lastUsedAt: new Date() })
        .where(and(eq(scimTokens.tokenHash, hashSecret(token)), isNull(scimTokens.revokedAt)))
        .returning({ id: scimTokens.id, orgId: scimTokens.orgId }),
    );
    return row ? { orgId: row.orgId, tokenId: row.id } : undefined;
  });
