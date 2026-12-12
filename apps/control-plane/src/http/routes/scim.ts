// ---------------------------------------------------------------------------
// The SCIM 2.0 endpoint, `/scim/v2`, that Microsoft Entra ID provisions
// people through. See `docs/access.md`, "SCIM provisioning".
//
// A raw route, not an `HttpApiEndpoint`: SCIM has its own wire format, error
// shape and content type (`application/scim+json`), which this API's schemas
// do not speak. Every request needs the org's SCIM token as a bearer token
// (`domain/scim/tokens.ts`). A token only ever sees its own org.
//
// Users only. Groups list empty and refuse writes with 501: roles do not come
// from SCIM in v1.
// ---------------------------------------------------------------------------
import {
  HttpApiBuilder,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "@effect/platform";
import { Effect, Layer } from "effect";
import { DbLive } from "../../db/layer";
import { type ScimCaller, authenticateScimToken, scimEndpoint } from "../../domain/scim/tokens";
import {
  ScimError,
  type ScimWriteServices,
  USER_SCHEMA,
  createUser,
  deleteUser,
  getUser,
  listUsers,
  readFilter,
  readPatch,
  readUserResource,
  toUserResource,
  updateUser,
} from "../../domain/scim/users";

const LIST_RESPONSE = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
const ERROR = "urn:ietf:params:scim:api:messages:2.0:Error";
const MAX_RESULTS = 200;
const CONTENT_TYPE = "application/scim+json";

const scimJson = (body: unknown, status = 200, location?: string) =>
  HttpServerResponse.text(JSON.stringify(body), {
    status,
    contentType: CONTENT_TYPE,
    ...(location === undefined ? {} : { headers: { location } }),
  });

const scimError = (error: ScimError) =>
  scimJson(
    {
      schemas: [ERROR],
      status: String(error.status),
      ...(error.scimType !== null ? { scimType: error.scimType } : {}),
      detail: error.detail,
    },
    error.status,
  );

const listResponse = (resources: unknown[], total = resources.length, startIndex = 1) =>
  scimJson({
    schemas: [LIST_RESPONSE],
    totalResults: total,
    startIndex,
    itemsPerPage: resources.length,
    Resources: resources,
  });

const unauthorized = HttpServerResponse.text(
  JSON.stringify({
    schemas: [ERROR],
    status: "401",
    detail: "A valid SCIM token is required. Create one in Cloudable under Integrations.",
  }),
  { status: 401, contentType: CONTENT_TYPE, headers: { "www-authenticate": "Bearer" } },
);

const serviceProviderConfig = {
  schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
  documentationUri: "https://github.com/debuglebowski/cloudable/blob/main/docs/access.md",
  patch: { supported: true },
  bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
  filter: { supported: true, maxResults: MAX_RESULTS },
  changePassword: { supported: false },
  sort: { supported: false },
  etag: { supported: false },
  authenticationSchemes: [
    {
      type: "oauthbearertoken",
      name: "Bearer token",
      description: "The org's SCIM token, created in Cloudable.",
      primary: true,
    },
  ],
  meta: { resourceType: "ServiceProviderConfig" },
};

const userResourceType = {
  schemas: ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"],
  id: "User",
  name: "User",
  endpoint: "/Users",
  schema: USER_SCHEMA,
  meta: { resourceType: "ResourceType" },
};

const attribute = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  type: "string",
  multiValued: false,
  required: false,
  caseExact: false,
  mutability: "readWrite",
  returned: "default",
  uniqueness: "none",
  ...extra,
});

/** The User attributes Cloudable reads. Anything else Entra sends is ignored. */
const userSchema = {
  schemas: ["urn:ietf:params:scim:schemas:core:2.0:Schema"],
  id: USER_SCHEMA,
  name: "User",
  description: "A person. Email, name and active are synced; role is set in Cloudable.",
  attributes: [
    attribute("userName", { required: true, uniqueness: "server" }),
    attribute("externalId", { caseExact: true }),
    attribute("displayName"),
    attribute("name", {
      type: "complex",
      subAttributes: [attribute("formatted"), attribute("givenName"), attribute("familyName")],
    }),
    attribute("emails", {
      type: "complex",
      multiValued: true,
      subAttributes: [
        attribute("value"),
        attribute("type"),
        attribute("primary", { type: "boolean" }),
      ],
    }),
    attribute("active", { type: "boolean" }),
  ],
  meta: { resourceType: "Schema", location: `/Schemas/${USER_SCHEMA}` },
};

const groupsNotSupported = scimError(
  new ScimError({
    status: 501,
    scimType: null,
    detail: "Groups are not supported. Provision users only.",
  }),
);

/** The SCIM token on the request, checked. Undefined answers 401. */
const authenticate = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const header = request.headers.authorization ?? "";
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!match?.[1]) return undefined;
  return yield* authenticateScimToken(match[1]);
});

const readJson = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* request.text;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return yield* Effect.fail(
      new ScimError({ status: 400, scimType: "invalidSyntax", detail: "The body is not JSON." }),
    );
  }
});

/** Runs a parser that throws `ScimError` for a bad request. */
const parse = <A>(run: () => A) =>
  Effect.try({
    try: run,
    catch: (error) =>
      error instanceof ScimError
        ? error
        : new ScimError({ status: 400, scimType: "invalidSyntax", detail: String(error) }),
  });

const positiveInt = (raw: string | undefined, fallback: number, min: number) => {
  const value = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
  return Number.isFinite(value) ? Math.max(min, value) : fallback;
};

type Handler = (
  caller: ScimCaller,
) => Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  unknown,
  ScimWriteServices | HttpServerRequest.HttpServerRequest | HttpRouter.RouteContext
>;

export const ScimRouteBase = HttpApiBuilder.Router.use((router) =>
  Effect.gen(function* () {
    // The router's own context is fixed (see `agent-wake.ts`): resolve what SCIM needs now.
    const context = yield* Effect.context<ScimWriteServices>();

    const route = (handler: Handler) =>
      Effect.gen(function* () {
        const caller = yield* authenticate;
        if (caller === undefined) return unauthorized;
        return yield* handler(caller);
      }).pipe(
        Effect.catchAll((error) =>
          error instanceof ScimError
            ? scimError(error)
            : Effect.logError("scim request failed", error).pipe(
                Effect.zipRight(
                  scimError(
                    new ScimError({ status: 500, scimType: null, detail: "Internal error." }),
                  ),
                ),
              ),
        ),
        Effect.provide(context),
      );

    const discovery = (body: unknown) => route(() => scimJson(body));

    yield* router.get("/scim/v2/ServiceProviderConfig", discovery(serviceProviderConfig));
    yield* router.get(
      "/scim/v2/ResourceTypes",
      route(() => listResponse([userResourceType])),
    );
    yield* router.get("/scim/v2/ResourceTypes/User", discovery(userResourceType));
    yield* router.get(
      "/scim/v2/Schemas",
      route(() => listResponse([userSchema])),
    );
    yield* router.get(`/scim/v2/Schemas/${USER_SCHEMA}`, discovery(userSchema));

    yield* router.get(
      "/scim/v2/Users",
      route((caller) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const url = new URL(request.url, "http://scim.local");
          const filter = yield* parse(() =>
            readFilter(url.searchParams.get("filter") ?? undefined),
          );
          const startIndex = positiveInt(url.searchParams.get("startIndex") ?? undefined, 1, 1);
          const count = Math.min(
            MAX_RESULTS,
            positiveInt(url.searchParams.get("count") ?? undefined, 100, 0),
          );
          const { total, rows } = yield* listUsers(caller.orgId, filter, startIndex, count);
          const resources = rows.map((row) => toUserResource(row, scimEndpoint()));
          return yield* listResponse(resources, total, startIndex);
        }),
      ),
    );
    yield* router.post(
      "/scim/v2/Users",
      route((caller) =>
        Effect.gen(function* () {
          const body = yield* readJson;
          const fields = yield* parse(() => readUserResource(body));
          const row = yield* createUser(caller, fields);
          const resource = toUserResource(row, scimEndpoint());
          return yield* scimJson(resource, 201, resource.meta.location);
        }),
      ),
    );
    yield* router.get(
      "/scim/v2/Users/:id",
      route((caller) =>
        Effect.gen(function* () {
          const { id = "" } = yield* HttpRouter.params;
          const row = yield* getUser(caller.orgId, id);
          return yield* scimJson(toUserResource(row, scimEndpoint()));
        }),
      ),
    );
    yield* router.patch(
      "/scim/v2/Users/:id",
      route((caller) =>
        Effect.gen(function* () {
          const { id = "" } = yield* HttpRouter.params;
          const body = yield* readJson;
          const fields = yield* parse(() => readPatch(body));
          const row = yield* updateUser(caller, id, fields);
          return yield* scimJson(toUserResource(row, scimEndpoint()));
        }),
      ),
    );
    yield* router.put(
      "/scim/v2/Users/:id",
      route((caller) =>
        Effect.gen(function* () {
          const { id = "" } = yield* HttpRouter.params;
          const body = yield* readJson;
          const fields = yield* parse(() => readUserResource(body));
          const row = yield* updateUser(caller, id, fields);
          return yield* scimJson(toUserResource(row, scimEndpoint()));
        }),
      ),
    );
    yield* router.del(
      "/scim/v2/Users/:id",
      route((caller) =>
        Effect.gen(function* () {
          const { id = "" } = yield* HttpRouter.params;
          yield* deleteUser(caller, id);
          return HttpServerResponse.empty({ status: 204 });
        }),
      ),
    );

    // Groups: an empty list, so a lookup finds nothing, and 501 for any write.
    yield* router.get(
      "/scim/v2/Groups",
      route(() => listResponse([])),
    );
    for (const path of ["/scim/v2/Groups", "/scim/v2/Groups/:id"] as const) {
      yield* router.post(
        path,
        route(() => groupsNotSupported),
      );
      yield* router.patch(
        path,
        route(() => groupsNotSupported),
      );
      yield* router.put(
        path,
        route(() => groupsNotSupported),
      );
      yield* router.del(
        path,
        route(() => groupsNotSupported),
      );
    }
    yield* router.get(
      "/scim/v2/Groups/:id",
      route(() => groupsNotSupported),
    );

    // Anything else under /scim/v2 is SCIM's 404, never the console's page.
    yield* router.all(
      "/scim/v2/*",
      route(() =>
        Effect.fail(new ScimError({ status: 404, scimType: null, detail: "No such endpoint." })),
      ),
    );
  }),
);

/** The SCIM route, with its own `Db` (the same shared pool `ApiLive` gets). */
export const ScimRouteLive = ScimRouteBase.pipe(Layer.provide(DbLive));
