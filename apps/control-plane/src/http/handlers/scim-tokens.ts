import { HttpApiBuilder } from "@effect/platform";
import { Effect } from "effect";
import { requireAdminUser } from "../../domain/authz";
import {
  createScimToken,
  listScimTokens,
  revokeScimToken,
  scimEndpoint,
} from "../../domain/scim/tokens";
import { Api } from "../api";
import { CurrentUserTag } from "../middleware/auth";

/** Admin only, all three: a token lets whoever holds it add and remove people. */
export const ScimTokensLive = HttpApiBuilder.group(Api, "scimTokens", (handlers) =>
  handlers
    .handle("list", () =>
      Effect.gen(function* () {
        const user = yield* CurrentUserTag;
        yield* requireAdminUser(user, "Only an admin can see SCIM tokens.");
        const items = yield* listScimTokens(user.orgId);
        return { endpoint: scimEndpoint(), items };
      }).pipe(Effect.catchTag("ScimTokenDbError", (e) => Effect.die(e))),
    )
    .handle("create", () =>
      Effect.gen(function* () {
        const user = yield* CurrentUserTag;
        yield* requireAdminUser(user, "Only an admin can create a SCIM token.");
        const created = yield* createScimToken({ orgId: user.orgId, personId: user.personId });
        return { ...created, endpoint: scimEndpoint() };
      }).pipe(Effect.catchTag("ScimTokenDbError", (e) => Effect.die(e))),
    )
    .handle("revoke", ({ path }) =>
      Effect.gen(function* () {
        const user = yield* CurrentUserTag;
        yield* requireAdminUser(user, "Only an admin can revoke a SCIM token.");
        return yield* revokeScimToken({
          orgId: user.orgId,
          tokenId: path.id,
          personId: user.personId,
        });
      }).pipe(
        Effect.catchTag("ScimTokenDbError", (e) => Effect.die(e)),
        Effect.catchTag("ScimTokenNotFoundError", (e) =>
          Effect.fail({
            code: "scim_token_not_found" as const,
            message: `SCIM token ${e.tokenId} not found.`,
          }),
        ),
      ),
    ),
);
