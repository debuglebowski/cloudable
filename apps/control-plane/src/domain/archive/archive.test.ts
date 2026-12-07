import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as schema from "@cloudable/schema";
import { devices, orgs } from "@cloudable/schema";
import { inArray } from "drizzle-orm";
import { type PostgresJsDatabase, drizzle } from "drizzle-orm/postgres-js";
import { Effect, Layer } from "effect";
import postgres from "postgres";
import { config } from "../../config";
import { Db } from "../../db/layer";
import { EventBus } from "../../services/EventBus";
import type { ProvisioningService } from "../../services/ProvisioningService";
import { ProvisioningError, ProvisioningServiceTag } from "../../services/ProvisioningService";
import { insertCloudDevices } from "../../test-support/cloud-device";
import { archiveDevice } from "./archive";
import { createSnapshot } from "./snapshot";

/**
 * Regression coverage for a real, already-live bug found while fixing the
 * reconcile loop's identical mistake: `archiveDevice()` used to call
 * `provisioning.archive(deviceId, device.provider)` with no third
 * argument at all. The azure adapter would then recompute the wrong VM
 * resource name, 404, and this function's own `not_found` handler (meant
 * for "the resource is genuinely already gone") would silently treat that
 * as success — marking the DB row archived while the real VM kept running,
 * untouched, forever. This asserts the actual argument threaded through,
 * independent of what any particular adapter does with it.
 *
 * Runs against the docker-compose Postgres, same convention as this
 * directory's other tests (e.g. `restore.test.ts`) — every test seeds its
 * own fresh org/device, no isolated database needed.
 */
describe("archiveDevice — threads externalResourceId to the provisioning port (requires Postgres)", () => {
  let sql: ReturnType<typeof postgres>;
  let db: PostgresJsDatabase<typeof schema>;
  const createdOrgIds: string[] = [];

  beforeAll(() => {
    sql = postgres(config.databaseUrl);
    db = drizzle(sql, { schema });
  });

  afterAll(async () => {
    if (createdOrgIds.length > 0) {
      await db.delete(devices).where(inArray(devices.orgId, createdOrgIds));
      await db.delete(orgs).where(inArray(orgs.id, createdOrgIds));
    }
    await sql.end();
  });

  async function seedOrgAndDevice(externalResourceId: string | null) {
    const [org] = await db
      .insert(orgs)
      .values({ name: `org-${crypto.randomUUID()}` })
      .returning();
    if (!org) throw new Error("seed failed");
    createdOrgIds.push(org.id);

    const [device] = await insertCloudDevices(db, {
      orgId: org.id,
      name: "m1",
      provider: "azure",
      region: "eastus",
      sizeSku: "Standard_B2s",
      image: "ubuntu-24.04",
      state: "running",
      externalResourceId,
    });
    if (!device) throw new Error("seed failed");
    return device;
  }

  // Records BOTH port calls an archive now makes. `createSnapshot` copies the disks
  // through `snapshot()` before `archive()` tears anything down, and the same
  // "never re-derive a name, pass the id we stored" rule applies to both — a snapshot
  // aimed at a guessed name copies nothing and reports success.
  function spyProvisioning() {
    const calls: Array<{
      op: "snapshot" | "archive";
      deviceId: string;
      provider: string;
      externalId: string | null;
    }> = [];
    const provisioning: ProvisioningService = {
      snapshot: (desc) => {
        calls.push({
          op: "snapshot",
          deviceId: desc.deviceId,
          provider: desc.provider,
          externalId: desc.externalId,
        });
        return Effect.succeed({
          disks: [{ kind: "data" as const, externalId: "snap-1", sizeBytes: 123 }],
          sizeBytes: 123,
        });
      },
      create: () => Effect.die("not used in this test"),
      // Not exercised here — inspection has its own tests. `die` rather than a stub
      // result so an unexpected call fails loudly instead of passing silently.
      snapshotDiskExists: () => Effect.die("not used in this test"),
      deleteSnapshotDisk: () => Effect.die("not used in this test"),
      restoreDataDisk: () => Effect.die("not used in this test"),
      // `createSnapshot` calls this to measure the copy. A provider with nothing readable
      // answers not_found, and the measurement is skipped — which is this fake exactly.
      grantSnapshotRead: () => Effect.fail(new ProvisioningError({ reason: "not_found" })),
      revokeSnapshotRead: () => Effect.die("revokeSnapshotRead not stubbed in this test"),
      archive: (deviceId, provider, externalId) => {
        calls.push({ op: "archive", deviceId, provider, externalId });
        return Effect.succeed({ deviceId, state: "archived", externalId });
      },
      reconcile: () => Effect.die("not used in this test"),
      reimage: () => Effect.die("not used in this test"),
      restart: () => Effect.die("not used in this test"),
      resize: () => Effect.die("not used in this test"),
      stop: () => Effect.die("not used in this test"),
      start: () => Effect.die("not used in this test"),
      metrics: () => Effect.die("not used in this test"),
    };
    return { calls, provisioning };
  }

  test("passes the device's stored externalResourceId, not nothing", async () => {
    const device = await seedOrgAndDevice("/subscriptions/x/.../virtualMachines/cldm-m1-abc123");
    const { calls, provisioning } = spyProvisioning();
    const dbLayer = Layer.succeed(Db, db);
    const testLayer = Layer.mergeAll(
      dbLayer,
      Layer.succeed(ProvisioningServiceTag, provisioning),
      Layer.provide(EventBus.Default, dbLayer),
    );

    await Effect.runPromise(Effect.provide(archiveDevice(device.id), testLayer));

    // Snapshot first, then teardown — the order matters more than either call: a
    // teardown that runs first destroys the disks the snapshot was meant to copy.
    expect(calls).toEqual([
      {
        op: "snapshot",
        deviceId: device.id,
        provider: "azure",
        externalId: "/subscriptions/x/.../virtualMachines/cldm-m1-abc123",
      },
      {
        op: "archive",
        deviceId: device.id,
        provider: "azure",
        externalId: "/subscriptions/x/.../virtualMachines/cldm-m1-abc123",
      },
    ]);
  });

  test("passes null (not a wrong guess) when externalResourceId was never recorded", async () => {
    const device = await seedOrgAndDevice(null);
    const { calls, provisioning } = spyProvisioning();
    const dbLayer = Layer.succeed(Db, db);
    const testLayer = Layer.mergeAll(
      dbLayer,
      Layer.succeed(ProvisioningServiceTag, provisioning),
      Layer.provide(EventBus.Default, dbLayer),
    );

    await Effect.runPromise(Effect.provide(archiveDevice(device.id), testLayer));

    expect(calls).toEqual([
      { op: "snapshot", deviceId: device.id, provider: "azure", externalId: null },
      { op: "archive", deviceId: device.id, provider: "azure", externalId: null },
    ]);
  });

  test("a copy whose row fails to write is destroyed, not left orphaned", async () => {
    const device = await seedOrgAndDevice("/subscriptions/x/.../virtualMachines/cldm-m1-abc123");

    const deleted: string[] = [];
    const { provisioning } = spyProvisioning();
    const recording: ProvisioningService = {
      ...provisioning,
      deleteSnapshotDisk: ({ diskExternalId }) => {
        deleted.push(diskExternalId);
        return Effect.void;
      },
    };

    // Everything real except the insert. `createSnapshot` copies the disks at the provider
    // BEFORE writing the row (deliberately — a row must only exist for a copy that was
    // really made), so this is the window where a database failure used to strand an Azure
    // snapshot nothing could name, find, or ever expire.
    const brokenDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "insert") {
          return () => {
            throw new Error("simulated insert failure");
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as typeof db;

    const dbLayer = Layer.succeed(Db, brokenDb);
    const testLayer = Layer.mergeAll(
      dbLayer,
      Layer.succeed(ProvisioningServiceTag, recording),
      Layer.provide(EventBus.Default, Layer.succeed(Db, db)),
    );

    const result = await Effect.runPromise(
      Effect.either(Effect.provide(createSnapshot(device.id, "manual"), testLayer)),
    );

    // The original failure still reaches the caller — `upgradeDevice` aborts an upgrade on
    // exactly this, and a rollback that swallowed it would let a reimage follow a snapshot
    // that never happened.
    expect(result._tag).toBe("Left");
    // And the copy it made is gone rather than orphaned.
    expect(deleted).toEqual(["snap-1"]);
  });
});
