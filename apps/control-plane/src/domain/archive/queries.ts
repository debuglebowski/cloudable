import { cloudDevices, devices, restoreRequests, snapshots } from "@cloudable/schema";
import { and, desc, eq, inArray, lt, or } from "drizzle-orm";
import { Effect } from "effect";
import { Db } from "../../db/layer";
import { type CloudDeviceRow, cloudDeviceColumns, cloudDeviceJoin } from "../device/cloud-device";
import type { RestoreMode } from "./approval-escalation";
import { ArchiveDbError, DeviceNotFoundError, SnapshotNotFoundError } from "./errors";
import type { SnapshotRow } from "./snapshot";

/** Archive, snapshots and restore copy a VM's disks, so they act on cloud devices only. */
export type DeviceRow = CloudDeviceRow;

/** Wraps a raw Drizzle call, translating any thrown/rejected error into `ArchiveDbError`
 * rather than letting the driver's own error type leak into the domain's error channel. */
export const dbTry = <A>(
  thunk: () => Promise<A>,
  reason: string,
): Effect.Effect<A, ArchiveDbError> =>
  Effect.tryPromise({
    try: thunk,
    catch: (cause) =>
      new ArchiveDbError({
        reason: `${reason}: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });

// `orgId` is optional and, when passed, scopes the lookup to that org — a
// device belonging to a DIFFERENT org resolves to the same
// `DeviceNotFoundError` as one that doesn't exist, same reasoning as
// `DeviceService.fetchDevice`. Optional (not required) because
// `restore.ts`'s `restoreSnapshot()` calls this internally with a
// signature that's "exact and load-bearing" (see that file) and doesn't
// itself take an `orgId` — only the HTTP-facing callers in
// `http/handlers/archive.ts` pass one.
export const fetchDevice = (deviceId: string, orgId?: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* dbTry(
      () =>
        db
          .select(cloudDeviceColumns)
          .from(devices)
          .innerJoin(cloudDevices, cloudDeviceJoin)
          .where(eq(devices.id, deviceId))
          .limit(1),
      "fetch_device",
    );
    const device = rows[0];
    if (!device || (orgId !== undefined && device.orgId !== orgId)) {
      return yield* Effect.fail(new DeviceNotFoundError({ deviceId }));
    }
    return device;
  });

// Same optional-`orgId` reasoning as `fetchDevice` above.
export const fetchSnapshot = (snapshotId: string, orgId?: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* dbTry(
      () => db.select().from(snapshots).where(eq(snapshots.id, snapshotId)).limit(1),
      "fetch_snapshot",
    );
    const snapshot = rows[0];
    if (!snapshot || (orgId !== undefined && snapshot.orgId !== orgId)) {
      return yield* Effect.fail(new SnapshotNotFoundError({ snapshotId }));
    }
    return snapshot;
  });

/** The most recently created snapshot of `deviceId` for a given trigger — used by the
 * HTTP layer to report the snapshot `archiveDevice` just created, since that function's
 * own return type is `void` (see `archive.ts`). */
export const fetchLatestSnapshotForDevice = (
  deviceId: string,
  trigger: (typeof snapshots.$inferSelect)["trigger"],
) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* dbTry(
      () =>
        db
          .select()
          .from(snapshots)
          .where(and(eq(snapshots.deviceId, deviceId), eq(snapshots.trigger, trigger)))
          .orderBy(desc(snapshots.createdAt))
          .limit(1),
      "fetch_latest_snapshot_for_device",
    );
    const snapshot = rows[0];
    if (!snapshot)
      return yield* Effect.fail(
        new ArchiveDbError({ reason: `no_${trigger}_snapshot_found_for_device` }),
      );
    return snapshot;
  });

export interface ListSnapshotsParams {
  orgId: string;
  /** Only snapshots of devices this person owns. Omitted lists the whole org (admins). */
  ownerPersonId?: string | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}

export interface ListSnapshotsResult {
  items: SnapshotRow[];
  nextCursor: string | null;
  hasMore: boolean;
}

interface SnapshotCursor {
  createdAt: Date;
  id: string;
}

const encodeSnapshotCursor = (row: Pick<SnapshotRow, "createdAt" | "id">): string =>
  Buffer.from(`${row.createdAt.toISOString()}|${row.id}`, "utf8").toString("base64url");

const decodeSnapshotCursor = (cursor: string): SnapshotCursor | null => {
  try {
    const [iso, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
    if (!iso || !id) return null;
    const createdAt = new Date(iso);
    if (Number.isNaN(createdAt.getTime())) return null;
    return { createdAt, id };
  } catch {
    return null;
  }
};

/**
 * Org-scoped, cursor-paginated snapshot list — backs the Archive page
 * ("Archive is separate from Devices... governs retention"), which
 * needs to render every snapshot for an org, not just one by id. Same
 * `createdAt`+`id` composite-cursor pattern as `ApprovalService.list`.
 */
export const listSnapshotsByOrg = (
  params: ListSnapshotsParams,
): Effect.Effect<ListSnapshotsResult, ArchiveDbError, Db> =>
  Effect.gen(function* () {
    const db = yield* Db;
    const limit = Math.min(Math.max(params.limit ?? 25, 1), 100);
    const cursor = params.cursor ? decodeSnapshotCursor(params.cursor) : null;

    const conditions = [eq(snapshots.orgId, params.orgId)];
    // A member's list holds snapshots of the devices they own now, nothing else.
    if (params.ownerPersonId !== undefined) {
      conditions.push(
        inArray(
          snapshots.deviceId,
          db
            .select({ id: devices.id })
            .from(devices)
            .where(eq(devices.ownerPersonId, params.ownerPersonId)),
        ),
      );
    }
    if (cursor) {
      const cursorCondition = or(
        lt(snapshots.createdAt, cursor.createdAt),
        and(eq(snapshots.createdAt, cursor.createdAt), lt(snapshots.id, cursor.id)),
      );
      if (cursorCondition) conditions.push(cursorCondition);
    }

    const rows = yield* dbTry(
      () =>
        db
          .select()
          .from(snapshots)
          .where(and(...conditions))
          .orderBy(desc(snapshots.createdAt), desc(snapshots.id))
          .limit(limit + 1),
      "list_snapshots_by_org",
    );

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    const nextCursor = hasMore && last ? encodeSnapshotCursor(last) : null;

    return { items: page, nextCursor, hasMore };
  });

export interface RestoreRequestInput {
  approvalId: string;
  snapshotId: string;
  targetKind: "new_device" | "existing_device";
  /** Null for a pending new-device restore — the device is not created until the
   * restore that creates it has been approved. Filled in on resume. */
  targetDeviceId: string | null;
  ownerPersonId: string | null;
  newDeviceName: string | null;
  confirmDestroysData: boolean;
  mode: RestoreMode;
  confirmSecretBindings: boolean;
  requestedByPersonId: string;
  reason: string;
}

export type RestoreRequestRow = typeof restoreRequests.$inferSelect;

/** Persists a restore's parameters once its approval goes `"pending"` — see
 * `restoreRequests`'s own doc comment for why the approval alone can't carry
 * `snapshotId`/`mode`/`confirmSecretBindings`. Never called for an approval that
 * resolves immediately (nothing to resume). */
export const saveRestoreRequest = (
  input: RestoreRequestInput,
): Effect.Effect<void, ArchiveDbError, Db> =>
  Effect.gen(function* () {
    const db = yield* Db;
    yield* dbTry(() => db.insert(restoreRequests).values(input), "save_restore_request");
  });

export const findRestoreRequest = (
  approvalId: string,
): Effect.Effect<RestoreRequestRow | null, ArchiveDbError, Db> =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* dbTry(
      () =>
        db
          .select()
          .from(restoreRequests)
          .where(eq(restoreRequests.approvalId, approvalId))
          .limit(1),
      "find_restore_request",
    );
    return rows[0] ?? null;
  });

/** Idempotency guard for `resumeRestore` — set once `snapshot.restored` has actually
 * been published for this request, so a repeated `sync` call finds `completedAt`
 * already set and returns the prior result instead of publishing a second event. */
/** `restoredDeviceId` is recorded alongside the completion because a new-device restore
 * did not know its target when the request was saved — without it the row would never say
 * what the restore actually landed on. */
export const markRestoreRequestCompleted = (
  approvalId: string,
  restoredDeviceId?: string,
): Effect.Effect<void, ArchiveDbError, Db> =>
  Effect.gen(function* () {
    const db = yield* Db;
    yield* dbTry(
      () =>
        db
          .update(restoreRequests)
          .set({
            completedAt: new Date(),
            ...(restoredDeviceId === undefined ? {} : { targetDeviceId: restoredDeviceId }),
          })
          .where(eq(restoreRequests.approvalId, approvalId)),
      "mark_restore_request_completed",
    );
  });
