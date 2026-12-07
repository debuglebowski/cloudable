import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import net from "node:net";
import type * as schema from "@cloudable/schema";
import {
  events,
  cloudDevices,
  devices,
  integrations,
  orgs,
  people,
  providerCatalogEntries,
  settingValues,
} from "@cloudable/schema";
import { eq, inArray } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { Effect, Layer } from "effect";
import { config } from "../../config";
import { Db } from "../../db/layer";
import { EventBus } from "../../services/EventBus";
import type { ProvisioningService } from "../../services/ProvisioningService";
import { ProvisioningError, ProvisioningServiceTag } from "../../services/ProvisioningService";
import {
  FAKE_CREATE_FAILURE_IMAGE,
  FakeProvisioningServiceLive,
} from "../../services/ProvisioningService.fake";
import { connectAndMigrate } from "../../test-support/db";
import { DeviceService } from "./DeviceService";

// Real Postgres, not a fake — same convention/skip-guard as
// `../config/config.test.ts`: `bun test`/`test:unit` must stay green with no
// DB running. See that file's header comment for the full rationale.
const databaseUrl =
  process.env.DATABASE_URL ?? "postgres://cloudable:cloudable@localhost:5442/cloudable";

function isReachable(hostname: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: hostname, port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.end();
      resolve(true);
    });
    socket.once("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

const { hostname, port } = new URL(databaseUrl);
const postgresReachable = await isReachable(hostname, Number(port) || 5432, 2000);

describe.skipIf(!postgresReachable)("DeviceService (requires Postgres at DATABASE_URL)", () => {
  let close: () => Promise<void>;
  let db: PostgresJsDatabase<typeof schema>;
  let TestLayer: Layer.Layer<DeviceService>;
  const createdOrgIds: string[] = [];

  beforeAll(async () => {
    const conn = await connectAndMigrate(databaseUrl);
    db = conn.db;
    close = conn.close;

    const dbLayer = Layer.succeed(Db, db);
    TestLayer = DeviceService.Default.pipe(
      Layer.provide(
        Layer.mergeAll(
          dbLayer,
          Layer.provide(EventBus.Default, dbLayer),
          FakeProvisioningServiceLive,
        ),
      ),
    );
  });

  afterAll(async () => {
    // `close` (and `db`) are only ever assigned once `connectAndMigrate` in
    // `beforeAll` actually succeeds — if it threw (e.g. a real migration
    // failure, possibly from a concurrent worktree's own unrelated run),
    // both stay unset, and running any of this would just throw a second,
    // more confusing error on top of the real one.
    if (!close) return;
    if (createdOrgIds.length > 0) {
      await db.delete(settingValues).where(inArray(settingValues.scopeId, createdOrgIds));
      await db.delete(integrations).where(inArray(integrations.orgId, createdOrgIds));
      await db.delete(devices).where(inArray(devices.orgId, createdOrgIds));
      await db.delete(people).where(inArray(people.orgId, createdOrgIds));
      await db.delete(orgs).where(inArray(orgs.id, createdOrgIds));
    }
    // `providerCatalogEntries` is global reference data, not org-scoped —
    // same rows a real "Sync from Azure" would produce, so left in place
    // rather than cleaned up (no test asserts row counts against it).
    await close();
  });

  const run = <A, E>(effect: Effect.Effect<A, E, DeviceService>) =>
    Effect.runPromise(Effect.provide(effect, TestLayer));

  async function seedOrg() {
    const [org] = await db
      .insert(orgs)
      .values({ name: `org-${crypto.randomUUID()}` })
      .returning();
    if (!org) throw new Error("seed failed");
    createdOrgIds.push(org.id);
    return org;
  }

  /** `devices.owner_person_id` has a real FK to `people.id`. */
  async function seedPerson(orgId: string) {
    const [person] = await db
      .insert(people)
      .values({ orgId, email: `person-${crypto.randomUUID()}@example.com`, role: "member" })
      .returning();
    if (!person) throw new Error("seed failed");
    return person;
  }

  async function enableProvider(orgId: string, provider: "azure" | "docker" | "fake") {
    await db.insert(integrations).values({ orgId, kind: "cloud", provider, identifier: provider });
  }

  /** Seeds the global, non-org-scoped catalog directly — same shape a real
   * "Sync from Azure" would produce (see provider-catalog.ts's doc comment
   * on why there's no per-org allow-list anymore). */
  async function seedCatalogEntry(
    kind: "region" | "image" | "sku",
    code: string,
    fields: { architecture?: string } = {},
  ) {
    await db
      .insert(providerCatalogEntries)
      .values({ provider: "azure", kind, code, displayName: code, ...fields })
      .onConflictDoNothing();
  }

  test("provider not enabled for the org is rejected", async () => {
    const org = await seedOrg();
    const owner = await seedPerson(org.id);

    const outcome = await run(
      Effect.gen(function* () {
        const svc = yield* DeviceService;
        return yield* Effect.either(
          svc.create({
            orgId: org.id,
            name: "db-prod-00",
            provider: "fake",
            sizeSku: "Standard_D2s_v5",
            image: "ubuntu-24.04",
            ownerPersonId: owner.id,
          }),
        );
      }),
    );

    expect(outcome._tag).toBe("Left");
  });

  test("provider fake/docker: region is null, no catalog check", async () => {
    const org = await seedOrg();
    const owner = await seedPerson(org.id);
    await enableProvider(org.id, "fake");

    const device = await run(
      Effect.gen(function* () {
        const svc = yield* DeviceService;
        return yield* svc.create({
          orgId: org.id,
          name: "db-prod-01",
          provider: "fake",
          sizeSku: "Standard_D2s_v5",
          image: "ubuntu-24.04",
          ownerPersonId: owner.id,
        });
      }),
    );

    expect(device.cloud?.provider).toBe("fake");
    expect(device.cloud?.region).toBeNull();
  });

  test("name omitted: generates a friendly, adjective-noun-hex4 default", async () => {
    const org = await seedOrg();
    const owner = await seedPerson(org.id);
    await enableProvider(org.id, "fake");

    const device = await run(
      Effect.gen(function* () {
        const svc = yield* DeviceService;
        return yield* svc.create({
          orgId: org.id,
          provider: "fake",
          sizeSku: "Standard_D2s_v5",
          image: "ubuntu-24.04",
          ownerPersonId: owner.id,
        });
      }),
    );

    expect(device.name).toMatch(/^[a-z]+-[a-z]+-[0-9a-f]{4}$/);
  });

  test("name blank: same as omitted — generates a default rather than storing an empty string", async () => {
    const org = await seedOrg();
    const owner = await seedPerson(org.id);
    await enableProvider(org.id, "fake");

    const device = await run(
      Effect.gen(function* () {
        const svc = yield* DeviceService;
        return yield* svc.create({
          orgId: org.id,
          name: "   ",
          provider: "fake",
          sizeSku: "Standard_D2s_v5",
          image: "ubuntu-24.04",
          ownerPersonId: owner.id,
        });
      }),
    );

    expect(device.name).toMatch(/^[a-z]+-[a-z]+-[0-9a-f]{4}$/);
  });

  test("name omitted twice in the same org: two different generated names", async () => {
    const org = await seedOrg();
    const owner = await seedPerson(org.id);
    await enableProvider(org.id, "fake");

    const createOne = () =>
      run(
        Effect.gen(function* () {
          const svc = yield* DeviceService;
          return yield* svc.create({
            orgId: org.id,
            provider: "fake",
            sizeSku: "Standard_D2s_v5",
            image: "ubuntu-24.04",
            ownerPersonId: owner.id,
          });
        }),
      );

    const [first, second] = await Promise.all([createOne(), createOne()]);
    expect(first.name).not.toBe(second.name);
  });

  test("provisioning failure: device lands in error state with the failure message on lastError, and a device.provisioning_failed event is recorded", async () => {
    const org = await seedOrg();
    const owner = await seedPerson(org.id);
    await enableProvider(org.id, "fake");

    const device = await run(
      Effect.gen(function* () {
        const svc = yield* DeviceService;
        return yield* svc.create({
          orgId: org.id,
          name: "db-prod-broken",
          provider: "fake",
          sizeSku: "Standard_D2s_v5",
          image: FAKE_CREATE_FAILURE_IMAGE,
          ownerPersonId: owner.id,
        });
      }),
    );

    expect(device.state).toBe("error");
    expect(device.cloud?.lastError).toContain("simulated create failure");

    const deviceEvents = await db.select().from(events).where(eq(events.deviceId, device.id));
    const failureEvent = deviceEvents.find((e) => e.type === "device.provisioning_failed");
    expect(failureEvent).toBeDefined();
    expect(failureEvent?.payload).toEqual({ stage: "create", error: device.cloud?.lastError });
  });

  test("provider fake/docker: a supplied region is rejected — the provider has none", async () => {
    const org = await seedOrg();
    const owner = await seedPerson(org.id);
    await enableProvider(org.id, "docker");

    const outcome = await run(
      Effect.gen(function* () {
        const svc = yield* DeviceService;
        return yield* Effect.either(
          svc.create({
            orgId: org.id,
            name: "db-prod-02",
            provider: "docker",
            region: "eastus",
            sizeSku: "Standard_D2s_v5",
            image: "ubuntu-24.04",
            ownerPersonId: owner.id,
          }),
        );
      }),
    );

    expect(outcome._tag).toBe("Left");
  });

  test("provider azure: region required, rejected when omitted", async () => {
    const org = await seedOrg();
    const owner = await seedPerson(org.id);
    await enableProvider(org.id, "azure");

    const outcome = await run(
      Effect.gen(function* () {
        const svc = yield* DeviceService;
        return yield* Effect.either(
          svc.create({
            orgId: org.id,
            name: "db-prod-03",
            provider: "azure",
            sizeSku: "Standard_D2s_v5",
            image: "ubuntu-24.04",
            ownerPersonId: owner.id,
          }),
        );
      }),
    );

    expect(outcome._tag).toBe("Left");
  });

  test("provider azure: an unrecognized region is rejected", async () => {
    const org = await seedOrg();
    const owner = await seedPerson(org.id);
    await enableProvider(org.id, "azure");
    // Deliberately nothing seeded in providerCatalogEntries for this region.

    const outcome = await run(
      Effect.gen(function* () {
        const svc = yield* DeviceService;
        return yield* Effect.either(
          svc.create({
            orgId: org.id,
            name: "db-prod-04",
            provider: "azure",
            region: "westeurope-unrecognized-test-region",
            sizeSku: "Standard_D2s_v5",
            image: "ubuntu-24.04",
            ownerPersonId: owner.id,
          }),
        );
      }),
    );

    expect(outcome._tag).toBe("Left");
  });

  test("provider azure: an unrecognized image is rejected", async () => {
    const org = await seedOrg();
    const owner = await seedPerson(org.id);
    await enableProvider(org.id, "azure");
    await seedCatalogEntry("region", "westeurope");
    await seedCatalogEntry("sku", "Standard_D2s_v5", { architecture: "x64" });

    const outcome = await run(
      Effect.gen(function* () {
        const svc = yield* DeviceService;
        return yield* Effect.either(
          svc.create({
            orgId: org.id,
            name: "db-prod-06",
            provider: "azure",
            region: "westeurope",
            sizeSku: "Standard_D2s_v5",
            image: "windows-2022",
            ownerPersonId: owner.id,
          }),
        );
      }),
    );

    expect(outcome._tag).toBe("Left");
  });

  test("provider azure: an unrecognized size is rejected", async () => {
    const org = await seedOrg();
    const owner = await seedPerson(org.id);
    await enableProvider(org.id, "azure");
    await seedCatalogEntry("region", "westeurope");
    // Deliberately nothing seeded for this sku code.

    const outcome = await run(
      Effect.gen(function* () {
        const svc = yield* DeviceService;
        return yield* Effect.either(
          svc.create({
            orgId: org.id,
            name: "db-prod-07",
            provider: "azure",
            region: "westeurope",
            sizeSku: "Standard_Unrecognized_Sku_v9",
            image: "ubuntu-24.04",
            ownerPersonId: owner.id,
          }),
        );
      }),
    );

    expect(outcome._tag).toBe("Left");
  });

  test("provider azure: a size whose architecture doesn't match the image's requirement is rejected", async () => {
    const org = await seedOrg();
    const owner = await seedPerson(org.id);
    await enableProvider(org.id, "azure");
    await seedCatalogEntry("region", "westeurope");
    // ubuntu-24.04 requires x64 (UBUNTU_IMAGES) — seed an Arm64 size.
    await seedCatalogEntry("sku", "Standard_D2ps_v6_arm_test", { architecture: "Arm64" });

    const outcome = await run(
      Effect.gen(function* () {
        const svc = yield* DeviceService;
        return yield* Effect.either(
          svc.create({
            orgId: org.id,
            name: "db-prod-08",
            provider: "azure",
            region: "westeurope",
            sizeSku: "Standard_D2ps_v6_arm_test",
            image: "ubuntu-24.04",
            ownerPersonId: owner.id,
          }),
        );
      }),
    );

    expect(outcome._tag).toBe("Left");
    if (outcome._tag === "Left") {
      const message =
        "error" in outcome.left ? outcome.left.error.message : JSON.stringify(outcome.left);
      expect(message).toContain("not compatible");
    }
  });

  test("provider azure: a real, synced region and a compatible size/image are accepted", async () => {
    const org = await seedOrg();
    const owner = await seedPerson(org.id);
    await enableProvider(org.id, "azure");
    await seedCatalogEntry("region", "westeurope");
    await seedCatalogEntry("sku", "Standard_D2s_v5", { architecture: "x64" });

    const device = await run(
      Effect.gen(function* () {
        const svc = yield* DeviceService;
        return yield* svc.create({
          orgId: org.id,
          name: "db-prod-05",
          provider: "azure",
          region: "westeurope",
          sizeSku: "Standard_D2s_v5",
          image: "ubuntu-24.04",
          ownerPersonId: owner.id,
        });
      }),
    );

    expect(device.cloud?.provider).toBe("azure");
    expect(device.cloud?.region).toBe("westeurope");
  });

  // Regression: the real Azure adapter's create() legitimately returns
  // state: "provisioning" (beginCreateOrUpdateAndWait only waits for the ARM
  // deployment to exist, not for the OS to boot) -- this used to be treated as
  // an unrecognized/error outcome, landing every real Azure device in "error"
  // with `provider reported unexpected state "provisioning" after create`, a
  // false failure on an actually-succeeding create. FakeProvisioningServiceLive
  // (used by every other test here) settles straight to "running", so this
  // needs its own one-off provisioning stub to exercise the "provisioning"
  // branch at all.
  test("provider azure: create() reporting 'provisioning' is accepted, not treated as an error", async () => {
    const org = await seedOrg();
    const owner = await seedPerson(org.id);
    await enableProvider(org.id, "azure");
    await seedCatalogEntry("region", "westeurope");
    await seedCatalogEntry("sku", "Standard_D2s_v5", { architecture: "x64" });

    const provisioningStillInProgress: ProvisioningService = {
      snapshot: () => Effect.die("not used in this test"),
      create: (desc) =>
        Effect.succeed({
          deviceId: desc.deviceId,
          state: "provisioning",
          externalId: "azure-vm-in-progress",
        }),
      // Not exercised here — inspection has its own tests. `die` rather than a stub
      // result so an unexpected call fails loudly instead of passing silently.
      snapshotDiskExists: () => Effect.die("not used in this test"),
      deleteSnapshotDisk: () => Effect.die("not used in this test"),
      restoreDataDisk: () => Effect.die("not used in this test"),
      // `createSnapshot` calls this to measure the copy. A provider with nothing readable
      // answers not_found, and the measurement is skipped — which is this fake exactly.
      grantSnapshotRead: () => Effect.fail(new ProvisioningError({ reason: "not_found" })),
      revokeSnapshotRead: () => Effect.die("revokeSnapshotRead not stubbed in this test"),
      archive: () => Effect.die("not used in this test"),
      reconcile: () => Effect.die("not used in this test"),
      reimage: () => Effect.die("not used in this test"),
      restart: () => Effect.die("not used in this test"),
      resize: () => Effect.die("not used in this test"),
      stop: () => Effect.die("not used in this test"),
      start: () => Effect.die("not used in this test"),
      metrics: () => Effect.die("not used in this test"),
    };
    const dbLayer = Layer.succeed(Db, db);
    const layerWithSlowProvisioning = DeviceService.Default.pipe(
      Layer.provide(
        Layer.mergeAll(
          dbLayer,
          Layer.provide(EventBus.Default, dbLayer),
          Layer.succeed(ProvisioningServiceTag, provisioningStillInProgress),
        ),
      ),
    );

    const device = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const svc = yield* DeviceService;
          return yield* svc.create({
            orgId: org.id,
            name: "still-booting",
            provider: "azure",
            region: "westeurope",
            sizeSku: "Standard_D2s_v5",
            image: "ubuntu-24.04",
            ownerPersonId: owner.id,
          });
        }),
        layerWithSlowProvisioning,
      ),
    );

    expect(device.state).toBe("provisioning");
    expect(device.cloud?.lastError).toBeNull();
    // Regression: this used to be left null until a later reconcile pass backfilled
    // it — a pass that (until this same session's fix) could never succeed for a
    // named Azure device, and that managed-identity attestation also keys off
    // (see `services/attestation/managed-identity.ts`). Recorded immediately now.
    const [cloud] = await db
      .select()
      .from(cloudDevices)
      .where(eq(cloudDevices.deviceId, device.id));
    expect(cloud?.externalResourceId).toBe("azure-vm-in-progress");
  });

  test("provider azure: AZURE_MACHINES_LOCATION forces the region, overriding client input entirely", async () => {
    const org = await seedOrg();
    const owner = await seedPerson(org.id);
    await enableProvider(org.id, "azure");
    await seedCatalogEntry("sku", "Standard_D2s_v5", { architecture: "x64" });

    const original = config.azureDevicesLocation;
    // `config` is a plain mutable object (see config.ts's own doc comment —
    // `readonly` is compile-time only), read directly inside
    // `DeviceService.create` rather than injected, so this is the only way
    // to exercise the locked branch without a real deployment env var.
    (config as { azureDevicesLocation: string | null }).azureDevicesLocation = "northeurope";
    try {
      const device = await run(
        Effect.gen(function* () {
          const svc = yield* DeviceService;
          return yield* svc.create({
            orgId: org.id,
            name: "locked-region",
            provider: "azure",
            region: "westeurope", // never even looked up when locked — ignored either way
            sizeSku: "Standard_D2s_v5",
            image: "ubuntu-24.04",
            ownerPersonId: owner.id,
          });
        }),
      );

      expect(device.cloud?.region).toBe("northeurope");
    } finally {
      (config as { azureDevicesLocation: string | null }).azureDevicesLocation = original;
    }
  });
});
