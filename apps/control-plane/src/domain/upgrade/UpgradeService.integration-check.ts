import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { events, cloudDevices, devices, orgs, upgradeAttempts } from "@cloudable/schema";
import { eq } from "drizzle-orm";
import { Effect, Layer, ManagedRuntime } from "effect";
import { startTestDb } from "../../../test/testcontainers";
import { Db } from "../../db/layer";
import { EventBus } from "../../services/EventBus";
import { ProvisioningServiceTag } from "../../services/ProvisioningService";
import {
  FAKE_VERIFICATION_FAILURE_IMAGE,
  FakeProvisioningServiceLive,
} from "../../services/ProvisioningService.fake";
import { insertCloudDevices } from "../../test-support/cloud-device";
import { cloudDeviceColumns, cloudDeviceJoin } from "../device/cloud-device";
import { isEligibleForUpgrade, upgradeDevice } from "./UpgradeService";
import { UpgradeError } from "./types";

// NOTE: `testcontainers-node`'s `.start()` promise never resolves under Bun
// in some sandboxes (Docker starts the container fine at the daemon level;
// the JS side just never sees it) — see oven-sh/bun#21342 and
// testcontainers-node#974. If `beforeAll` below times out or hangs in your
// environment, that's this upstream issue, not a bug in `UpgradeService`.
// This suite was additionally verified by hand against the real
// docker-compose Postgres (`DATABASE_URL` pointed at port 5442) — see the PR
// description for the exact commands.
describe("UpgradeService", () => {
  let testDb: Awaited<ReturnType<typeof startTestDb>>;
  const runtimes: Array<ManagedRuntime.ManagedRuntime<never, never>> = [];

  // Explicit timeouts for the same reason as agent-protocol's: bun defaults
  // hooks to 5s, and starting a real Postgres testcontainer exceeds that on a
  // cold runner that still has to pull the image. The file header above
  // already warns this hook can hang on testcontainers-node#974 — a generous
  // bound distinguishes "slow pull" from "genuinely wedged" instead of
  // failing both the same way at 5s.
  beforeAll(async () => {
    testDb = await startTestDb();
  }, 120_000);

  afterAll(async () => {
    await Promise.all(runtimes.map((r) => r.dispose()));
    await testDb.stop();
  }, 60_000);

  /**
   * Fresh org + running device, plus a `ManagedRuntime` over the layer
   * graph. `FakeProvisioningServiceLive` holds its state in a `Ref` that
   * lives for as long as the layer instance is running — a fresh
   * `Effect.provide(...)` per call would rebuild it from scratch each time
   * and "forget" the device, so every call for one test must share the
   * SAME runtime (that's what `ManagedRuntime` is for).
   */
  const setUpDevice = async (initialImage = "ubuntu-22.04") => {
    const [org] = await testDb.db
      .insert(orgs)
      .values({ name: `org-${crypto.randomUUID()}` })
      .returning();
    if (!org) throw new Error("failed to insert test org");
    const [device] = await insertCloudDevices(testDb.db, {
      orgId: org.id,
      name: "test-device",
      provider: "fake",
      region: "eastus",
      sizeSku: "Standard_B2s",
      image: initialImage,
      state: "running",
    });
    if (!device) throw new Error("failed to insert test device");

    const DbTestLive = Layer.succeed(Db, testDb.db);
    const layer = Layer.mergeAll(DbTestLive, EventBus.Default, FakeProvisioningServiceLive).pipe(
      Layer.provide(DbTestLive),
    );
    const runtime = ManagedRuntime.make(layer);
    runtimes.push(runtime);

    // Seed the fake provisioning service so it already knows this device —
    // mirroring a device that was created (and is running) before this
    // upgrade attempt.
    await runtime.runPromise(
      Effect.gen(function* () {
        const provisioning = yield* ProvisioningServiceTag;
        yield* provisioning.create({
          deviceId: device.id,
          orgId: org.id,
          provider: "fake",
          region: "eastus",
          sizeSku: "Standard_B2s",
        });
      }),
    );

    return { org, device, runtime };
  };

  test("success: updates cloud_devices.image, emits device.reimaged, and advances nextEligibleAt", async () => {
    const { device, runtime } = await setUpDevice();

    const result = await runtime.runPromise(upgradeDevice(device.id, "ubuntu-24.04"));

    expect(result.outcome).toBe("success");
    expect(result.previousImage).toBe("ubuntu-22.04");
    expect(result.currentImage).toBe("ubuntu-24.04");
    expect(result.snapshotId).not.toBeNull();
    expect(result.driftUrl).toBeUndefined();

    const [updated] = await testDb.db
      .select(cloudDeviceColumns)
      .from(devices)
      .innerJoin(cloudDevices, cloudDeviceJoin)
      .where(eq(devices.id, device.id))
      .limit(1);
    expect(updated?.image).toBe("ubuntu-24.04");

    const emitted = await testDb.db.select().from(events).where(eq(events.deviceId, device.id));
    const reimaged = emitted.find((e) => e.type === "device.reimaged");
    expect(reimaged).toBeDefined();
    expect(reimaged?.payload).toEqual({
      previousImage: "ubuntu-22.04",
      currentImage: "ubuntu-24.04",
    });

    expect(result.nextEligibleAt.getTime()).toBeGreaterThan(Date.now());
  });

  test("failure: verification failure is NOT rolled back — image unchanged, no device.reimaged, drift link present", async () => {
    const { device, runtime } = await setUpDevice();

    const result = await runtime.runPromise(
      upgradeDevice(device.id, FAKE_VERIFICATION_FAILURE_IMAGE),
    );

    // This asserted "rolled_back" until the rollback stub stopped fabricating success.
    // Nothing restores anything — no ProvisioningService has a restore operation — so
    // "rollback_failed" (real state unknown, needs manual attention, here is the drift
    // link) is the only truthful outcome, and `restoredSnapshotId` must be absent
    // rather than pointing at a snapshot that was never put back.
    expect(result.outcome).toBe("rollback_failed");
    expect(result.restoredSnapshotId).toBeUndefined();
    expect(result.failureReason).toContain("NOT rolled back");
    expect(result.previousImage).toBe("ubuntu-22.04");
    expect(result.currentImage).toBe("ubuntu-22.04");
    expect(result.driftUrl).toBe(`/devices/${device.id}#drift`);

    const [updated] = await testDb.db
      .select(cloudDeviceColumns)
      .from(devices)
      .innerJoin(cloudDevices, cloudDeviceJoin)
      .where(eq(devices.id, device.id))
      .limit(1);
    expect(updated?.image).toBe("ubuntu-22.04");

    const emitted = await testDb.db.select().from(events).where(eq(events.deviceId, device.id));
    expect(emitted.find((e) => e.type === "device.reimaged")).toBeUndefined();
  });

  test("both success and failure equally advance nextEligibleAt", async () => {
    const successSetup = await setUpDevice();
    const successResult = await successSetup.runtime.runPromise(
      upgradeDevice(successSetup.device.id, "ubuntu-24.04"),
    );

    const failureSetup = await setUpDevice();
    const failureResult = await failureSetup.runtime.runPromise(
      upgradeDevice(failureSetup.device.id, FAKE_VERIFICATION_FAILURE_IMAGE),
    );

    expect(successResult.nextEligibleAt.getTime()).toBeGreaterThan(Date.now());
    expect(failureResult.nextEligibleAt.getTime()).toBeGreaterThan(Date.now());
  });

  test("repeated failures back off further each time (consecutive-failure backoff)", async () => {
    const { device, runtime } = await setUpDevice();

    // First failing attempt.
    const first = await runtime.runPromise(
      upgradeDevice(device.id, FAKE_VERIFICATION_FAILURE_IMAGE),
    );

    // Force eligibility open again (bypassing the real clock) so we can
    // observe the SECOND consecutive failure's backoff without waiting.
    await testDb.db
      .update(upgradeAttempts)
      .set({ nextEligibleAt: new Date(Date.now() - 1000) })
      .where(eq(upgradeAttempts.deviceId, device.id));

    const second = await runtime.runPromise(
      upgradeDevice(device.id, FAKE_VERIFICATION_FAILURE_IMAGE),
    );

    const firstInterval = first.nextEligibleAt.getTime() - Date.now();
    const secondInterval = second.nextEligibleAt.getTime() - Date.now();
    // second interval should be roughly double the first (exponential backoff)
    expect(secondInterval).toBeGreaterThan(firstInterval * 1.5);
  });

  test("isEligibleForUpgrade is true with no history, false right after an attempt", async () => {
    const { device, runtime } = await setUpDevice();

    const eligibleBefore = await runtime.runPromise(isEligibleForUpgrade(device.id));
    expect(eligibleBefore).toBe(true);

    await runtime.runPromise(upgradeDevice(device.id, "ubuntu-24.04"));

    const eligibleAfter = await runtime.runPromise(isEligibleForUpgrade(device.id));
    expect(eligibleAfter).toBe(false);
  });

  test("calling upgradeDevice again before nextEligibleAt is rejected as not_eligible", async () => {
    const { device, runtime } = await setUpDevice();

    await runtime.runPromise(upgradeDevice(device.id, "ubuntu-24.04"));

    const error = await runtime.runPromise(Effect.flip(upgradeDevice(device.id, "ubuntu-26.04")));
    expect(error).toBeInstanceOf(UpgradeError);
    expect((error as UpgradeError).reason).toBe("not_eligible");
    expect((error as UpgradeError).nextEligibleAt).toBeDefined();
  });

  test("unknown device fails with device_not_found", async () => {
    const DbTestLive = Layer.succeed(Db, testDb.db);
    const layer = Layer.mergeAll(DbTestLive, EventBus.Default, FakeProvisioningServiceLive).pipe(
      Layer.provide(DbTestLive),
    );
    const runtime = ManagedRuntime.make(layer);
    runtimes.push(runtime);

    const error = await runtime.runPromise(
      Effect.flip(upgradeDevice(crypto.randomUUID(), "ubuntu-24.04")),
    );
    expect((error as UpgradeError).reason).toBe("device_not_found");
  });
});
