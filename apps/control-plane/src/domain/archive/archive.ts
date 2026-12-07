import { approvals, devices } from "@cloudable/schema";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { ulid } from "ulid";
import { Db } from "../../db/layer";
import { EventBus, type EventBusError } from "../../services/EventBus";
import { ProvisioningServiceTag } from "../../services/ProvisioningService";
import { ArchiveDbError, DeviceAlreadyArchivedError } from "./errors";
import { SYSTEM_ACTOR, makeEnvelope } from "./events";
import { type DeviceRow, dbTry, fetchDevice } from "./queries";
import { createSnapshot } from "./snapshot";

const publishOrDie = <A>(
  effect: Effect.Effect<A, EventBusError>,
): Effect.Effect<A, ArchiveDbError> =>
  effect.pipe(
    Effect.mapError(
      (cause) => new ArchiveDbError({ reason: `event_publish_failed: ${cause.reason}` }),
    ),
  );

/** Best-effort actor attribution: if the caller already has an `approvalId` (e.g. an
 * offboarding flow that obtained approval before calling archive), attribute the
 * `device.archived` event to whoever requested that approval — but only when that
 * approval genuinely belongs to this device's org and was actually approved. Anything
 * else (a lookup failure, an unknown id, a pending/rejected/cross-org approval) falls
 * back to the `"system"` actor rather than either failing the archive or misattributing
 * it to someone who never approved this specific action. */
const resolveArchiveActor = (approvalId: string | undefined, device: DeviceRow) =>
  Effect.gen(function* () {
    if (!approvalId) return SYSTEM_ACTOR;
    const db = yield* Db;
    const rows = yield* dbTry(
      () => db.select().from(approvals).where(eq(approvals.id, approvalId)).limit(1),
      "fetch_approval_for_archive_actor",
    ).pipe(Effect.orElseSucceed(() => [] as (typeof approvals.$inferSelect)[]));
    const approval = rows[0];
    const isUsable = approval && approval.orgId === device.orgId && approval.status === "approved";
    return isUsable
      ? { actorType: "person" as const, actorId: approval.requestedByPersonId }
      : SYSTEM_ACTOR;
  });

/**
 * Archives a device: calls `ProvisioningService.archive()` for the actual
 * device-side archive action, moves `devices.state` to `"archived_restorable"` with
 * `archivedAt` set, takes a final snapshot (`createSnapshot(deviceId, "archive")`),
 * and emits `device.archived` with `{snapshotId, retentionExpiresAt}`.
 *
 * `approvalId` is optional and passed through, not requested here — archiving a device
 * directly is not itself on the approval-consumer list (offboarding is; the approval-gated
 * offboarding flow builds on top of this primitive and passes the approval id it already
 * obtained).
 *
 * Signature is exact and load-bearing — callers depend on it directly. Do not add
 * required parameters.
 *
 * Archiving is a one-way transition (live -> archived): a device already in
 * `"archived_restorable"` or `"archived_expired"` fails with `DeviceAlreadyArchivedError`
 * rather than being archived a second time (which would duplicate the snapshot and the
 * `device.archived` event for one logical action).
 */
export const archiveDevice = (deviceId: string, approvalId?: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const provisioning = yield* ProvisioningServiceTag;
    const eventBus = yield* EventBus;

    const device = yield* fetchDevice(deviceId);
    if (device.state === "archived_restorable" || device.state === "archived_expired") {
      return yield* Effect.fail(
        new DeviceAlreadyArchivedError({ deviceId, state: device.state }),
      );
    }

    const correlationId = ulid();

    // SNAPSHOT FIRST, THEN TEAR DOWN. This used to run the other way around: the
    // adapter's own `archive()` deallocated, copied the disks inline, discarded the
    // results, and deleted everything — and only then was a row written, stamped with a
    // hardcoded size and naming nothing. `createSnapshot` now does the copying through
    // the provisioning port and records the ids it gets back.
    //
    // The ordering is the safe one either way round it fails: a snapshot followed by a
    // failed teardown leaves a copy and a live device, which reconcile can finish. The
    // reverse leaves a deleted device and no copy, which nothing can undo.
    //
    // `quiesce: true` because an archived device can be stopped first — that is what
    // makes this copy clean rather than crash-consistent. Scope is always "full" here:
    // the device is going away, so there is no later chance to capture the OS disk.
    const snapshot = yield* createSnapshot(deviceId, "archive", correlationId, device, {
      scope: "full",
      quiesce: true,
    });

    // A device whose backing infra is already gone (container manually removed,
    // or `create()` never actually finished — e.g. still stuck in "provisioning")
    // has nothing left to tear down: the archive's goal state at the infra layer
    // ("no live infra for this device") already holds. Treat only that specific
    // reason as a no-op; any other `ProvisioningError` (docker/cloud API genuinely
    // unreachable, etc.) still fails through to the HTTP layer's `Effect.die`.
    yield* provisioning
      .archive(deviceId, device.provider, device.externalResourceId)
      .pipe(
        Effect.catchTag("ProvisioningError", (error) =>
          error.reason === "not_found" ? Effect.void : Effect.fail(error),
        ),
      );

    const now = new Date();
    yield* dbTry(
      () =>
        db
          .update(devices)
          .set({ state: "archived_restorable", archivedAt: now })
          .where(eq(devices.id, deviceId)),
      "update_device_archived",
    );
    const actor = yield* resolveArchiveActor(approvalId, device);

    yield* publishOrDie(
      eventBus.publish([
        {
          ...makeEnvelope({ orgId: device.orgId, deviceId, correlationId, ...actor }),
          type: "device.archived",
          payload: {
            snapshotId: snapshot.id,
            retentionExpiresAt: snapshot.expiresAt.toISOString(),
          },
        },
      ]),
    );
  });
