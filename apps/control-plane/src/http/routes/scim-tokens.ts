import { HttpApiEndpoint, HttpApiGroup } from "@effect/platform";
import { Schema } from "effect";
import { CurrentUserAuthentication } from "../middleware/auth";

// Admin endpoints for the tokens Entra presents to `/scim/v2`. The SCIM protocol itself is not
// here: it is a raw router (`./scim.ts`), since its wire format is SCIM's, not this API's.

const ScimToken = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.String,
  createdByPersonId: Schema.String,
  lastUsedAt: Schema.NullOr(Schema.String),
  revokedAt: Schema.NullOr(Schema.String),
});

const ListScimTokensResponse = Schema.Struct({
  endpoint: Schema.String,
  items: Schema.Array(ScimToken),
});

const CreateScimTokenResponse = Schema.Struct({
  ...ScimToken.fields,
  token: Schema.String,
  endpoint: Schema.String,
});

const ScimTokenNotFound = Schema.Struct({
  code: Schema.Literal("scim_token_not_found"),
  message: Schema.String,
});

export const ScimTokensGroup = HttpApiGroup.make("scimTokens")
  .add(HttpApiEndpoint.get("list", "/api/v1/scim/tokens").addSuccess(ListScimTokensResponse))
  .add(
    HttpApiEndpoint.post("create", "/api/v1/scim/tokens").addSuccess(CreateScimTokenResponse, {
      status: 201,
    }),
  )
  .add(
    HttpApiEndpoint.post("revoke", "/api/v1/scim/tokens/:id/revoke")
      .setPath(Schema.Struct({ id: Schema.String }))
      .addSuccess(ScimToken)
      .addError(ScimTokenNotFound, { status: 404 }),
  )
  .middleware(CurrentUserAuthentication);
