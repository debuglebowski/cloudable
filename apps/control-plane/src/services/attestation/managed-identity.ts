import { DefaultAzureCredential } from "@azure/identity";
import type * as schema from "@cloudable/schema";
import { cloudDevices, devices } from "@cloudable/schema";
import { eq, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import { type JWTPayload, createRemoteJWKSet, decodeJwt, jwtVerify } from "jose";
import { config } from "../../config";
import { Db } from "../../db/layer";
import { AttestationError, type AttestationMethod, type DeviceIdentity } from "./AttestationMethod";

/**
 * Azure claim carrying the managed identity's ARM resource id (`xms_mirid`)
 * on an IMDS-issued access token for a VM's system-assigned identity — e.g.
 * `/subscriptions/.../resourceGroups/.../providers/Microsoft.Compute/
 * virtualMachines/<name>`. This is what `cloud_devices.externalResourceId` is
 * populated with at provisioning time (see `ProvisioningService.azure.ts`),
 * so it's the natural join key back to a device row.
 */
const MANAGED_IDENTITY_RESOURCE_CLAIM = "xms_mirid";

/**
 * Azure AD tenant id claim, present on every Entra ID token including
 * IMDS-issued managed-identity ones. This is the tenant isolation boundary
 * for this credential — the same principle as `sub` for the (removed) OIDC
 * federation flow (docs/cloud-auth.md: "the subject binding is the tenant
 * isolation boundary. A trust rule naming only the issuer accepts a token
 * minted for any customer."). Checked against *this deployment's own*
 * Azure tenant (`resolveOwnTenantId` below) so a signature-valid token
 * minted by some *other* Azure AD tenant is rejected here, at verification
 * time — not just incidentally by some unrelated downstream lookup.
 */
const MANAGED_IDENTITY_TENANT_CLAIM = "tid";

/** GUIDs are case-insensitive; trims incidental whitespace too — see the tenant-pinning comparison's own comment for why. */
const normalizeTenantId = (value: string): string => value.trim().toLowerCase();

/**
 * Only ever holds a SUCCESSFUL resolution. A failure is deliberately not
 * cached — see `resolveOwnTenantId`.
 */
let cachedOwnTenantId: string | undefined;

/**
 * The Azure AD tenant *this control plane's own managed identity* lives in —
 * resolved once, ambiently, from the same credential
 * `ProvisioningService.azure.ts`'s `getClients()` already uses
 * (`DefaultAzureCredential()`), then cached in-process.
 *
 * Replaces a per-org `integrations.config.tenantId` lookup that used to live
 * here: that was part of the federated (BYOC) multi-tenant design
 * `docs/cloud-auth.md` documents as explicitly **removed** ("The
 * customer-federated (BYOC) path — removed... Enabling Azure for an org is
 * therefore a plain policy toggle, not a connection... no tenant ID, no
 * application ID, no subscription ID"). Nothing was ever built to populate
 * that per-org field — no UI field on the Integrations page, no write path
 * anywhere in `domain/integrations/integrations.ts` — so it was always
 * `null`, and tenant pinning failed closed for every single device on
 * every real (self-hosted, single-tenant) deployment: confirmed live,
 * `tenant_mismatch` on every attestation attempt. Since this deployment
 * only ever has one Azure tenant — its own — that's also the only
 * meaningful thing to check a token against, and it needs no admin input at
 * all to know: it's the same ambient fact `DefaultAzureCredential()` already
 * resolves for every other Azure call this control plane makes.
 *
 * Never fails — a transient resolution problem (network blip, IMDS not
 * reachable) degrades to `null`, which `verifyCredential` already treats as
 * "reject" (fail closed), same as an org's never-configured tenant used to.
 *
 * That `null` is NOT cached, which is the whole subtlety here: failing closed
 * for one attempt is correct, failing closed forever is not. See the cache
 * write below.
 */
const resolveOwnTenantId = (): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    if (cachedOwnTenantId !== undefined) return cachedOwnTenantId;

    const resolved = yield* Effect.tryPromise({
      try: async () => {
        const credential = new DefaultAzureCredential();
        const token = await credential.getToken(`${config.managedIdentityAudience}.default`);
        if (!token) return null;
        const tid = decodeJwt(token.token)[MANAGED_IDENTITY_TENANT_CLAIM];
        return typeof tid === "string" && tid.length > 0 ? tid : null;
      },
      catch: () => null,
    }).pipe(Effect.catchAll(() => Effect.succeed(null)));

    // Cache success only. Caching a null here would turn one transient
    // failure into a permanent one: `verifyCredential` treats a null expected
    // tenant as "reject", so a single bad resolution at startup would fail
    // EVERY attestation for the lifetime of the process, recoverable only by
    // a restart.
    //
    // That is not hypothetical. It happened in production: the managed
    // identity is not always ready the instant the container starts serving
    // (the same window that produced a burst of failed auth_session queries),
    // and the result was 720 tenant_mismatch failures an hour from a device
    // whose token was perfectly valid — with the reason pointing at the
    // token rather than at us. Agents retry every few seconds, so simply
    // re-resolving costs nothing and self-heals within one poll.
    if (resolved !== null) cachedOwnTenantId = resolved;
    return resolved;
  });

/**
 * Maps a `jose` verification failure to a fixed, safe reason string.
 *
 * Deliberately reads ONLY `error.code` — never `error.message` or
 * `error.cause` — because jose's own error codes are a small, non-secret
 * enum (e.g. `ERR_JWS_SIGNATURE_VERIFICATION_FAILED`,
 * `ERR_JWKS_NO_MATCHING_KEY`), while some jose error messages/causes echo
 * back parts of the decoded JWT (claim names, claim values). This reason
 * ends up in the public `agent.attestation_failed` event payload and in
 * logs, so no part of the credential may reach it — see the unit's required
 * failure-path test in `managed-identity.test.ts`.
 */
const classifyJwtError = (cause: unknown): string => {
  const code = (cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && code.startsWith("ERR_") ? code : "invalid_credential";
};

export interface ManagedIdentityAttestationOptions {
  readonly jwksUrl: string;
  readonly audience: string;
  /** Resolves a verified token's claims to a device identity — injected so this is unit-testable without a database. */
  readonly resolveDevice: (claims: JWTPayload) => Effect.Effect<DeviceIdentity, AttestationError>;
  /**
   * Resolves the one Azure AD tenant id every device token is expected to
   * present — this deployment's own (see `resolveOwnTenantId`). `null`
   * means it couldn't be resolved, which is treated as a rejection (fail
   * closed), not as "skip the check". Injected, like `resolveDevice`, so
   * this is unit-testable without hitting a real IMDS endpoint.
   */
  readonly resolveExpectedTenantId: Effect.Effect<string | null>;
}

/**
 * Builds the `managed_identity` `AttestationMethod` from its dependencies
 * directly (rather than only as an Effect `Layer`), so the JWKS-verification
 * logic is unit-testable against a local mock JWKS server without a real
 * database — `managedIdentityAttestationEffect` below supplies the real,
 * database-backed `resolveDevice`.
 */
export const makeManagedIdentityAttestation = (
  options: ManagedIdentityAttestationOptions,
): AttestationMethod => {
  // `createRemoteJWKSet` fetches lazily on first verification and caches the
  // key set in-process, re-fetching once if a `kid` isn't found in the
  // cached set — this is the "fetch and cache the JWKS" requirement.
  const jwks = createRemoteJWKSet(new URL(options.jwksUrl));

  const verifyCredential: AttestationMethod["verifyCredential"] = (credential) =>
    Effect.gen(function* () {
      // `aud` and signature are checked against the shared multi-tenant
      // "common" Azure AD JWKS — Azure AD's signing keys are shared across
      // every tenant, so this alone verifies a managed-identity token from
      // ANY Azure AD tenant with the right audience. The `tid` check right
      // below is what pins it to the *target org's* own tenant — the same
      // principle docs/cloud-auth.md requires for the OIDC federation flow
      // ("a trust rule naming only the issuer accepts a token minted for
      // any customer").
      const { payload } = yield* Effect.tryPromise({
        try: () =>
          jwtVerify(credential, jwks, {
            audience: options.audience,
            algorithms: ["RS256"],
          }),
        // No `cause` set here — see `classifyJwtError`'s doc comment.
        catch: (cause) => new AttestationError({ reason: classifyJwtError(cause) }),
      });

      const identity = yield* options.resolveDevice(payload);

      // Tenant pinning: a token that's signature-valid and correctly
      // resolves to a real device can still have been minted by some
      // *other* Azure AD tenant — `resolveDevice`'s `xms_mirid` lookup
      // says nothing about which tenant issued the token (Azure resource
      // ids across different subscriptions can't collide, but this check
      // costs nothing and rejects a bad token at verification time instead
      // of relying on that alone). Reject here, rather than letting a
      // tenant mismatch slip through and only ever get caught by an
      // unrelated downstream check.
      const tid = payload[MANAGED_IDENTITY_TENANT_CLAIM];
      const expectedTenantId = yield* options.resolveExpectedTenantId;
      if (
        typeof tid !== "string" ||
        tid.length === 0 ||
        expectedTenantId === null ||
        // Azure AD tenant ids are GUIDs — case-insensitive by definition.
        // Comparing normalized avoids a spurious mismatch over stray
        // whitespace or casing that both still name the exact same tenant.
        normalizeTenantId(tid) !== normalizeTenantId(expectedTenantId)
      ) {
        return yield* Effect.fail(
          new AttestationError({
            reason: "tenant_mismatch",
            claimedOrgId: identity.orgId,
            claimedDeviceId: identity.deviceId,
          }),
        );
      }

      return identity;
    });

  return {
    method: "managed_identity",
    // Azure issues managed-identity tokens via IMDS, not the control plane —
    // there is nothing for the control plane to mint here.
    issueCredential: (_claim) =>
      Effect.fail(
        new AttestationError({
          reason: "not_supported",
          cause: "managed_identity credentials are issued by Azure IMDS, not the control plane",
        }),
      ),
    verifyCredential,
  };
};

/**
 * Looks up the device owning a given Azure resource id — extracted and
 * exported (rather than an inline closure) so it's directly testable against
 * a real database without needing a signed JWT to drive it through
 * `verifyCredential`.
 *
 * Case-insensitive on purpose: Azure resource ids are case-insensitive by
 * definition, but different ARM operations echo them back with different
 * casing for the same real resource — confirmed live: an IMDS-issued token's
 * `xms_mirid` claim reads "resourcegroups" (all lowercase), while
 * `virtualMachines.get`/`.list()` (ARM read paths) return "resourceGroups".
 * A plain `eq()` here is exact-string, so it silently never matches whichever
 * devices had their `externalResourceId` recorded via a differently-cased
 * ARM response than the one IMDS happens to issue at attestation time — this
 * masqueraded as an unknown device in production.
 */
export const resolveDeviceByResourceId = (
  db: PostgresJsDatabase<typeof schema>,
  resourceId: string,
): Effect.Effect<DeviceIdentity, AttestationError> =>
  Effect.gen(function* () {
    const rows = yield* Effect.tryPromise({
      try: () =>
        db
          .select({ id: devices.id, orgId: devices.orgId })
          .from(devices)
          .innerJoin(cloudDevices, eq(cloudDevices.deviceId, devices.id))
          .where(sql`lower(${cloudDevices.externalResourceId}) = lower(${resourceId})`)
          .limit(1),
      catch: (cause) => new AttestationError({ reason: "lookup_failed", cause }),
    });

    const device = rows[0];
    if (!device) {
      return yield* Effect.fail(new AttestationError({ reason: "unknown_device" }));
    }

    return { deviceId: device.id, orgId: device.orgId } satisfies DeviceIdentity;
  });

/**
 * The real, database-backed `managed_identity` `AttestationMethod`. Consumed
 * by `registry.ts`, which composes this Effect (and the other methods') into
 * the single `AttestationRegistryTag` layer.
 */
export const managedIdentityAttestationEffect: Effect.Effect<AttestationMethod, never, Db> =
  Effect.gen(function* () {
    const db = yield* Db;

    const resolveDevice = (claims: JWTPayload): Effect.Effect<DeviceIdentity, AttestationError> =>
      Effect.gen(function* () {
        const resourceId = claims[MANAGED_IDENTITY_RESOURCE_CLAIM];
        if (typeof resourceId !== "string" || resourceId.length === 0) {
          return yield* Effect.fail(new AttestationError({ reason: "missing_identity_claim" }));
        }

        return yield* resolveDeviceByResourceId(db, resourceId);
      });

    return makeManagedIdentityAttestation({
      jwksUrl: config.managedIdentityJwksUrl,
      audience: config.managedIdentityAudience,
      resolveDevice,
      resolveExpectedTenantId: resolveOwnTenantId(),
    });
  });
