import { cloudDevices, devices } from "@cloudable/schema";
import { eq } from "drizzle-orm";
import { Data, Effect } from "effect";
import { ulid } from "ulid";
import { Db } from "../../db/layer";
import { EventBus } from "../../services/EventBus";
import { ProvisioningServiceTag } from "../../services/ProvisioningService";
import { buildEvent } from "../build-event";
import { cloudDeviceColumns, cloudDeviceJoin } from "./cloud-device";
import { DeviceNotFoundError, DeviceNotRunningError } from "./errors";
import { powerTransitionFor } from "./power";

/** Our own DB read/write or event publication failed unexpectedly — never a declared
 * HTTP error (same role as `domain/archive/errors.ts`'s `ArchiveDbError`), always
 * `Effect.die`'d at the HTTP boundary. */
export class DeviceRestartDbError extends Data.TaggedError("DeviceRestartDbError")<{
  reason: string;
}> {}

const notFound = (deviceId: string) =>
  new DeviceNotFoundError({
    error: { code: "not_found", message: `Device ${deviceId} not found`, requestId: ulid() },
  });

const notRunning = (deviceId: string, state: string) =>
  new DeviceNotRunningError({
    error: {
      code: "device_not_running",
      message:
        state === "stopped"
          ? "The device is stopped. Start it instead."
          : `Device ${deviceId} is ${state}, not running`,
      requestId: ulid(),
    },
  });

/**
 * Reboots a device's underlying compute in place: `ProvisioningService.restart()`
 * cycles the running process (no archive-lifecycle or reimage-lifecycle side effects —
 * the device keeps its existing identity, declared packages, and `devices.state`
 * throughout, only `lastVerifiedAt` moves). Reuses the already-catalogued
 * `device.stopped`/`device.started` event pair (`packages/events`) rather than adding
 * a third event type — `device.started` was reserved but never emitted anywhere in
 * this build before this.
 *
 * Only valid for a `"running"` device — a stopped/archived/errored/still-provisioning
 * one has nothing live to reboot.
 */
export const restartDevice = (deviceId: string, orgId: string, actorPersonId: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const provisioning = yield* ProvisioningServiceTag;
    const eventBus = yield* EventBus;

    const rows = yield* Effect.tryPromise({
      try: () =>
        db
          .select(cloudDeviceColumns)
          .from(devices)
          .innerJoin(cloudDevices, cloudDeviceJoin)
          .where(eq(devices.id, deviceId))
          .limit(1),
      catch: (cause) => new DeviceRestartDbError({ reason: `fetch_device: ${String(cause)}` }),
    });
    const device = rows[0];
    if (!device || device.orgId !== orgId) {
      return yield* Effect.fail(notFound(deviceId));
    }
    if (device.state !== "running") {
      return yield* Effect.fail(notRunning(deviceId, device.state));
    }
    // Still reads `running` while a stop is under way.
    const transition = powerTransitionFor(deviceId);
    if (transition !== null) {
      return yield* Effect.fail(notRunning(deviceId, transition));
    }

    yield* provisioning.restart(deviceId, device.provider, device.externalResourceId);

    const now = new Date();
    yield* Effect.tryPromise({
      try: () => db.update(devices).set({ lastVerifiedAt: now }).where(eq(devices.id, deviceId)),
      catch: (cause) =>
        new DeviceRestartDbError({ reason: `update_last_verified_at: ${String(cause)}` }),
    });

    const correlationId = ulid();
    yield* eventBus
      .publish([
        buildEvent("device.stopped", {
          orgId,
          actorType: "person",
          actorId: actorPersonId,
          deviceId,
          correlationId,
          payload: { initiator: "user" },
        }),
        buildEvent("device.started", {
          orgId,
          actorType: "person",
          actorId: actorPersonId,
          deviceId,
          correlationId,
          payload: {},
        }),
      ])
      .pipe(
        Effect.mapError(
          (cause) => new DeviceRestartDbError({ reason: `event_publish_failed: ${cause.reason}` }),
        ),
      );

    return { deviceId, state: "running" as const, restartedAt: now.toISOString() };
  });
