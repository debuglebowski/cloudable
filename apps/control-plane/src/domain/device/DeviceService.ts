import type { PackageSetting } from "@cloudable/contracts";
import {
  chainProfileIds,
  cloudDevices,
  devicePackages,
  devices,
  people,
  physicalDevices,
} from "@cloudable/schema";
import { and, asc, eq, gt, inArray, or, sql } from "drizzle-orm";
import { Data, Effect } from "effect";
import { ulid } from "ulid";
import { config } from "../../config";
import { Db } from "../../db/layer";
import { type EffectiveLoggingTier, getEffectiveLoggingTier } from "../../logging/settings";
import { getCatalogEntry } from "../../services/CloudCatalogService";
import { EventBus } from "../../services/EventBus";
import { type ProvisioningError, ProvisioningServiceTag } from "../../services/ProvisioningService";
import { UBUNTU_IMAGES } from "../../services/ProvisioningService.azure";
import { isProviderEnabled } from "../integrations/integrations";
import { readEnsureRetryHours } from "../organisation/ensure-retry";
import { readMalwareProtectionWith } from "../organisation/malware-protection";
import { profileFieldConflict, requireUsableProfile } from "../profile/ProfileService";
import { withBaseProfile } from "../profile/chain";
import {
  type DeviceView,
  cloudDeviceJoin,
  deviceViewColumns,
  physicalDeviceJoin,
  toDeviceView,
} from "./cloud-device";
import { generateDefaultDeviceName } from "./default-name";
import { decideEnsureActions, nextEnsureAttemptAt } from "./ensure";
import {
  DeviceNotFoundError,
  InvalidCursorError,
  InvalidDeviceRequestError,
  type PackageEnsureSettingError,
  PackageLockConflictError,
  ensureSettingError,
} from "./errors";
import {
  deviceCreatedEvent,
  deviceOwnerAssignedEvent,
  devicePackageActionRequestedEvent,
  deviceProfileAssignedEvent,
  deviceProvisioningFailedEvent,
  deviceSettingChangedEvent,
} from "./events";
import {
  type DevicePackageRow,
  type ResolvedManifestEntry,
  declaredPackages,
  findEnsureSettingProblems,
  findLockConflicts,
  manifestForDeviceKind,
  packageSettingKey,
  resolveManifest,
} from "./manifest";
import { queryManifestHistory } from "./manifest-history";
import {
  enqueuePackageAction,
  lastEnsureActionsByPackage,
  outstandingActionsByPackage,
} from "./package-actions";
import { buildPackagesView } from "./packages-view";
import {
  type AccessMethodsEnabled,
  type PersistentPaths,
  type ResolvedDeviceSetting,
  resolveAccessMethodsEnabled,
  resolvePersistentPaths,
} from "./settings";

export class DeviceServiceError extends Data.TaggedError("DeviceServiceError")<{
  reason: string;
  cause?: unknown;
}> {}

type DeviceRow = typeof devices.$inferSelect;
/** A device's chain with its profile's base filled in (`withBaseProfile`). */
type DeviceChain = {
  orgId: string;
  profileId: string | null;
  baseProfileId: string | null;
  deviceId: string;
};
type DevicePackageTableRow = typeof devicePackages.$inferSelect;

export interface CreateDeviceInput {
  orgId: string;
  /** Optional — a friendly, org-unique default (e.g. "swift-falcon-4f2a") is
   * generated when omitted or blank. See `generateUniqueDefaultName` below. */
  name?: string;
  // Provider, size and image may be left out when the profile sets them. Whatever the
  // profile sets wins; a different value here is refused, not silently replaced.
  provider?: "azure" | "docker" | "fake" | undefined;
  // Required iff `provider === "azure"` (and must name one of the org's
  // enabled Azure regions — see `isCatalogEntryEnabled`); forbidden for
  // every other provider. Not resolved from an org default the way it used
  // to be — a curated org catalog replaced the single-value default (see
  // `docs/inheritance.md`'s "no wizard prefill": the caller/UI always
  // supplies an explicit choice from the enabled set, never a silent
  // server-side fallback).
  region?: string | null;
  sizeSku?: string | undefined;
  // Required iff `provider === "azure"` (and must name one of the org's
  // enabled Azure images); freeform for docker/fake (docker further
  // constrains it to "ubuntu-XX.YY" itself, at the adapter level).
  image?: string | undefined;
  // Required, never null — a device always has
  // exactly one owner, always a person. An owner is cleared only later, by
  // offboarding an existing device, never omitted at creation.
  ownerPersonId: string;
  /**
   * The profile the device links to. Must be this org's and not archived. Its creation
   * fields fill in what the caller left out.
   */
  profileId?: string | null;
  actorPersonId?: string | null;
  /**
   * Build this device's data disk from a snapshot's captured DATA disk
   * (`CapturedDisk.externalId`) instead of an empty volume — the "restore into a new
   * device" path (`domain/archive/restore.ts`).
   *
   * Everything else about the create is unchanged: same catalog validation, same fresh OS
   * from `image`, same generated name, same new attestation identity. Only `/home` comes
   * from the snapshot, and the OS disk is never cloned.
   */
  dataDiskSourceSnapshotId?: string;
}

export interface ListDevicesInput {
  orgId: string;
  /** Only this person's devices. Omitted lists the whole org (admins). */
  ownerPersonId?: string | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}

export interface ListDevicesResult {
  items: DeviceView[];
  hasMore: boolean;
  nextCursor: string | null;
}

export interface DeviceDetail extends DeviceView {
  manifest: ResolvedManifestEntry[];
  persistentPaths: ResolvedDeviceSetting<PersistentPaths>;
  accessMethodsEnabled: ResolvedDeviceSetting<AccessMethodsEnabled>;
  /** The tier actually in effect for this device — its own override if it has one, else the org default. */
  loggingTier: EffectiveLoggingTier;
}

export interface PackageManifestEdit {
  packageName: string;
  versionPin?: string | null | undefined;
  locked?: boolean | undefined;
  /** `true` declares "this package must not be on this device", overriding the org. */
  excluded?: boolean | undefined;
  /** The declared parent this package is part of; null clears it, omitted keeps it. */
  partOf?: string | null | undefined;
  /** Why it is allowed; null clears it, omitted keeps it. */
  description?: string | null | undefined;
  /**
   * Omitted keeps it. This writer does not ask for approval: callers that take
   * edits from a person go through `domain/device/package-ensure.ts`, which
   * holds an ensure edit back until its `package_ensure` approval is granted.
   */
  setting?: PackageSetting | undefined;
}

export interface UpdateDevicePackagesInput {
  deviceId: string;
  orgId: string;
  upserts?: ReadonlyArray<PackageManifestEdit> | undefined;
  removals?: ReadonlyArray<string> | undefined;
  actorPersonId?: string | null;
}

export interface UpdateDevicePackagesResult {
  manifest: ResolvedManifestEntry[];
}

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;

interface Cursor {
  createdAt: string;
  id: string;
}

const encodeCursor = (row: { createdAt: Date; id: string }): string =>
  Buffer.from(
    JSON.stringify({ createdAt: row.createdAt.toISOString(), id: row.id } satisfies Cursor),
    "utf8",
  ).toString("base64url");

const decodeCursor = (cursor: string): Cursor => {
  const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Partial<Cursor>;
  if (typeof parsed.createdAt !== "string" || typeof parsed.id !== "string") {
    throw new Error("invalid cursor");
  }
  return { createdAt: parsed.createdAt, id: parsed.id };
};

const toManifestRow = (row: DevicePackageTableRow): DevicePackageRow => ({
  scopeType: row.scopeType,
  scopeId: row.scopeId,
  packageName: row.packageName,
  versionPin: row.versionPin,
  locked: row.locked,
  excluded: row.excluded,
  partOf: row.partOf,
  description: row.description,
  setting: row.setting,
  source: row.source,
});

/** Renders a `ProvisioningError`'s `cause` down to one readable line — an
 * `Error`'s `.message`, a plain string as-is, or a JSON fallback for
 * anything else — prefixed with the classified `reason` so both the
 * console and the audit event summary carry enough detail to act on
 * without a stack trace. */
const formatProvisioningError = (error: ProvisioningError): string => {
  const { cause } = error;
  const causeText =
    cause instanceof Error
      ? cause.message
      : typeof cause === "string"
        ? cause
        : cause !== undefined
          ? JSON.stringify(cause)
          : undefined;
  return causeText ? `${error.reason}: ${causeText}` : error.reason;
};

const notFound = (deviceId: string) =>
  new DeviceNotFoundError({
    error: { code: "not_found", message: `Device ${deviceId} not found`, requestId: ulid() },
  });

/**
 * Business logic for the device desired-state API. Wraps
 * `devices`/`device_packages` DB access and `EventBus` publication behind
 * a single `Effect.Service` (one real implementation, not a swappable
 * port — same shape as `ApprovalService`). HTTP handlers
 * (`http/handlers/devices.ts`) stay thin wrappers over this.
 */
export class DeviceService extends Effect.Service<DeviceService>()("DeviceService", {
  effect: Effect.gen(function* () {
    const db = yield* Db;
    const eventBus = yield* EventBus;
    const provisioning = yield* ProvisioningServiceTag;

    /** The device's chain, with its profile's base read from the profile. */
    const chainFor = (device: Pick<DeviceRow, "id" | "orgId" | "profileId">) =>
      Effect.tryPromise({
        try: () =>
          withBaseProfile(db, {
            orgId: device.orgId,
            profileId: device.profileId,
            deviceId: device.id,
          }),
        catch: (cause) => new DeviceServiceError({ reason: "manifest_read_failed", cause }),
      });

    const manifestScopeFilter = (chain: DeviceChain) => {
      const conditions = [
        and(eq(devicePackages.scopeType, "org"), eq(devicePackages.scopeId, chain.orgId)),
        and(eq(devicePackages.scopeType, "device"), eq(devicePackages.scopeId, chain.deviceId)),
      ];
      const profileIds = chainProfileIds(chain);
      if (profileIds.length > 0) {
        conditions.push(
          and(eq(devicePackages.scopeType, "profile"), inArray(devicePackages.scopeId, profileIds)),
        );
      }
      return or(...conditions);
    };

    /** Every manifest row in the device's chain: org, base profile, profile, device. */
    const fetchManifestRows = (chain: DeviceChain) =>
      Effect.tryPromise({
        try: () => db.select().from(devicePackages).where(manifestScopeFilter(chain)),
        catch: (cause) => new DeviceServiceError({ reason: "manifest_read_failed", cause }),
      });

    // `orgId` is the authenticated caller's own org (see `CurrentUserTag`),
    // not something the device row is queried by directly — a device
    // belonging to a DIFFERENT org resolves to the same `notFound` as one
    // that doesn't exist at all. That's deliberate: distinguishing "not
    // yours" from "doesn't exist" across tenants is itself an information
    // leak (confirms another org's device id is real).
    const selectDeviceViews = () =>
      db
        .select(deviceViewColumns)
        .from(devices)
        .leftJoin(cloudDevices, cloudDeviceJoin)
        .leftJoin(physicalDevices, physicalDeviceJoin);

    const fetchDevice = (deviceId: string, orgId: string) =>
      Effect.gen(function* () {
        const rows = yield* Effect.tryPromise({
          try: () => selectDeviceViews().where(eq(devices.id, deviceId)).limit(1),
          catch: (cause) => new DeviceServiceError({ reason: "get_failed", cause }),
        });
        const row = rows[0];
        if (!row || row.orgId !== orgId) return yield* Effect.fail(notFound(deviceId));
        return toDeviceView(row);
      });

    const MAX_NAME_GENERATION_ATTEMPTS = 5;

    // Check-then-insert, same TOCTOU shape `domain/people/people.ts`'s
    // `createPerson` already accepts for its own email uniqueness check —
    // reasonable here too: creating a device isn't high-frequency enough to
    // need real locking, and `generateDefaultDeviceName`'s ~37.7M-combination
    // space makes even an unlucky concurrent collision on the SAME candidate
    // vanishingly unlikely. On the (already vanishingly unlikely) 5th miss,
    // append a fresh random suffix and return without a final check — not a
    // hard guarantee, a deliberately-not-over-engineered fallback.
    const generateUniqueDefaultName = (orgId: string) =>
      Effect.gen(function* () {
        for (let attempt = 0; attempt < MAX_NAME_GENERATION_ATTEMPTS; attempt++) {
          const candidate = generateDefaultDeviceName();
          const existing = yield* Effect.tryPromise({
            try: () =>
              db
                .select({ id: devices.id })
                .from(devices)
                .where(and(eq(devices.orgId, orgId), eq(devices.name, candidate)))
                .limit(1),
            catch: (cause) => new DeviceServiceError({ reason: "name_check_failed", cause }),
          });
          if (existing.length === 0) return candidate;
        }
        return `${generateDefaultDeviceName()}-${ulid().toLowerCase().slice(-6)}`;
      });

    const publishOrFail = (batch: Parameters<typeof eventBus.publish>[0]) =>
      eventBus
        .publish(batch)
        .pipe(
          Effect.mapError(
            (cause) => new DeviceServiceError({ reason: "event_publish_failed", cause }),
          ),
        );

    const create = (
      rawInput: CreateDeviceInput,
    ): Effect.Effect<DeviceView, DeviceServiceError | InvalidDeviceRequestError> =>
      Effect.gen(function* () {
        const invalid = (message: string) =>
          Effect.fail(
            new InvalidDeviceRequestError({
              error: { code: "invalid_device_request", message, requestId: ulid() },
            }),
          );

        // The profile's creation fields fill in what the caller left out. An unlocked one is
        // only a starting value, so the caller's own wins. A locked one cannot differ.
        let provider = rawInput.provider;
        let sizeSku = rawInput.sizeSku?.trim() || undefined;
        let image = rawInput.image?.trim() || undefined;
        let requestedRegion = rawInput.region?.trim() || null;
        if (rawInput.profileId) {
          const profile = yield* requireUsableProfile(db, rawInput.orgId, rawInput.profileId).pipe(
            Effect.catchTags({
              ProfileNotFoundError: () => invalid("the profile must be one of this org's profiles"),
              ProfileEditError: (error) => invalid(error.message),
              ProfileWriteError: (cause) =>
                Effect.fail(new DeviceServiceError({ reason: "profile_read_failed", cause })),
            }),
          );
          const conflict = profileFieldConflict(profile, {
            provider: provider ?? null,
            region: requestedRegion,
            sizeSku: sizeSku ?? null,
            image: image ?? null,
          });
          if (conflict) return yield* invalid(conflict);
          // `creation` already folds in the base profile, if the profile extends one.
          const { creation } = profile;
          provider =
            provider ?? (creation.provider.value as CreateDeviceInput["provider"]) ?? undefined;
          sizeSku = sizeSku ?? creation.sizeSku.value ?? undefined;
          image = image ?? creation.image.value ?? undefined;
          requestedRegion = requestedRegion ?? creation.region.value;
        }
        if (!provider) return yield* invalid('"provider" is required');
        if (!sizeSku) return yield* invalid('"sizeSku" is required');
        if (!image) return yield* invalid('"image" is required');
        const input = { ...rawInput, provider, sizeSku, image, region: requestedRegion };
        const trimmedRegion = input.region ?? "";

        // The owner is a real, active person of this org (invariant 3), and holds no other
        // live device: an admin creates one device per person. A device that is archived
        // or failed to provision does not count, so a failed one can be replaced.
        const ownerRows = yield* Effect.tryPromise({
          try: () =>
            db
              .select({ orgId: people.orgId, active: people.active })
              .from(people)
              .where(eq(people.id, input.ownerPersonId))
              .limit(1),
          catch: (cause) => new DeviceServiceError({ reason: "owner_read_failed", cause }),
        });
        const owner = ownerRows[0];
        if (!owner || owner.orgId !== input.orgId) {
          return yield* invalid("the owner must be a person in this org");
        }
        if (!owner.active) {
          return yield* invalid("the owner is deactivated; a device needs an active owner");
        }
        const liveDevices = yield* Effect.tryPromise({
          try: () =>
            db
              .select({ id: devices.id })
              .from(devices)
              .where(
                and(
                  eq(devices.ownerPersonId, input.ownerPersonId),
                  // One cloud device each. A Mac the person holds does not count.
                  eq(devices.kind, "cloud"),
                  inArray(devices.state, ["provisioning", "running", "stopped"]),
                ),
              )
              .limit(1),
          catch: (cause) => new DeviceServiceError({ reason: "owner_read_failed", cause }),
        });
        if (liveDevices.length > 0) {
          return yield* invalid(
            "this person already has a cloud device; each person has one cloud device",
          );
        }

        const providerEnabled = yield* isProviderEnabled(input.orgId, input.provider).pipe(
          Effect.provideService(Db, db),
          Effect.mapError(
            (cause) => new DeviceServiceError({ reason: "integration_read_failed", cause }),
          ),
        );
        if (!providerEnabled) {
          return yield* invalid(`provider "${input.provider}" is not enabled for this org`);
        }

        let region: string | null;
        if (input.provider === "azure") {
          const lockedRegion = config.azureDevicesLocation;
          if (lockedRegion) {
            // Deployment config is authoritative — ignore whatever the
            // client sent (or didn't), independent of the org's catalog
            // state. This is the actual fix, not the catalog check below:
            // a self-hosted deployment has exactly one region its devices
            // vnet/subnet live in, but the catalog's "enabled regions" list
            // is admin-editable and can drift out of sync with that (seen
            // live — an org had a since-abandoned region checked while the
            // real one wasn't, producing a device `InvalidResourceReference`
            // could never succeed against: a NIC can't join a subnet outside
            // its own region).
            region = lockedRegion;
          } else {
            if (trimmedRegion.length === 0) {
              return yield* invalid('"region" is required for provider "azure"');
            }
            // No org-level curation anymore (see provider-catalog.ts's doc
            // comment) -- just confirm this is a real, synced region rather
            // than trusting arbitrary client input.
            const regionEntry = yield* getCatalogEntry("azure", "region", trimmedRegion).pipe(
              Effect.provideService(Db, db),
              Effect.mapError(
                (cause) => new DeviceServiceError({ reason: "catalog_read_failed", cause }),
              ),
            );
            if (!regionEntry) {
              return yield* invalid(`region "${trimmedRegion}" is not recognized`);
            }
            region = trimmedRegion;
          }

          // Image: must be one this adapter actually knows how to boot
          // (`UBUNTU_IMAGES`) -- the same check `ProvisioningService.azure.ts`
          // would otherwise only discover deep inside provisioning, landing
          // the device in a permanent `error` state for what's really just
          // a bad request.
          const requiredImage = UBUNTU_IMAGES[input.image];
          if (!requiredImage) {
            return yield* invalid(`image "${input.image}" is not recognized`);
          }

          // Size: must exist in the synced catalog, and its architecture
          // must match what the chosen image requires -- the real
          // compatibility check that replaces per-org curation. Both
          // Ubuntu images require the same architecture today, so this is
          // presently a no-op beyond "does the size exist at all"; it
          // becomes load-bearing the moment a differently-profiled image
          // exists.
          const sizeEntry = yield* getCatalogEntry("azure", "sku", input.sizeSku).pipe(
            Effect.provideService(Db, db),
            Effect.mapError(
              (cause) => new DeviceServiceError({ reason: "catalog_read_failed", cause }),
            ),
          );
          if (!sizeEntry) {
            return yield* invalid(`size "${input.sizeSku}" is not recognized`);
          }
          if (sizeEntry.architecture && sizeEntry.architecture !== requiredImage.architecture) {
            return yield* invalid(
              `size "${input.sizeSku}" (${sizeEntry.architecture}) is not compatible with image "${input.image}" (requires ${requiredImage.architecture})`,
            );
          }
        } else {
          if (trimmedRegion.length > 0) {
            return yield* invalid(`provider "${input.provider}" has no region — omit it`);
          }
          region = null;
        }

        const trimmedName = input.name?.trim() ?? "";
        const name =
          trimmedName.length > 0 ? trimmedName : yield* generateUniqueDefaultName(input.orgId);

        const cloud = {
          provider: input.provider,
          region,
          sizeSku: input.sizeSku,
          image: input.image,
        };
        const rows = yield* Effect.tryPromise({
          try: () =>
            db.transaction(async (tx) => {
              const inserted = await tx
                .insert(devices)
                .values({
                  orgId: input.orgId,
                  profileId: input.profileId ?? null,
                  ownerPersonId: input.ownerPersonId,
                  name,
                  kind: "cloud",
                })
                .returning();
              const row = inserted[0];
              if (row) await tx.insert(cloudDevices).values({ deviceId: row.id, ...cloud });
              return inserted;
            }),
          catch: (cause) => new DeviceServiceError({ reason: "create_failed", cause }),
        });
        const created = rows[0];
        if (!created)
          return yield* Effect.fail(new DeviceServiceError({ reason: "create_failed" }));
        const device = { ...created, ...cloud };

        const correlationId = ulid();
        const actorType = input.actorPersonId ? "person" : "system";
        const actorId = input.actorPersonId ?? "system";
        yield* publishOrFail([
          deviceCreatedEvent({
            deviceId: device.id,
            orgId: device.orgId,
            correlationId,
            actorType,
            actorId,
            name: device.name,
            provider: device.provider,
            region: device.region,
            size: device.sizeSku,
            image: device.image,
            profileId: device.profileId,
          }),
          deviceOwnerAssignedEvent({
            deviceId: device.id,
            orgId: device.orgId,
            correlationId,
            actorType,
            actorId,
            personId: input.ownerPersonId,
            previousPersonId: null,
          }),
        ]);

        // Register the device with provisioning right away, closing a
        // long-standing gap: a device created through this API used to be
        // completely invisible to `ProvisioningService` from birth (its
        // in-memory map only ever knew about devices it created itself),
        // so archive/upgrade/reconcile against a real-API-created device
        // 404'd — the seed script's own comment on this exact problem is
        // now obsolete, see its updated note. A provisioning failure here
        // doesn't fail the whole create — the row already exists and
        // devices are never deleted; it lands
        // in the pre-existing `"error"` state instead, same as a failed
        // reconcile/upgrade would report.
        //
        // Packages are resolved the same way `getById` resolves a device's
        // effective manifest — org (+ profile) rows only, since a
        // brand-new device has no device-level override yet. This is
        // what a provisioning backend (e.g. the local Docker adapter)
        // actually installs.
        const createChain = yield* chainFor(device);
        const manifestRows = yield* fetchManifestRows(createChain);
        const packages = declaredPackages(
          resolveManifest(manifestRows.map(toManifestRow), createChain),
        ).map((entry) => entry.packageName);

        // `"provisioning"` is a real, expected outcome here, not an error — the Azure
        // adapter's create() deliberately returns it (see ProvisioningService.azure.ts):
        // `beginCreateOrUpdateAndWait` only waits for the ARM deployment to exist, not
        // for the OS to boot, cloud-init to run, and the agent to attest, so reporting
        // "running" immediately would be a lie. `devices.state`'s own schema default is
        // "provisioning" for exactly this reason. Confirmed live: every real Azure
        // device creation was landing in "error" with "provider reported unexpected
        // state 'provisioning' after create" — a false failure on an actually-succeeding
        // create. docker/fake settle to "running" synchronously in their own create()
        // (a container starts near-instantly; nothing to wait for), so this branch is
        // inert for them — this only ever matters for azure.
        //
        // The reconcile loop (`status-refresh/daemon.ts`) and the agent's own first
        // check-in (`DeviceDirectory.markVerified`) both promote "provisioning" to
        // "running" later — see their own doc comments. This DB write's job is only
        // to record the state Azure reported *right now*, honestly.
        const malwareProtection = yield* readMalwareProtectionWith(db, device.orgId);
        const provisioningOutcome: {
          state: "running" | "provisioning" | "error";
          error: string | null;
          externalId: string | null;
        } = yield* provisioning
          .create({
            deviceId: device.id,
            orgId: device.orgId,
            provider: device.provider,
            region: device.region,
            sizeSku: device.sizeSku,
            image: device.image,
            name: device.name,
            packages,
            malwareProtection,
            ...(input.dataDiskSourceSnapshotId === undefined
              ? {}
              : { dataDiskSourceSnapshotId: input.dataDiskSourceSnapshotId }),
          })
          .pipe(
            Effect.map((status) =>
              status.state === "running" || status.state === "provisioning"
                ? { state: status.state, error: null, externalId: status.externalId }
                : {
                    state: "error" as const,
                    error: `provider reported unexpected state "${status.state}" after create`,
                    externalId: status.externalId,
                  },
            ),
            Effect.catchTag("ProvisioningError", (error) =>
              Effect.succeed({
                state: "error" as const,
                error: formatProvisioningError(error),
                // No resource exists to record — `create()` itself failed
                // before Azure ever returned an id (quota, bad SKU, etc).
                externalId: null,
              }),
            ),
          );

        if (provisioningOutcome.error) {
          yield* publishOrFail([
            deviceProvisioningFailedEvent({
              deviceId: device.id,
              orgId: device.orgId,
              correlationId,
              actorType,
              actorId,
              stage: "create",
              error: provisioningOutcome.error,
            }),
          ]);
        }

        const settledRows = yield* Effect.tryPromise({
          try: () =>
            db.transaction(async (tx) => {
              await tx
                .update(cloudDevices)
                .set({
                  lastError: provisioningOutcome.error,
                  // Recorded immediately, not left for a later reconcile pass to backfill —
                  // this is the exact id Azure just returned, and both the reconcile loop's
                  // lookup and managed-identity attestation's device lookup
                  // (`services/attestation/managed-identity.ts`) key off this column. Leaving
                  // it null until reconcile ran was itself the root cause of a real incident:
                  // every fresh Azure device's agent/tunnel-daemon attestation failed with
                  // "unknown_device" (that lookup found nothing), and the reconcile loop
                  // separately couldn't find the VM either — both read this same column.
                  externalResourceId: provisioningOutcome.externalId,
                })
                .where(eq(cloudDevices.deviceId, device.id));
              await tx
                .update(devices)
                .set({
                  state: provisioningOutcome.state,
                  lastVerifiedAt: provisioningOutcome.state === "running" ? new Date() : null,
                })
                .where(eq(devices.id, device.id));
              return tx
                .select(deviceViewColumns)
                .from(devices)
                .leftJoin(cloudDevices, cloudDeviceJoin)
                .leftJoin(physicalDevices, physicalDeviceJoin)
                .where(eq(devices.id, device.id));
            }),
          catch: (cause) =>
            new DeviceServiceError({ reason: "provisioning_state_update_failed", cause }),
        });

        const settled = settledRows[0];
        if (!settled) {
          return yield* Effect.fail(
            new DeviceServiceError({ reason: "provisioning_state_update_failed" }),
          );
        }
        return toDeviceView(settled);
      });

    const list = (
      input: ListDevicesInput,
    ): Effect.Effect<ListDevicesResult, DeviceServiceError | InvalidCursorError> =>
      Effect.gen(function* () {
        const limit = Math.min(Math.max(input.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
        let cursor: Cursor | null = null;
        if (input.cursor) {
          try {
            cursor = decodeCursor(input.cursor);
          } catch {
            return yield* Effect.fail(
              new InvalidCursorError({
                error: {
                  code: "invalid_cursor",
                  message: "The cursor query parameter is malformed.",
                  requestId: ulid(),
                },
              }),
            );
          }
        }

        const rows = yield* Effect.tryPromise({
          try: () =>
            selectDeviceViews()
              .where(
                and(
                  eq(devices.orgId, input.orgId),
                  // A member's list holds their own devices only (see `domain/authz`).
                  input.ownerPersonId !== undefined
                    ? eq(devices.ownerPersonId, input.ownerPersonId)
                    : undefined,
                  cursor
                    ? or(
                        gt(devices.createdAt, new Date(cursor.createdAt)),
                        and(
                          eq(devices.createdAt, new Date(cursor.createdAt)),
                          gt(devices.id, cursor.id),
                        ),
                      )
                    : undefined,
                ),
              )
              .orderBy(asc(devices.createdAt), asc(devices.id))
              .limit(limit + 1),
          catch: (cause) => new DeviceServiceError({ reason: "list_failed", cause }),
        });

        const hasMore = rows.length > limit;
        const items = (hasMore ? rows.slice(0, limit) : rows).map(toDeviceView);
        const last = items[items.length - 1];

        return { items, hasMore, nextCursor: hasMore && last ? encodeCursor(last) : null };
      });

    const getById = (
      deviceId: string,
      orgId: string,
    ): Effect.Effect<DeviceDetail, DeviceServiceError | DeviceNotFoundError> =>
      Effect.gen(function* () {
        const device = yield* fetchDevice(deviceId, orgId);
        const chain = yield* chainFor(device);
        const rows = yield* fetchManifestRows(chain);
        const manifest = resolveManifest(rows.map(toManifestRow), chain);
        const [persistentPaths, accessMethodsEnabled] = yield* Effect.all([
          resolvePersistentPaths(db, chain),
          resolveAccessMethodsEnabled(db, chain),
        ]).pipe(
          Effect.mapError(
            (cause) => new DeviceServiceError({ reason: "settings_read_failed", cause }),
          ),
        );
        const loggingTier = yield* getEffectiveLoggingTier(db, chain).pipe(
          Effect.mapError(
            (cause) => new DeviceServiceError({ reason: "logging_tier_read_failed", cause }),
          ),
        );
        return { ...device, manifest, persistentPaths, accessMethodsEnabled, loggingTier };
      });

    const updatePackages = (
      input: UpdateDevicePackagesInput,
    ): Effect.Effect<
      UpdateDevicePackagesResult,
      | DeviceServiceError
      | DeviceNotFoundError
      | PackageLockConflictError
      | PackageEnsureSettingError
    > =>
      Effect.gen(function* () {
        const device = yield* fetchDevice(input.deviceId, input.orgId);
        const upserts = input.upserts ?? [];
        const removals = input.removals ?? [];
        const editedPackageNames = [
          ...new Set([...upserts.map((u) => u.packageName), ...removals]),
        ];

        const chain = yield* chainFor(device);
        const existingRows = (yield* fetchManifestRows(chain)).map(toManifestRow);

        const conflicts = findLockConflicts(
          existingRows,
          "device",
          editedPackageNames,
          chain.baseProfileId,
        );
        if (conflicts.length > 0) {
          return yield* Effect.fail(
            new PackageLockConflictError({
              error: {
                code: "locked_entry_conflict",
                message: `${conflicts.length} package(s) are locked above the device scope and cannot be overridden below.`,
                requestId: ulid(),
                details: { conflicts },
              },
            }),
          );
        }

        const previousByName = new Map(
          resolveManifest(existingRows, chain).map((entry) => [entry.packageName, entry]),
        );
        // Falls back to this device's own existing row (never the resolved
        // chain value — a first device-level override must not inherit,
        // say, the org's `locked` flag just because it happened to resolve
        // that way) so an upsert that omits `versionPin`/`locked` preserves
        // that field instead of silently resetting it to "any"/unlocked.
        const existingDeviceRowByName = new Map(
          existingRows
            .filter((row) => row.scopeType === "device" && row.scopeId === device.id)
            .map((row) => [row.packageName, row]),
        );
        /**
         * Lifting an exclusion that is all the device row ever said deletes
         * the row instead of rewriting it as `excluded: false`.
         *
         * Excluding a package the device had no row for writes one with no
         * version of its own, because the fallback above deliberately reads
         * the device's own row and not the chain. Flipping that row back to
         * `excluded: false` would leave a device-level entry declaring "any
         * version, unpinned" — which is an override, and would quietly shadow
         * the org's pin from then on. Undoing an exclusion has to put the
         * device back where it started, which is inheriting.
         *
         * Narrow on purpose: it only fires when the caller is lifting an
         * exclusion (`excluded: false`) on a row that is currently excluded
         * and says nothing else. Declaring a package with no version pin is
         * the same field values but no prior excluded row, so it still writes.
         */
        const liftsExclusionOnly = (upsert: PackageManifestEdit): boolean => {
          const previous = existingDeviceRowByName.get(upsert.packageName);
          return (
            previous?.excluded === true &&
            upsert.excluded === false &&
            upsert.versionPin === undefined &&
            upsert.locked === undefined &&
            upsert.partOf === undefined &&
            upsert.description === undefined &&
            upsert.setting === undefined &&
            (previous.setting ?? "allowed") === "allowed" &&
            previous.versionPin === null &&
            previous.locked === false &&
            (previous.partOf ?? null) === null &&
            (previous.description ?? null) === null
          );
        };

        const exclusionLifts = upserts.filter(liftsExclusionOnly).map((u) => u.packageName);
        const rowDeletions = [...new Set([...removals, ...exclusionLifts])];

        const resolvedUpserts = upserts
          .filter((upsert) => !liftsExclusionOnly(upsert))
          .map((upsert) => {
            const previous = existingDeviceRowByName.get(upsert.packageName);
            return {
              packageName: upsert.packageName,
              versionPin:
                upsert.versionPin !== undefined
                  ? upsert.versionPin
                  : (previous?.versionPin ?? null),
              locked: upsert.locked !== undefined ? upsert.locked : (previous?.locked ?? false),
              excluded:
                upsert.excluded !== undefined ? upsert.excluded : (previous?.excluded ?? false),
              partOf: upsert.partOf !== undefined ? upsert.partOf : (previous?.partOf ?? null),
              description:
                upsert.description !== undefined
                  ? upsert.description
                  : (previous?.description ?? null),
              setting:
                upsert.setting !== undefined ? upsert.setting : (previous?.setting ?? "allowed"),
            };
          });

        const ensureProblems = findEnsureSettingProblems(resolvedUpserts);
        if (ensureProblems.length > 0) {
          return yield* Effect.fail(ensureSettingError(ensureProblems));
        }

        yield* Effect.tryPromise({
          try: async () => {
            for (const upsert of resolvedUpserts) {
              await db
                .insert(devicePackages)
                .values({
                  scopeType: "device",
                  scopeId: device.id,
                  packageName: upsert.packageName,
                  versionPin: upsert.versionPin,
                  locked: upsert.locked,
                  excluded: upsert.excluded,
                  partOf: upsert.partOf,
                  description: upsert.description,
                  setting: upsert.setting,
                  source: "device",
                })
                .onConflictDoUpdate({
                  target: [
                    devicePackages.scopeType,
                    devicePackages.scopeId,
                    devicePackages.packageName,
                  ],
                  set: {
                    versionPin: upsert.versionPin,
                    locked: upsert.locked,
                    excluded: upsert.excluded,
                    partOf: upsert.partOf,
                    description: upsert.description,
                    setting: upsert.setting,
                    source: "device",
                    updatedAt: new Date(),
                  },
                });
            }
            for (const packageName of rowDeletions) {
              await db
                .delete(devicePackages)
                .where(
                  and(
                    eq(devicePackages.scopeType, "device"),
                    eq(devicePackages.scopeId, device.id),
                    eq(devicePackages.packageName, packageName),
                  ),
                );
            }
          },
          catch: (cause) => new DeviceServiceError({ reason: "manifest_write_failed", cause }),
        });

        const refreshedRows = (yield* fetchManifestRows(chain)).map(toManifestRow);
        const newManifest = resolveManifest(refreshedRows, chain);
        const newByName = new Map(newManifest.map((entry) => [entry.packageName, entry]));

        const correlationId = ulid();
        const actorType = input.actorPersonId ? "person" : "system";
        const actorId = input.actorPersonId ?? "system";
        const settingEvents = editedPackageNames.map((packageName) => {
          const previous = previousByName.get(packageName);
          const current = newByName.get(packageName);
          return deviceSettingChangedEvent({
            deviceId: device.id,
            orgId: device.orgId,
            correlationId,
            actorType,
            actorId,
            // Namespaced (`package:<name>`), matching the org-scope write path.
            // `logging/tier-filter.ts` recognises a manifest edit by this prefix
            // and never drops it, so per-device history survives on a tier-1
            // org the same way org-level history already did.
            key: packageSettingKey(packageName),
            previous: previous
              ? {
                  versionPin: previous.versionPin,
                  // Stored as `pinned`: the event field kept its first name so every
                  // recorded change has one shape (see docs/events.md).
                  pinned: previous.locked,
                  excluded: previous.excluded,
                  partOf: previous.partOf,
                  description: previous.description,
                  setting: previous.setting,
                }
              : null,
            current: current
              ? {
                  versionPin: current.versionPin,
                  pinned: current.locked,
                  excluded: current.excluded,
                  partOf: current.partOf,
                  description: current.description,
                  setting: current.setting,
                }
              : null,
            overridesLevel: previous?.source ?? "none",
          });
        });

        if (settingEvents.length > 0) {
          yield* publishOrFail(settingEvents);
        }

        return { manifest: newManifest };
      });

    /**
     * Read-only view over the event log, exposed here rather than called
     * straight from the HTTP handler so the handler keeps needing only
     * `DeviceService` — this service already holds the `db` handle.
     */
    const manifestHistory = (input: {
      deviceId: string;
      orgId: string;
      limit?: number | undefined;
      cursor?: string | undefined;
    }) => queryManifestHistory(db, input);

    /** Reads a device's jsonb string array back, tolerating a null or a shape we did not write. */
    const stringArray = (value: unknown): string[] | null =>
      Array.isArray(value)
        ? value.filter((item): item is string => typeof item === "string")
        : null;

    /**
     * What the agent's poll serves: the version it compares against, and the
     * packages this device is allowed to have.
     *
     * The agent does not install from the allowed list — it acts on
     * `pendingActions`, which for *Ensure* packages `ensurePackages` queues —
     * and it is sent so the agent can tell an allowed package from an
     * undeclared one without a round trip, and knows which versions to report.
     */
    const desiredStateFor = (deviceId: string, orgId: string) =>
      Effect.gen(function* () {
        const device = yield* fetchDevice(deviceId, orgId);
        const chain = yield* chainFor(device);
        const rows = (yield* fetchManifestRows(chain)).map(toManifestRow);
        const manifest = manifestForDeviceKind(resolveManifest(rows, chain), device.kind);
        return {
          version: String(device.desiredStateVersion),
          allowedPackages: declaredPackages(manifest).map((entry) => entry.packageName),
          kind: device.kind,
        };
      });

    /**
     * Stores what the agent just reported, and captures the image baseline the
     * first time it hears anything at all.
     *
     * The baseline write is guarded by `coalesce` rather than by a caller's
     * "is this the first report" flag. The obvious flag, `lastVerifiedAt`, does
     * not mean what it looks like it means here: `create()` already sets it at
     * settle time, so it is never null by the time an agent reports and the
     * baseline was silently never captured. Letting the column's own emptiness
     * decide is both correct and idempotent — it fills once and never again,
     * so a package later removed from the image still reads as part of what the
     * device came with, which it was.
     *
     * A Mac (`captureBaseline: false`) has no image, so it gets no baseline: its first
     * inventory is software a person put there. Apple's own apps are its baseline instead,
     * by name (`isMacBaselinePackage`).
     */
    const recordReportedPackages = (input: {
      deviceId: string;
      installedPackages: ReadonlyArray<string>;
      manuallyInstalledPackages?: ReadonlyArray<string> | undefined;
      declaredPackageVersions?: Readonly<Record<string, string>> | undefined;
      availablePackageVersions?: Readonly<Record<string, string>> | undefined;
      observedAt: Date;
      /** Defaults to true. */
      captureBaseline?: boolean;
    }) =>
      Effect.tryPromise({
        try: () =>
          db
            .update(devices)
            .set({
              installedPackages: [...input.installedPackages],
              // Overwritten every report, including with null: an answer from an
              // earlier agent must not outlive the inventory it described.
              manuallyInstalledPackages: input.manuallyInstalledPackages
                ? [...input.manuallyInstalledPackages]
                : null,
              declaredPackageVersions: input.declaredPackageVersions ?? {},
              // Null, not {}, when the agent did not say: an older agent knows nothing about
              // the repository, which is different from the repository offering nothing.
              availablePackageVersions: input.availablePackageVersions ?? null,
              ...(input.captureBaseline === false
                ? {}
                : {
                    baselinePackages: sql`coalesce(${devices.baselinePackages}, ${JSON.stringify([...input.installedPackages])}::jsonb)`,
                    // ISO string with an explicit cast, not the Date itself: a JS Date
                    // bound inside a `sql` template never reaches the driver's
                    // parameter serializer and fails with ERR_INVALID_ARG_TYPE.
                    baselineCapturedAt: sql`coalesce(${devices.baselineCapturedAt}, ${input.observedAt.toISOString()}::timestamptz)`,
                  }),
            })
            .where(eq(devices.id, input.deviceId)),
        catch: (cause) => new DeviceServiceError({ reason: "manifest_write_failed", cause }),
      });

    /** The device's packages table: manifest joined with what the agent reported. */
    const packagesView = (deviceId: string, orgId: string) =>
      Effect.gen(function* () {
        const device = yield* fetchDevice(deviceId, orgId);
        const chain = yield* chainFor(device);
        const rows = (yield* fetchManifestRows(chain)).map(toManifestRow);
        const manifest = manifestForDeviceKind(resolveManifest(rows, chain), device.kind);
        const pendingActions = yield* outstandingActionsByPackage(db, device.id).pipe(
          Effect.catchAll(() => Effect.succeed(new Map())),
        );
        const retryWaitMs = (yield* readEnsureRetryHours(db, device.orgId)) * 60 * 60 * 1000;
        const lastEnsure = yield* lastEnsureActionsByPackage(db, device.id).pipe(
          Effect.catchAll(() => Effect.succeed(new Map())),
        );
        const ensureFailures = new Map<
          string,
          { failedAt: string; reason: string; nextAttemptAt: string }
        >();
        for (const [packageName, last] of lastEnsure) {
          const nextAttemptAt = nextEnsureAttemptAt(last, retryWaitMs);
          if (!nextAttemptAt) continue;
          ensureFailures.set(packageName, {
            failedAt: last.finishedAt.toISOString(),
            reason:
              last.failureReason ??
              (last.status === "expired"
                ? "the agent took the install and never reported back"
                : "the package manager reported a failure"),
            nextAttemptAt: nextAttemptAt.toISOString(),
          });
        }

        return {
          items: buildPackagesView({
            manifest,
            installedPackages: stringArray(device.installedPackages),
            declaredPackageVersions: (device.declaredPackageVersions ?? undefined) as
              | Record<string, string>
              | undefined,
            baselinePackages: stringArray(device.baselinePackages),
            manuallyInstalledPackages: stringArray(device.manuallyInstalledPackages),
            pendingActions,
            availablePackageVersions: (device.availablePackageVersions ?? undefined) as
              | Record<string, string>
              | undefined,
            ensureFailures,
          }),
          lastReportedAt: device.lastVerifiedAt?.toISOString() ?? null,
        };
      });

    /**
     * Queues the installs this device's *Ensure* packages need, judged on what
     * its agent last reported. Called from the report handler, after the
     * inventory is stored. Each queued install is recorded as
     * `device.package_action_requested` with a `system` actor and the setting
     * that caused it. See `domain/device/ensure.ts` for what is decided and why.
     */
    const ensurePackages = (input: { deviceId: string; orgId: string; now: Date }) =>
      Effect.gen(function* () {
        const device = yield* fetchDevice(input.deviceId, input.orgId);
        // An archived device is governed by nothing; it gets nothing installed either.
        if (device.archivedAt !== null) return [];
        const chain = yield* chainFor(device);
        const rows = (yield* fetchManifestRows(chain)).map(toManifestRow);
        // Only what applies to this kind of device: `brew:` on a Mac, everything else on a
        // cloud device. An org's Ensure for `brew:hello` must not queue it on a Linux device.
        const manifest = manifestForDeviceKind(resolveManifest(rows, chain), device.kind);
        if (!manifest.some((entry) => entry.setting !== "allowed")) return [];

        const outstanding = yield* outstandingActionsByPackage(db, device.id);
        const lastEnsureActions = yield* lastEnsureActionsByPackage(db, device.id);
        const retryWaitMs = (yield* readEnsureRetryHours(db, device.orgId)) * 60 * 60 * 1000;
        const decisions = decideEnsureActions({
          manifest,
          installedPackages: stringArray(device.installedPackages),
          installedVersions: (device.declaredPackageVersions ?? {}) as Record<string, string>,
          availableVersions: (device.availablePackageVersions ?? {}) as Record<string, string>,
          baselinePackages: new Set(stringArray(device.baselinePackages) ?? []),
          outstanding: new Set(outstanding.keys()),
          lastEnsureActions,
          retryWaitMs,
          now: input.now,
        });

        const queued: string[] = [];
        for (const decision of decisions) {
          const correlationId = ulid();
          const action = yield* enqueuePackageAction(db, {
            deviceId: device.id,
            orgId: device.orgId,
            packageName: decision.packageName,
            op: "install",
            versionPin: decision.versionPin,
            requestedByPersonId: null,
            trigger: decision.trigger,
            correlationId,
            isBaselinePackage: false,
          }).pipe(
            // `already_pending` is a race with a person's request, and fine: one install is
            // on its way either way. Anything else is logged and tried on the next report.
            Effect.catchAll((error) =>
              (error.reason === "already_pending"
                ? Effect.void
                : Effect.logWarning(
                    `ensure: could not queue ${decision.packageName} on ${device.id}: ${error.message}`,
                  )
              ).pipe(Effect.as(null)),
            ),
          );
          if (!action) continue;
          yield* publishOrFail([
            devicePackageActionRequestedEvent({
              deviceId: device.id,
              orgId: device.orgId,
              correlationId,
              actorType: "system",
              actorId: "system",
              actionId: action.id,
              packageName: action.packageName,
              op: action.op,
              versionPin: action.versionPin,
              trigger: decision.trigger,
              ensureReason: decision.reason,
              fromVersion: decision.installedVersion,
              toVersion: decision.availableVersion,
            }),
          ]);
          queued.push(decision.packageName);
        }
        return queued;
      });

    /**
     * Moves a device to another profile, or off one (`profileId: null`). An admin's recorded
     * decision (`device.profile_assigned`). The device's settings and packages then resolve
     * through the new profile. Refused for an archived device, an archived profile, and a
     * profile that locks a provider, region, size or image the device does not have: those
     * are fixed at creation, and a move must not pretend otherwise. An unlocked field is only
     * a starting value, so it does not matter here.
     */
    const setProfile = (input: {
      deviceId: string;
      orgId: string;
      profileId: string | null;
      actorPersonId: string;
    }): Effect.Effect<
      DeviceView,
      DeviceServiceError | DeviceNotFoundError | InvalidDeviceRequestError
    > =>
      Effect.gen(function* () {
        const invalid = (message: string) =>
          Effect.fail(
            new InvalidDeviceRequestError({
              error: { code: "invalid_device_request", message, requestId: ulid() },
            }),
          );
        const device = yield* fetchDevice(input.deviceId, input.orgId);
        if (device.state === "archived_restorable" || device.state === "archived_expired") {
          return yield* invalid("an archived device cannot move to another profile");
        }
        if (device.profileId === input.profileId) return device;
        if (input.profileId !== null) {
          const profile = yield* requireUsableProfile(db, input.orgId, input.profileId).pipe(
            Effect.catchTags({
              ProfileNotFoundError: () => invalid("the profile must be one of this org's profiles"),
              ProfileEditError: (error) => invalid(error.message),
              ProfileWriteError: (cause) =>
                Effect.fail(new DeviceServiceError({ reason: "profile_read_failed", cause })),
            }),
          );
          // A profile's creation fields are cloud facts; a device without them has none to clash.
          const conflict = device.cloud ? profileFieldConflict(profile, device.cloud) : null;
          if (conflict) {
            return yield* invalid(
              `${conflict}. A device's provider, region, size and image are fixed when it is created.`,
            );
          }
        }
        const updated = yield* Effect.tryPromise({
          try: () =>
            db
              .update(devices)
              .set({
                profileId: input.profileId,
                // The allowed list the agent is sent may change with the profile.
                desiredStateVersion: sql`${devices.desiredStateVersion} + 1`,
              })
              .where(eq(devices.id, device.id))
              .returning(),
          catch: (cause) => new DeviceServiceError({ reason: "profile_write_failed", cause }),
        });
        const updatedRow = updated[0];
        yield* publishOrFail([
          deviceProfileAssignedEvent({
            deviceId: device.id,
            orgId: device.orgId,
            correlationId: ulid(),
            actorType: "person",
            actorId: input.actorPersonId,
            profileId: input.profileId,
            previousProfileId: device.profileId,
          }),
        ]);
        return updatedRow
          ? { ...updatedRow, cloud: device.cloud, physical: device.physical }
          : device;
      });

    return {
      create,
      setProfile,
      list,
      getById,
      updatePackages,
      manifestHistory,
      desiredStateFor,
      recordReportedPackages,
      packagesView,
      ensurePackages,
    } as const;
  }),
  dependencies: [EventBus.Default],
}) {}
