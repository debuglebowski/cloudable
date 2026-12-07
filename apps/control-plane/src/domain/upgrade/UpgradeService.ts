import { cloudDevices, devices, upgradeAttempts } from "@cloudable/schema";
import { desc, eq } from "drizzle-orm";
import { Effect } from "effect";
import { ulid } from "ulid";
import { Db } from "../../db/layer";
import { EventBus } from "../../services/EventBus";
import { ProvisioningServiceTag } from "../../services/ProvisioningService";
import type { ProvisioningError, SnapshotScope } from "../../services/ProvisioningService";
import type { ArchiveDbError, DeviceNotFoundError } from "../archive/errors";
import { createSnapshot } from "../archive/snapshot";
import { cloudDeviceColumns, cloudDeviceJoin } from "../device/cloud-device";
import { readMalwareProtection } from "../organisation/malware-protection";
import { computeNextEligibleAt } from "./backoff";
import { restoreSnapshot } from "./snapshot-port";
import { UpgradeError, type UpgradeOutcome, type UpgradeResult, driftViewUrl } from "./types";

/**
 * Transactional OS upgrade: reimage, remount the persistent volume, reinstall
 * declared packages. One button:
 *
 *   1. snapshot   — `createSnapshot(deviceId, "upgrade")` (unit 15's real implementation,
 *                    `../archive/snapshot.ts` — `restoreSnapshot` below is still unit 18's own
 *                    stub at `./snapshot-port.ts`: unit 15's real `restoreSnapshot` is
 *                    person-initiated and approval-gated, which doesn't fit a system-triggered
 *                    rollback happening as part of this same transaction; reconciling that is a
 *                    real design question, not a mechanical rewire, left open for a follow-up.)
 *   2. apply      — `ProvisioningService.reimage(...)`
 *   3. verify     — `ProvisioningService.reconcile(...)`; anything other than
 *                    `state: "running"` is treated as a verification failure.
 *                    The port (bootstrap-defined) only ever reports a status,
 *                    not a rich drift payload, so "state !== running" is the
 *                    acceptable-mismatch threshold this unit implements
 *                    against — documented here since it's a deliberate
 *                    reading of a constrained interface, not the only
 *                    possible one.
 *   4. on success — update `cloud_devices.image`, emit `device.reimaged`.
 *      on failure — restore the pre-upgrade snapshot; `cloud_devices.image` is
 *                    left untouched either way.
 *
 * Every attempt — success or any failure — records a row in
 * `upgrade_attempts` and pushes `nextEligibleAt` forward by a full backoff
 * interval (see `./backoff.ts`), so a persistently failing device backs off
 * instead of being retried every cycle. `isEligibleForUpgrade` is how a
 * future caller (e.g. a scheduler) checks that clock before calling
 * `upgradeDevice` again; `upgradeDevice` itself also enforces it.
 */

const UPGRADE_ACTOR_ID = "control-plane:upgrade";

/**
 * A safe, human-readable description of a `createSnapshot` failure for the
 * `failureReason` field — `ArchiveDbError` and `DeviceNotFoundError` don't
 * share a common shape (`.reason` vs `.deviceId`), so this reads whichever
 * field is actually present rather than relying on `instanceof`/`_tag`
 * narrowing on `Schema.TaggedError` classes, which doesn't reliably narrow
 * a union through TS's control-flow analysis in this codebase's setup.
 */
const describeSnapshotFailure = (
  error: ArchiveDbError | DeviceNotFoundError | ProvisioningError,
): string => {
  const withReason = error as Partial<ArchiveDbError>;
  if (typeof withReason.reason === "string") return withReason.reason;
  const withDeviceId = error as Partial<DeviceNotFoundError>;
  return `device ${withDeviceId.deviceId ?? "unknown"} not found`;
};

interface LatestAttempt {
  consecutiveFailures: number;
  nextEligibleAt: Date;
}

const fetchLatestAttempt = (
  deviceId: string,
): Effect.Effect<LatestAttempt | undefined, UpgradeError, Db> =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* Effect.tryPromise({
      try: () =>
        db
          .select({
            consecutiveFailures: upgradeAttempts.consecutiveFailures,
            nextEligibleAt: upgradeAttempts.nextEligibleAt,
          })
          .from(upgradeAttempts)
          .where(eq(upgradeAttempts.deviceId, deviceId))
          .orderBy(desc(upgradeAttempts.attemptedAt))
          .limit(1),
      catch: (cause) => new UpgradeError({ reason: "db_error", cause }),
    });
    return rows[0];
  });

/** Whether `deviceId` may be upgraded right now, per the backoff clock left by its most recent attempt (if any). */
export const isEligibleForUpgrade = (deviceId: string): Effect.Effect<boolean, UpgradeError, Db> =>
  Effect.gen(function* () {
    const latest = yield* fetchLatestAttempt(deviceId);
    if (!latest) return true;
    return Date.now() >= latest.nextEligibleAt.getTime();
  });

/**
 * `cloud_devices.image` and the `upgrade_attempts` row that records the success
 * must land atomically — otherwise a crash between the two would leave the
 * image changed with no ledger entry, and `isEligibleForUpgrade` would
 * (wrongly) report the device as never having been attempted. The
 * `device.reimaged` event is deliberately published AFTER this commits,
 * not inside it: `EventBus` resolves its own `Db` handle rather than
 * accepting a transaction, so it can't participate in the same transaction
 * without changing that shared service's interface. Ordering it after means
 * the (already rare) failure mode is "a real change is audited a moment
 * late", not "an event claims a change that never happened."
 */
const applySuccessAtomically = (params: {
  orgId: string;
  deviceId: string;
  previousImage: string;
  targetImage: string;
  previousConsecutiveFailures: number;
  now: Date;
  preUpgradeSnapshotId: string;
}): Effect.Effect<{ id: string; nextEligibleAt: Date }, UpgradeError, Db> =>
  Effect.gen(function* () {
    const db = yield* Db;
    const { consecutiveFailures, nextEligibleAt, intervalMs } = computeNextEligibleAt(params.now, {
      outcome: "success",
      previousConsecutiveFailures: params.previousConsecutiveFailures,
    });

    const row = yield* Effect.tryPromise({
      try: () =>
        db.transaction(async (tx) => {
          await tx
            .update(cloudDevices)
            .set({ image: params.targetImage })
            .where(eq(cloudDevices.deviceId, params.deviceId));
          await tx
            .update(devices)
            .set({ lastVerifiedAt: params.now })
            .where(eq(devices.id, params.deviceId));

          const [inserted] = await tx
            .insert(upgradeAttempts)
            .values({
              orgId: params.orgId,
              deviceId: params.deviceId,
              previousImage: params.previousImage,
              targetImage: params.targetImage,
              outcome: "success",
              preUpgradeSnapshotId: params.preUpgradeSnapshotId,
              consecutiveFailures,
              backoffMs: intervalMs,
              attemptedAt: params.now,
              nextEligibleAt,
            })
            .returning({ id: upgradeAttempts.id });

          if (!inserted) {
            throw new Error("insert returned no row");
          }
          return inserted;
        }),
      catch: (cause) => new UpgradeError({ reason: "db_error", cause }),
    });

    return { id: row.id, nextEligibleAt };
  });

interface RecordAttemptParams {
  orgId: string;
  deviceId: string;
  previousImage: string;
  targetImage: string;
  outcome: UpgradeOutcome;
  previousConsecutiveFailures: number;
  now: Date;
  preUpgradeSnapshotId?: string | null;
  restoredSnapshotId?: string | null;
  detail?: string | null;
}

const recordAttempt = (
  params: RecordAttemptParams,
): Effect.Effect<{ id: string; nextEligibleAt: Date }, UpgradeError, Db> =>
  Effect.gen(function* () {
    const db = yield* Db;
    const { consecutiveFailures, nextEligibleAt, intervalMs } = computeNextEligibleAt(params.now, {
      outcome: params.outcome === "success" ? "success" : "failure",
      previousConsecutiveFailures: params.previousConsecutiveFailures,
    });

    const rows = yield* Effect.tryPromise({
      try: () =>
        db
          .insert(upgradeAttempts)
          .values({
            orgId: params.orgId,
            deviceId: params.deviceId,
            previousImage: params.previousImage,
            targetImage: params.targetImage,
            outcome: params.outcome,
            preUpgradeSnapshotId: params.preUpgradeSnapshotId ?? null,
            restoredSnapshotId: params.restoredSnapshotId ?? null,
            consecutiveFailures,
            backoffMs: intervalMs,
            detail: params.detail ?? null,
            attemptedAt: params.now,
            nextEligibleAt,
          })
          .returning({ id: upgradeAttempts.id }),
      catch: (cause) => new UpgradeError({ reason: "db_error", cause }),
    });

    const row = rows[0];
    if (!row) {
      return yield* Effect.fail(
        new UpgradeError({ reason: "db_error", cause: "insert returned no row" }),
      );
    }
    return { id: row.id, nextEligibleAt };
  });

export const upgradeDevice = (
  deviceId: string,
  targetImage: string,
  scope: SnapshotScope = "full",
  /** The person who asked. Their id goes on the events; omitted, the actor is the system. */
  actorPersonId?: string,
): Effect.Effect<UpgradeResult, UpgradeError, Db | EventBus | ProvisioningServiceTag> =>
  Effect.gen(function* () {
    const actor =
      actorPersonId !== undefined
        ? { actorType: "person" as const, actorId: actorPersonId }
        : { actorType: "system" as const, actorId: UPGRADE_ACTOR_ID };
    const db = yield* Db;
    const eventBus = yield* EventBus;
    const provisioning = yield* ProvisioningServiceTag;

    const deviceRows = yield* Effect.tryPromise({
      try: () =>
        db
          .select(cloudDeviceColumns)
          .from(devices)
          .innerJoin(cloudDevices, cloudDeviceJoin)
          .where(eq(devices.id, deviceId))
          .limit(1),
      catch: (cause) => new UpgradeError({ reason: "db_error", cause }),
    });
    const device = deviceRows[0];
    if (!device) {
      return yield* Effect.fail(new UpgradeError({ reason: "device_not_found", cause: deviceId }));
    }
    if (device.state === "stopped") {
      return yield* Effect.fail(new UpgradeError({ reason: "device_stopped", cause: deviceId }));
    }

    // KNOWN LIMITATION: this is a read of the latest attempt, not a lock —
    // two concurrent `upgradeDevice` calls for the SAME device (a retried
    // request racing the original, or a future scheduler firing alongside a
    // manual trigger) can both read "eligible" before either has inserted
    // its own attempt row, and both proceed. Closing this fully needs either
    // a per-device advisory lock (tricky to get right against a pooled
    // connection — the lock and its release must land on the same physical
    // connection) or a per-device job queue upstream of this function.
    // Out of scope for this unit; flagged for whichever unit builds the
    // scheduler that becomes the primary caller.
    const latestAttempt = yield* fetchLatestAttempt(deviceId);
    const now = new Date();
    if (latestAttempt && now.getTime() < latestAttempt.nextEligibleAt.getTime()) {
      return yield* Effect.fail(
        new UpgradeError({ reason: "not_eligible", nextEligibleAt: latestAttempt.nextEligibleAt }),
      );
    }
    const previousConsecutiveFailures = latestAttempt?.consecutiveFailures ?? 0;

    const previousImage = device.image;
    const orgId = device.orgId;
    const correlationId = ulid();

    // --- 1. snapshot -----------------------------------------------------
    // `quiesce: false` — the device has to stay up until `reimage` replaces it, so this
    // copy is crash-consistent rather than quiesced. `scope` decides whether the OS disk
    // is copied alongside the persistent one; "full" is the default because it is what
    // makes an upgrade undoable, and it is the caller's call, not this function's.
    //
    // A provider failure here now ABORTS the upgrade rather than sailing past it. That
    // is the point of the whole change: a pre-upgrade snapshot that did not happen must
    // never be followed by a reimage that deletes the OS disk.
    const snapshotOutcome = yield* Effect.either(
      createSnapshot(deviceId, "upgrade", undefined, undefined, { scope, quiesce: false }),
    );
    if (snapshotOutcome._tag === "Left") {
      const attempt = yield* recordAttempt({
        orgId,
        deviceId,
        previousImage,
        targetImage,
        outcome: "aborted",
        previousConsecutiveFailures,
        now,
        preUpgradeSnapshotId: null,
        detail: `pre-upgrade snapshot failed: ${describeSnapshotFailure(snapshotOutcome.left)}`,
      });
      return {
        outcome: "aborted",
        deviceId,
        attemptId: attempt.id,
        previousImage,
        currentImage: previousImage,
        targetImage,
        snapshotId: null,
        nextEligibleAt: attempt.nextEligibleAt,
        driftUrl: driftViewUrl(deviceId),
        failureReason: `pre-upgrade snapshot failed: ${describeSnapshotFailure(snapshotOutcome.left)}`,
      } satisfies UpgradeResult;
    }
    const snapshot = snapshotOutcome.right;

    // --- 2. apply (reimage) -----------------------------------------------
    const malwareProtection = yield* readMalwareProtection(orgId);
    const reimageOutcome = yield* Effect.either(
      provisioning.reimage({
        deviceId,
        orgId,
        provider: device.provider,
        region: device.region,
        sizeSku: device.sizeSku,
        targetImage,
        malwareProtection,
        externalId: device.externalResourceId,
      }),
    );

    // --- 3. verify declared state ------------------------------------------
    let failureReason: string | undefined;
    if (reimageOutcome._tag === "Left") {
      failureReason = `reimage failed: ${reimageOutcome.left.reason}`;
    } else {
      const reconcileOutcome = yield* Effect.either(
        provisioning.reconcile(deviceId, device.provider, device.externalResourceId),
      );
      if (reconcileOutcome._tag === "Left") {
        failureReason = `verification call failed: ${reconcileOutcome.left.reason}`;
      } else if (reconcileOutcome.right.state !== "running") {
        failureReason = `verification failed: reconcile reported state "${reconcileOutcome.right.state}" (expected "running")`;
      }
    }

    if (!failureReason) {
      // --- success ---------------------------------------------------------
      // `cloud_devices.image` and the attempt ledger row commit atomically — see
      // `applySuccessAtomically`'s doc comment.
      const attempt = yield* applySuccessAtomically({
        orgId,
        deviceId,
        previousImage,
        targetImage,
        previousConsecutiveFailures,
        now,
        preUpgradeSnapshotId: snapshot.id,
      });

      yield* eventBus
        .publish([
          {
            type: "device.reimaged",
            payload: { previousImage, currentImage: targetImage },
            occurredAt: now,
            orgId,
            ...actor,
            deviceId,
            correlationId,
            schemaVersion: 1,
            // `EventBus.publish` assigns fresh values for both of these on
            // every event it's given, overwriting whatever's here — but
            // `DomainEvent` (correctly) requires them present at the type
            // level, so these are just placeholders.
            id: "",
            recordedAt: now,
          },
        ])
        .pipe(Effect.mapError((cause) => new UpgradeError({ reason: "db_error", cause })));

      return {
        outcome: "success",
        deviceId,
        attemptId: attempt.id,
        previousImage,
        currentImage: targetImage,
        targetImage,
        snapshotId: snapshot.id,
        nextEligibleAt: attempt.nextEligibleAt,
      } satisfies UpgradeResult;
    }

    // --- 4. roll back --------------------------------------------------------
    const restoreOutcome = yield* Effect.either(
      restoreSnapshot(snapshot.id, "full", {
        targetDeviceId: deviceId,
        approvalId: null,
        reason: `automatic rollback of failed upgrade to ${targetImage}: ${failureReason}`,
      }),
    );

    const outcome: UpgradeOutcome =
      restoreOutcome._tag === "Right" ? "rolled_back" : "rollback_failed";
    const restoredSnapshotId = restoreOutcome._tag === "Right" ? snapshot.id : null;
    // "not_implemented" is the expected branch today, not an anomaly: there is no
    // restore operation on any ProvisioningService, so every failed apply lands here.
    // Spell that out rather than emitting a bare reason code into a permanent record.
    const detail =
      restoreOutcome._tag === "Right"
        ? failureReason
        : restoreOutcome.left.reason === "not_implemented"
          ? `${failureReason}; NOT rolled back - automatic rollback is not built yet, so the device is on ${targetImage} and needs manual attention`
          : `${failureReason}; rollback also failed: ${restoreOutcome.left.reason}`;

    const attempt = yield* recordAttempt({
      orgId,
      deviceId,
      previousImage,
      targetImage,
      outcome,
      previousConsecutiveFailures,
      now,
      preUpgradeSnapshotId: snapshot.id,
      restoredSnapshotId,
      detail,
    });

    return {
      outcome,
      deviceId,
      attemptId: attempt.id,
      previousImage,
      currentImage: previousImage,
      targetImage,
      snapshotId: snapshot.id,
      nextEligibleAt: attempt.nextEligibleAt,
      driftUrl: driftViewUrl(deviceId),
      failureReason: detail,
      // `exactOptionalPropertyTypes` treats an explicit `undefined` as
      // different from an absent key — spread it in only when it has a
      // value, rather than assigning `restoredSnapshotId ?? undefined`.
      ...(restoredSnapshotId ? { restoredSnapshotId } : {}),
    } satisfies UpgradeResult;
  });
