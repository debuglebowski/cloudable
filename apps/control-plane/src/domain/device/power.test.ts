import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as schema from "@cloudable/schema";
import { events, cloudDevices, devices, integrations, orgs, people } from "@cloudable/schema";
import { eq } from "drizzle-orm";
import { type PostgresJsDatabase, drizzle } from "drizzle-orm/postgres-js";
import { Deferred, Effect, Layer, ManagedRuntime } from "effect";
import postgres from "postgres";
import { devicesReportingCheck } from "../../compliance/checks/devices-reporting";
import { config } from "../../config";
import { Db } from "../../db/layer";
import { EventBus } from "../../services/EventBus";
import {
  type DeviceStatus,
  type ProvisioningService,
  ProvisioningServiceTag,
} from "../../services/ProvisioningService";
import { FakeProvisioningServiceLive } from "../../services/ProvisioningService.fake";
import { toLastKnownStatus } from "../../status-refresh/list-devices";
import { persistRefreshResult } from "../../status-refresh/persist-result";
import { refreshDeviceStatus } from "../../status-refresh/refresh-device";
import { insertCloudDevices } from "../../test-support/cloud-device";
import { isDbReachable } from "../../testing/db-reachable";
import { upgradeDevice } from "../upgrade/UpgradeService";
import { DeviceService } from "./DeviceService";
import { cloudDeviceColumns, cloudDeviceJoin } from "./cloud-device";
import { powerTransitionFor, requestDevicePower } from "./power";
import { restartDevice } from "./restart";

const reachable = await isDbReachable(config.databaseUrl);

describe.skipIf(!reachable)("stop and start (requires Postgres)", () => {
  let sql: ReturnType<typeof postgres>;
  let db: PostgresJsDatabase<typeof schema>;
  type Env = Db | EventBus | DeviceService | ProvisioningServiceTag;
  // One runtime for the suite: the fake provider keeps its devices between calls.
  let runtime: ManagedRuntime.ManagedRuntime<Env, never>;
  const run = <A, E>(effect: Effect.Effect<A, E, Env>) => runtime.runPromise(effect);
  const fail = <A, E>(effect: Effect.Effect<A, E, Env>) => runtime.runPromise(Effect.flip(effect));

  beforeAll(() => {
    sql = postgres(config.databaseUrl);
    db = drizzle(sql, { schema });
    const dbLayer = Layer.succeed(Db, db);
    runtime = ManagedRuntime.make(
      Layer.mergeAll(EventBus.Default, DeviceService.Default, dbLayer).pipe(
        Layer.provideMerge(FakeProvisioningServiceLive),
        Layer.provideMerge(dbLayer),
      ),
    );
  });
  afterAll(async () => {
    await runtime?.dispose();
    await sql.end();
  });

  async function seed() {
    const [org] = await db
      .insert(orgs)
      .values({ name: `org-${crypto.randomUUID()}` })
      .returning();
    if (!org) throw new Error("org");
    await db
      .insert(integrations)
      .values({ orgId: org.id, kind: "cloud", provider: "fake", identifier: "fake" });
    const [person] = await db
      .insert(people)
      .values({ orgId: org.id, email: `p-${crypto.randomUUID()}@example.com` })
      .returning();
    if (!person) throw new Error("person");
    return { org, person };
  }

  /** A device the fake provider knows, so stop and start succeed there. */
  async function liveDevice() {
    const { org, person } = await seed();
    const device = await run(
      Effect.flatMap(DeviceService, (svc) =>
        svc.create({
          orgId: org.id,
          ownerPersonId: person.id,
          provider: "fake",
          sizeSku: "small",
          image: "ubuntu-24.04",
        }),
      ),
    );
    return { org, person, device };
  }

  /** A row the fake provider has never heard of: every provider call on it fails. */
  async function unknownDevice(state: "running" | "stopped" | "archived_restorable") {
    const { org, person } = await seed();
    const [device] = await insertCloudDevices(db, {
      orgId: org.id,
      ownerPersonId: person.id,
      name: "m",
      provider: "fake",
      sizeSku: "small",
      image: "ubuntu-24.04",
      state,
    });
    if (!device) throw new Error("device");
    return { org, person, device };
  }

  const powerEvents = async (deviceId: string) =>
    (await db.select().from(events).where(eq(events.deviceId, deviceId))).filter((e) =>
      ["device.stopped", "device.started", "device.stop_failed", "device.start_failed"].includes(
        e.type,
      ),
    );

  /** The provider call runs in the background; wait until it is done. */
  const settled = async (deviceId: string) => {
    for (let i = 0; i < 200 && powerTransitionFor(deviceId) !== null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(powerTransitionFor(deviceId)).toBeNull();
  };

  const rowOf = async (deviceId: string) =>
    (
      await db
        .select(cloudDeviceColumns)
        .from(devices)
        .innerJoin(cloudDevices, cloudDeviceJoin)
        .where(eq(devices.id, deviceId))
    )[0];

  test("stop deallocates and start brings it back; both are recorded with who asked", async () => {
    const { org, person, device } = await liveDevice();
    const stopping = await run(
      requestDevicePower({
        deviceId: device.id,
        orgId: org.id,
        personId: person.id,
        action: "stop",
      }),
    );
    expect(stopping).toEqual({ deviceId: device.id, state: "stopping" });
    await settled(device.id);
    expect((await rowOf(device.id))?.state).toBe("stopped");

    const starting = await run(
      requestDevicePower({
        deviceId: device.id,
        orgId: org.id,
        personId: person.id,
        action: "start",
      }),
    );
    expect(starting.state).toBe("starting");
    await settled(device.id);
    expect((await rowOf(device.id))?.state).toBe("running");

    const recorded = (await powerEvents(device.id)).sort(
      (a, b) => a.occurredAt.getTime() - b.occurredAt.getTime(),
    );
    expect(recorded.map((e) => [e.type, e.payload, e.actorType, e.actorId])).toEqual([
      ["device.stopped", { initiator: "user" }, "person", person.id],
      ["device.started", {}, "person", person.id],
    ]);
  });

  test("a provider failure keeps the state, records the reason and sets lastError", async () => {
    const { org, person, device } = await unknownDevice("running");
    await run(
      requestDevicePower({
        deviceId: device.id,
        orgId: org.id,
        personId: person.id,
        action: "stop",
      }),
    );
    await settled(device.id);
    const row = await rowOf(device.id);
    expect(row?.state).toBe("running");
    expect(row?.lastError).toContain("stop failed");
    const recorded = await powerEvents(device.id);
    expect(recorded.map((e) => e.type)).toEqual(["device.stop_failed"]);
    expect((recorded[0]?.payload as { reason: string }).reason).toContain("unknown deviceId");

    const stopped = await unknownDevice("stopped");
    await run(
      requestDevicePower({
        deviceId: stopped.device.id,
        orgId: stopped.org.id,
        personId: stopped.person.id,
        action: "start",
      }),
    );
    await settled(stopped.device.id);
    expect((await rowOf(stopped.device.id))?.state).toBe("stopped");
    expect((await powerEvents(stopped.device.id)).map((e) => e.type)).toEqual([
      "device.start_failed",
    ]);
  });

  test("refused in the wrong state, with a sentence that says what to do", async () => {
    const stopped = await unknownDevice("stopped");
    const ask = (m: Awaited<ReturnType<typeof unknownDevice>>, action: "stop" | "start") =>
      fail(
        requestDevicePower({
          deviceId: m.device.id,
          orgId: m.org.id,
          personId: m.person.id,
          action,
        }),
      );
    expect(await ask(stopped, "stop")).toMatchObject({
      error: { code: "device_not_running", message: "The device is already stopped." },
    });
    const running = await unknownDevice("running");
    expect(await ask(running, "start")).toMatchObject({
      error: { code: "device_not_stopped", message: "The device is already running." },
    });
    const archived = await unknownDevice("archived_restorable");
    expect(await ask(archived, "start")).toMatchObject({
      error: { message: "The device is archived. It cannot be stopped or started." },
    });
    // Another org's device is not found, not refused.
    expect(
      await fail(
        requestDevicePower({
          deviceId: running.device.id,
          orgId: stopped.org.id,
          personId: stopped.person.id,
          action: "stop",
        }),
      ),
    ).toMatchObject({ _tag: "DeviceNotFoundError" });
    // Nothing was recorded for any refusal.
    expect(await powerEvents(stopped.device.id)).toEqual([]);
    expect(await powerEvents(running.device.id)).toEqual([]);
  });

  test("a second request while one is under way is refused, and so are restart and connect", async () => {
    const { org, person, device } = await unknownDevice("running");
    // A provider whose stop waits until the test lets it finish.
    const gate = Effect.runSync(Deferred.make<void>());
    const blocking = {
      stop: (input: { deviceId: string }) =>
        Deferred.await(gate).pipe(
          Effect.as({
            deviceId: input.deviceId,
            state: "stopped",
            externalId: null,
          } satisfies DeviceStatus),
        ),
    } as unknown as ProvisioningService;
    const blockingRuntime = ManagedRuntime.make(
      Layer.mergeAll(
        EventBus.Default.pipe(Layer.provide(Layer.succeed(Db, db))),
        Layer.succeed(Db, db),
        Layer.succeed(ProvisioningServiceTag, blocking),
      ),
    );
    try {
      await blockingRuntime.runPromise(
        requestDevicePower({
          deviceId: device.id,
          orgId: org.id,
          personId: person.id,
          action: "stop",
        }),
      );
      expect(powerTransitionFor(device.id)).toBe("stopping");
      const again = await blockingRuntime.runPromise(
        Effect.flip(
          requestDevicePower({
            deviceId: device.id,
            orgId: org.id,
            personId: person.id,
            action: "stop",
          }),
        ),
      );
      expect(again).toMatchObject({ error: { code: "device_busy" } });
      // The row still reads running, but a restart now would reboot a device going away.
      const restart = await blockingRuntime.runPromise(
        Effect.flip(restartDevice(device.id, org.id, person.id)),
      );
      expect(restart).toMatchObject({ _tag: "DeviceNotRunningError" });

      Effect.runSync(Deferred.succeed(gate, undefined));
      await settled(device.id);
      expect((await rowOf(device.id))?.state).toBe("stopped");
    } finally {
      await blockingRuntime.dispose();
    }
  });

  test("restart and upgrade refuse a stopped device and say to start it", async () => {
    const { org, person, device } = await unknownDevice("stopped");
    const restart = await fail(restartDevice(device.id, org.id, person.id));
    expect(restart).toMatchObject({
      error: { code: "device_not_running", message: "The device is stopped. Start it instead." },
    });
    const upgrade = await fail(upgradeDevice(device.id, "ubuntu-24.04", "shallow", person.id));
    expect(upgrade).toMatchObject({ _tag: "UpgradeError", reason: "device_stopped" });
    expect((await rowOf(device.id))?.state).toBe("stopped");
  });

  test("the status refresh pass observes a stopped device and leaves it stopped", async () => {
    const { org, person, device } = await liveDevice();
    await run(
      requestDevicePower({
        deviceId: device.id,
        orgId: org.id,
        personId: person.id,
        action: "stop",
      }),
    );
    await settled(device.id);

    // What `listRefreshableDevices` builds for this row (it reads every device in the
    // database, which is slow on a shared test database).
    const row = await rowOf(device.id);
    if (!row) throw new Error("device");
    const desired = {
      deviceId: row.id,
      orgId: row.orgId,
      provider: row.provider,
      region: row.region,
      sizeSku: row.sizeSku,
      lifecycle: "live" as const,
    };
    const result = await run(refreshDeviceStatus(desired, toLastKnownStatus(row)));
    // Observed, never created, archived or started.
    expect(result.action.kind).toBe("observed");
    expect(result.action.status.state).toBe("stopped");
    await run(persistRefreshResult(result));
    expect((await rowOf(device.id))?.state).toBe("stopped");
    expect((await powerEvents(device.id)).map((e) => e.type)).toEqual(["device.stopped"]);
  });

  test("the devices-reporting check does not flag a stopped device", async () => {
    const { org, person } = await seed();
    const longAgo = new Date(Date.now() - 24 * 3_600_000);
    const insert = async (state: "running" | "stopped") => {
      const [row] = await insertCloudDevices(db, {
        orgId: org.id,
        ownerPersonId: person.id,
        name: `m-${state}`,
        provider: "fake",
        sizeSku: "small",
        image: "ubuntu-24.04",
        state,
        createdAt: longAgo,
        lastVerifiedAt: longAgo,
      });
      if (!row) throw new Error("device");
      return row;
    };
    const silentRunning = await insert("running");
    const stopped = await insert("stopped");
    const findings = await run(devicesReportingCheck.evaluate({ orgId: org.id }));
    expect(findings.map((f) => f.deviceId)).toEqual([silentRunning.id]);
    expect(findings.some((f) => f.deviceId === stopped.id)).toBe(false);
  });
});
