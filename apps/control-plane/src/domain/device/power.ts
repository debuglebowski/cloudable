// ---------------------------------------------------------------------------
// Stopping and starting a device, to save money (CLAUDE.md invariant 10: a device
// changes only through a recorded action a person asked for).
//
// This is not idle suspend. Nothing here runs on a timer or a signal: the owner or an
// admin presses Stop, and later Start. No approval: stopping saves money, and starting
// brings back what was already approved.
//
// A stopped Azure device is deallocated: no compute is billed, disks stay. Start brings
// it back exactly as it was. The provider call takes minutes, so it runs in the
// background, like a resize. The outcome is recorded as `device.stopped` /
// `device.started`, or `device.stop_failed` / `device.start_failed`.
// ---------------------------------------------------------------------------
import { cloudDevices, devices } from "@cloudable/schema";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { ulid } from "ulid";
import { Db } from "../../db/layer";
import { EventBus } from "../../services/EventBus";
import { ProvisioningServiceTag } from "../../services/ProvisioningService";
import { buildEvent } from "../build-event";
import { cloudDeviceColumns, cloudDeviceJoin } from "./cloud-device";
import { DeviceNotFoundError, DevicePowerConflictError } from "./errors";

export type PowerAction = "stop" | "start";
export type PowerTransition = "stopping" | "starting";

/**
 * Devices with a stop or start under way in this process. Held in memory, not in the
 * database: the background work it tracks lives in this process too, and dies with it.
 * After a restart of the control plane the status refresh pass reads the real power
 * state from the provider again.
 */
const inFlight = new Map<string, PowerTransition>();

/** `stopping` or `starting` while that is under way, else null. Read by the device page
 * and by the tunnel, which refuses new sessions on a device that is stopping. */
export const powerTransitionFor = (deviceId: string): PowerTransition | null =>
  inFlight.get(deviceId) ?? null;

const dbTry = <A>(message: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new Error(`${message}: ${String(cause)}`) });

const conflict = (code: DevicePowerConflictError["error"]["code"], message: string) =>
  Effect.fail(new DevicePowerConflictError({ error: { code, message, requestId: ulid() } }));

const ARCHIVED = new Set(["archived_restorable", "archived_expired"]);

/**
 * Checks the device can be stopped (or started) now, and starts the work in the
 * background. Returns at once. The caller has already checked the person may do this
 * (`DeviceAction` "power").
 */
export const requestDevicePower = (input: {
  deviceId: string;
  orgId: string;
  personId: string;
  action: PowerAction;
}) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* dbTry("reading device", () =>
      db
        .select(cloudDeviceColumns)
        .from(devices)
        .innerJoin(cloudDevices, cloudDeviceJoin)
        .where(eq(devices.id, input.deviceId))
        .limit(1),
    ).pipe(Effect.orDie);
    const device = rows[0];
    if (!device || device.orgId !== input.orgId) {
      return yield* Effect.fail(
        new DeviceNotFoundError({
          error: {
            code: "not_found",
            message: `Device ${input.deviceId} not found`,
            requestId: ulid(),
          },
        }),
      );
    }

    const busy = inFlight.get(device.id);
    if (busy) {
      return yield* conflict(
        "device_busy",
        `The device is already ${busy}. Wait for it to finish.`,
      );
    }
    if (ARCHIVED.has(device.state)) {
      return yield* conflict(
        input.action === "stop" ? "device_not_running" : "device_not_stopped",
        "The device is archived. It cannot be stopped or started.",
      );
    }
    if (input.action === "stop" && device.state !== "running") {
      return yield* conflict(
        "device_not_running",
        device.state === "stopped"
          ? "The device is already stopped."
          : `The device is ${device.state}. Only a running device can be stopped.`,
      );
    }
    if (input.action === "start" && device.state !== "stopped") {
      return yield* conflict(
        "device_not_stopped",
        device.state === "running"
          ? "The device is already running."
          : `The device is ${device.state}. Only a stopped device can be started.`,
      );
    }

    // Set before anything else yields, so a second request in the same moment sees it.
    const transition: PowerTransition = input.action === "stop" ? "stopping" : "starting";
    inFlight.set(device.id, transition);
    yield* Effect.forkDaemon(
      runPower({
        deviceId: device.id,
        orgId: device.orgId,
        personId: input.personId,
        action: input.action,
        provider: device.provider,
        externalId: device.externalResourceId,
      }).pipe(Effect.ensuring(Effect.sync(() => inFlight.delete(device.id)))),
    );
    return { deviceId: device.id, state: transition };
  });

/**
 * The provider call and its record. Never fails its caller: the outcome is recorded either
 * way. A failure keeps the device's state and puts the provider's reason on `lastError`.
 */
const runPower = (input: {
  deviceId: string;
  orgId: string;
  personId: string;
  action: PowerAction;
  provider: "azure" | "docker" | "fake";
  externalId: string | null;
}) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const eventBus = yield* EventBus;
    const provisioning = yield* ProvisioningServiceTag;
    const target = {
      deviceId: input.deviceId,
      provider: input.provider,
      externalId: input.externalId,
    };
    const outcome = yield* Effect.either(
      input.action === "stop" ? provisioning.stop(target) : provisioning.start(target),
    );
    const envelope = {
      orgId: input.orgId,
      actorType: "person" as const,
      actorId: input.personId,
      deviceId: input.deviceId,
      correlationId: ulid(),
    };

    if (outcome._tag === "Left") {
      const reason = String(outcome.left.cause ?? outcome.left.reason).slice(0, 500);
      yield* dbTry("recording failure", () =>
        db
          .update(cloudDevices)
          .set({ lastError: `${input.action} failed: ${reason}` })
          .where(eq(cloudDevices.deviceId, input.deviceId)),
      );
      yield* eventBus.publish([
        input.action === "stop"
          ? buildEvent("device.stop_failed", { ...envelope, payload: { reason } })
          : buildEvent("device.start_failed", { ...envelope, payload: { reason } }),
      ]);
      return;
    }

    yield* dbTry("recording new state", () =>
      db.transaction(async (tx) => {
        await tx
          .update(devices)
          .set({ state: input.action === "stop" ? "stopped" : "running" })
          .where(eq(devices.id, input.deviceId));
        await tx
          .update(cloudDevices)
          .set({ lastError: null })
          .where(eq(cloudDevices.deviceId, input.deviceId));
      }),
    );
    yield* eventBus.publish([
      input.action === "stop"
        ? buildEvent("device.stopped", { ...envelope, payload: { initiator: "user" } })
        : buildEvent("device.started", { ...envelope, payload: {} }),
    ]);
  }).pipe(
    Effect.catchAll((error) =>
      Effect.logError(
        `device ${input.deviceId}: ${input.action} bookkeeping failed: ${String(error)}`,
      ),
    ),
  );
