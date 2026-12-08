import { devices } from "@cloudable/schema";
import { HttpApiBuilder } from "@effect/platform";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { Db } from "../../db/layer";
import {
  COST_ESTIMATE_DISCLAIMER,
  DeviceAlreadyArchivedError,
  InspectionFileUnreadableError,
  SnapshotNotFoundError,
  type SnapshotRow,
  archiveDevice,
  clearLegalHold,
  closeInspection,
  createSnapshot,
  estimateSnapshotCost,
  fetchDevice,
  fetchLatestSnapshotForDevice,
  fetchSnapshot,
  getSnapshotSubState,
  inspectionFilesystem,
  listSnapshotsByOrg,
  openInspection,
  restoreSnapshot,
  restoreUnavailableReason,
  resumeRestore,
  setLegalHold,
} from "../../domain/archive";
import {
  DeviceNotVisibleError,
  NotPermittedError,
  authorizeDevice,
  isAdmin,
  ownOnlyFilter,
  requireAdminUser,
} from "../../domain/authz";
import { physicalDeviceNotSupported } from "../../domain/device/errors";
import { archivePhysicalDevice } from "../../domain/device/physical-lifecycle";
import { ApprovalService } from "../../services/ApprovalService";
import { TunnelRelay } from "../../tunnel/relay";
import { Api } from "../api";
import { type CurrentUser, CurrentUserTag } from "../middleware/auth";

const toSnapshotView = (snapshot: SnapshotRow) => ({
  id: snapshot.id,
  orgId: snapshot.orgId,
  deviceId: snapshot.deviceId,
  trigger: snapshot.trigger,
  region: snapshot.region,
  sizeBytes: snapshot.sizeBytes,
  usedBytes: snapshot.usedBytes,
  scope: snapshot.scope,
  capturedDiskCount: Array.isArray(snapshot.capturedDisks) ? snapshot.capturedDisks.length : 0,
  containsData: snapshot.containsData,
  containsConfig: snapshot.containsConfig,
  legalHold: snapshot.legalHold,
  legalHoldReason: snapshot.legalHoldReason,
  retentionDays: snapshot.retentionDays,
  createdAt: snapshot.createdAt.toISOString(),
  expiresAt: snapshot.expiresAt.toISOString(),
  expiredAt: snapshot.expiredAt ? snapshot.expiredAt.toISOString() : null,
  dataMissingAt: snapshot.dataMissingAt ? snapshot.dataMissingAt.toISOString() : null,
  subState: getSnapshotSubState(snapshot),
  restoreUnavailableReason: restoreUnavailableReason(snapshot),
});

const toLegalHoldResponse = (snapshot: SnapshotRow) => ({
  snapshotId: snapshot.id,
  legalHold: snapshot.legalHold,
  legalHoldReason: snapshot.legalHoldReason,
});

/**
 * A snapshot is visible to whoever may see its device: the device's owner, or an admin. Anyone
 * else gets the same 404 as a snapshot that does not exist.
 */
const authorizeSnapshot = (user: CurrentUser, snapshotId: string) =>
  Effect.gen(function* () {
    const snapshot = yield* fetchSnapshot(snapshotId, user.orgId);
    yield* authorizeDevice(user, snapshot.deviceId).pipe(
      Effect.catchTag("DeviceNotVisibleError", () =>
        Effect.fail(new SnapshotNotFoundError({ snapshotId })),
      ),
    );
    return snapshot;
  });

const restoreRefused = (reason: string) => Effect.fail(new NotPermittedError({ reason }));

/** The device's kind, or null when it is not in this org. */
const deviceKindOf = (deviceId: string, orgId: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const [row] = yield* Effect.tryPromise(() =>
      db
        .select({ kind: devices.kind })
        .from(devices)
        .where(and(eq(devices.id, deviceId), eq(devices.orgId, orgId)))
        .limit(1),
    ).pipe(Effect.orDie);
    return row?.kind ?? null;
  });

export const ArchiveLive = HttpApiBuilder.group(Api, "archive", (handlers) =>
  handlers
    .handle("archiveDevice", ({ path, payload }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        // `archiveDevice`'s own signature is exact and load-bearing (see
        // `domain/archive/archive.ts`) and doesn't take an `orgId` — this
        // scoped fetch is the tenant-ownership gate in front of it.
        // The owner archives their own device. An admin archives someone else's only by
        // offboarding them (`/api/v1/offboarding`), which is approval-gated.
        const access = yield* authorizeDevice(currentUser, path.deviceId, "archive");
        // A Mac has no disks to snapshot and nothing to tear down: archiving revokes its
        // credentials and keeps the record (`domain/device/physical-lifecycle.ts`).
        if (access.kind === "physical") {
          yield* archivePhysicalDevice({
            deviceId: path.deviceId,
            orgId: currentUser.orgId,
            actorPersonId: currentUser.personId,
            trigger: "owner",
          }).pipe(
            Effect.catchTag("PhysicalDeviceConflictError", () =>
              Effect.fail(
                new DeviceAlreadyArchivedError({
                  deviceId: path.deviceId,
                  state: "archived_restorable",
                }),
              ),
            ),
          );
          return {
            deviceId: path.deviceId,
            state: "archived_restorable" as const,
            snapshotId: null,
            retentionExpiresAt: null,
          };
        }
        yield* fetchDevice(path.deviceId, currentUser.orgId);
        yield* archiveDevice(path.deviceId, payload.approvalId);
        // Archiving a device directly (not via offboarding) must also kill
        // any live terminal/SSH session on it, not just block new ones — same requirement
        // `domain/offboarding/offboardPerson.ts`'s own archive step now honors.
        const tunnelRelay = yield* TunnelRelay;
        yield* tunnelRelay.terminateSessionsForDevice({
          orgId: currentUser.orgId,
          deviceId: path.deviceId,
          reason: "policy_terminated",
        });
        const snapshot = yield* fetchLatestSnapshotForDevice(path.deviceId, "archive");
        return {
          deviceId: path.deviceId,
          state: "archived_restorable" as const,
          snapshotId: snapshot.id,
          retentionExpiresAt: snapshot.expiresAt.toISOString(),
        };
      }).pipe(
        // `ProvisioningError`/`ArchiveDbError`/`TunnelError` are our own infra breaking, not a
        // meaningful outcome for an API caller — only `DeviceNotFoundError` (declared
        // via `.addError` in ../routes/archive.ts) is a real 4xx here. A `TunnelError` here
        // would be unusual (the device we just successfully archived has no sessions to
        // fail to terminate, in the common case), not a condition the caller could act on
        // differently than any other infra failure.
        Effect.catchTags({
          ProvisioningError: (e) => Effect.die(e),
          ArchiveDbError: (e) => Effect.die(e),
          TunnelError: (e) => Effect.die(e),
        }),
      ),
    )
    .handle("restoreSnapshot", ({ path, payload }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        // Same scoped-fetch-then-act pattern as `archiveDevice` above —
        // `restoreSnapshot`'s own signature doesn't take an `orgId`.
        const snapshot = yield* authorizeSnapshot(currentUser, path.snapshotId);
        const source = yield* fetchDevice(snapshot.deviceId, currentUser.orgId);
        // A snapshot's data goes back to the person it came from, never to anyone else. With no
        // owner (the person was offboarded) it goes nowhere new: the archive keeps it.
        if (source.ownerPersonId === null) {
          return yield* restoreRefused(
            "This device has no owner, so its snapshot cannot be restored to anyone.",
          );
        }
        if (!isAdmin(currentUser) && source.ownerPersonId !== currentUser.personId) {
          return yield* restoreRefused("Only the device's owner or an admin can restore it.");
        }
        if (
          payload.target.kind === "new_device" &&
          payload.target.ownerPersonId !== source.ownerPersonId
        ) {
          return yield* restoreRefused(
            "A snapshot can only be restored to its own owner, not to a different person.",
          );
        }
        if (payload.target.kind === "existing_device" && payload.target.deviceId !== source.id) {
          if ((yield* deviceKindOf(payload.target.deviceId, currentUser.orgId)) === "physical") {
            return yield* Effect.fail(physicalDeviceNotSupported("Restoring a snapshot"));
          }
          const target = yield* fetchDevice(payload.target.deviceId, currentUser.orgId);
          if (target.ownerPersonId !== source.ownerPersonId) {
            return yield* restoreRefused(
              "A snapshot can only be restored onto a device with the same owner.",
            );
          }
        }
        return yield* restoreSnapshot({
          snapshotId: path.snapshotId,
          mode: payload.mode,
          // Mapped field by field rather than passed through: the wire schema's optional
          // properties are `T | undefined`, and the domain's are genuinely absent. Under
          // `exactOptionalPropertyTypes` those are different types, and spreading an
          // explicit `undefined` into the union would defeat the point of modelling it as
          // one.
          target:
            payload.target.kind === "new_device"
              ? {
                  kind: "new_device" as const,
                  ownerPersonId: payload.target.ownerPersonId,
                  ...(payload.target.name === undefined ? {} : { name: payload.target.name }),
                }
              : {
                  kind: "existing_device" as const,
                  deviceId: payload.target.deviceId,
                  ...(payload.target.confirmDestroysData === undefined
                    ? {}
                    : { confirmDestroysData: payload.target.confirmDestroysData }),
                },
          requestedByPersonId: currentUser.personId,
          reason: payload.reason,
          confirmSecretBindings: payload.confirmSecretBindings,
        });
      }).pipe(
        Effect.catchTags({
          ArchiveDbError: (e) => Effect.die(e),
          ApprovalRequestFailedError: (e) => Effect.die(e),
        }),
      ),
    )
    .handle("resumeRestore", ({ path }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        if (!isAdmin(currentUser)) {
          // Only the person who asked for the restore (or an admin) resumes it.
          const approvalService = yield* ApprovalService;
          const approval = yield* approvalService
            .status(path.approvalId, currentUser.orgId)
            .pipe(Effect.catchTag("ApprovalError", () => Effect.succeed(null)));
          if (approval?.requestedByPersonId !== currentUser.personId) {
            return yield* Effect.fail(new DeviceNotVisibleError({ deviceId: path.approvalId }));
          }
        }
        // `resumeRestore` scopes its own approval lookup to `orgId` — a
        // foreign or non-restore approval id comes back as
        // `InvalidRestoreApprovalError`, the same non-leaking shape used
        // everywhere else.
        return yield* resumeRestore(path.approvalId, currentUser.orgId);
      }).pipe(Effect.catchTag("ArchiveDbError", (e) => Effect.die(e))),
    )
    .handle("setLegalHold", ({ path, payload }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        yield* requireAdminUser(currentUser, "Only an admin can set or clear a legal hold.");
        return yield* setLegalHold(path.snapshotId, currentUser.orgId, payload.reason);
      }).pipe(
        Effect.catchTag("ArchiveDbError", (e) => Effect.die(e)),
        Effect.map(toLegalHoldResponse),
      ),
    )
    .handle("clearLegalHold", ({ path, payload }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        yield* requireAdminUser(currentUser, "Only an admin can set or clear a legal hold.");
        return yield* clearLegalHold(path.snapshotId, currentUser.orgId, payload.reason);
      }).pipe(
        Effect.catchTag("ArchiveDbError", (e) => Effect.die(e)),
        Effect.map(toLegalHoldResponse),
      ),
    )
    .handle("listSnapshots", ({ urlParams }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        return yield* listSnapshotsByOrg({
          orgId: currentUser.orgId,
          ownerPersonId: ownOnlyFilter(currentUser),
          cursor: urlParams.cursor,
          limit: urlParams.limit,
        });
      }).pipe(
        Effect.catchTag("ArchiveDbError", (e) => Effect.die(e)),
        Effect.map((result) => ({
          items: result.items.map(toSnapshotView),
          pageInfo: { nextCursor: result.nextCursor, hasMore: result.hasMore },
        })),
      ),
    )
    .handle("getSnapshot", ({ path }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        return yield* authorizeSnapshot(currentUser, path.snapshotId);
      }).pipe(
        Effect.catchTag("ArchiveDbError", (e) => Effect.die(e)),
        Effect.map(toSnapshotView),
      ),
    )
    .handle("getSnapshotCostEstimate", ({ path }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        return yield* authorizeSnapshot(currentUser, path.snapshotId);
      }).pipe(
        Effect.catchTag("ArchiveDbError", (e) => Effect.die(e)),
        Effect.map((snapshot) => ({
          snapshotId: snapshot.id,
          estimatedCostUsd: estimateSnapshotCost(snapshot),
          currency: "USD" as const,
          disclaimer: COST_ESTIMATE_DISCLAIMER,
        })),
      ),
    )
    .handle("takeSnapshot", ({ path, payload }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        // The tenancy gate, same as every other device-scoped action here:
        // `createSnapshot`'s own signature is load-bearing and takes no orgId.
        yield* authorizeDevice(currentUser, path.deviceId, "snapshot");
        yield* fetchDevice(path.deviceId, currentUser.orgId);
        const snapshot = yield* createSnapshot(path.deviceId, "manual", undefined, undefined, {
          scope: payload.scope ?? "shallow",
          // Never true. See the route's own comment: stopping a running device to take
          // a snapshot someone asked for is a worse surprise than a crash-consistent copy.
          quiesce: false,
        });
        return {
          snapshotId: snapshot.id,
          deviceId: snapshot.deviceId,
          scope: snapshot.scope,
          capturedDiskCount: snapshot.capturedDisks.length,
          sizeBytes: snapshot.sizeBytes,
          usedBytes: snapshot.usedBytes,
          expiresAt: snapshot.expiresAt.toISOString(),
        };
      }).pipe(
        Effect.catchTag("ArchiveDbError", (e) => Effect.die(e)),
        Effect.catchTag("ProvisioningError", (e) => Effect.die(e)),
      ),
    )
    .handle("openInspection", ({ path }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        const opened = yield* openInspection({
          snapshotId: path.snapshotId,
          orgId: currentUser.orgId,
          personId: currentUser.personId,
        });
        return { ...opened, expiresAt: opened.expiresAt.toISOString() };
      }).pipe(Effect.catchTag("ArchiveDbError", (e) => Effect.die(e))),
    )
    .handle("closeInspection", ({ path }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        yield* closeInspection({
          sessionId: path.sessionId,
          orgId: currentUser.orgId,
          actor: { actorType: "person", actorId: currentUser.personId },
          reason: "person_ended",
        });
        // Closing a session that was already closed, or never existed for this caller,
        // reports success: the caller wanted it not open, and it is not open. A 404 here
        // would make a browser tab closing twice look like a failure.
        return { ok: true as const };
      }).pipe(Effect.catchTag("ArchiveDbError", (e) => Effect.die(e))),
    )
    .handle("inspectionList", ({ path, urlParams }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        const filesystem = yield* inspectionFilesystem({
          sessionId: path.sessionId,
          orgId: currentUser.orgId,
          personId: currentUser.personId,
        });
        return yield* Effect.promise(() => filesystem.list(urlParams.path));
      }).pipe(
        Effect.catchTag("ArchiveDbError", (e) => Effect.die(e)),
        // A provider failure is ours, not the caller's: the grant could not be taken or
        // the image could not be opened. Died on rather than wired as a reason code,
        // same as every other infrastructure failure in this group.
        Effect.catchTag("ProvisioningError", (e) => Effect.die(e)),
      ),
    )
    .handle("inspectionDownload", ({ path, urlParams }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        const filesystem = yield* inspectionFilesystem({
          sessionId: path.sessionId,
          orgId: currentUser.orgId,
          personId: currentUser.personId,
        });
        const { result, bytes } = yield* Effect.promise(() => filesystem.download(urlParams.path));
        if (!result.ok || !bytes) {
          return yield* Effect.fail(
            new InspectionFileUnreadableError({
              path: urlParams.path,
              reason: result.ok ? "io_error" : result.reason,
            }),
          );
        }
        return bytes;
      }).pipe(
        Effect.catchTag("ArchiveDbError", (e) => Effect.die(e)),
        Effect.catchTag("ProvisioningError", (e) => Effect.die(e)),
      ),
    )
    .handle("inspectionRead", ({ path, urlParams }) =>
      Effect.gen(function* () {
        const currentUser = yield* CurrentUserTag;
        const filesystem = yield* inspectionFilesystem({
          sessionId: path.sessionId,
          orgId: currentUser.orgId,
          personId: currentUser.personId,
        });
        return yield* Effect.promise(() => filesystem.read(urlParams.path));
      }).pipe(
        Effect.catchTag("ArchiveDbError", (e) => Effect.die(e)),
        Effect.catchTag("ProvisioningError", (e) => Effect.die(e)),
      ),
    ),
);
