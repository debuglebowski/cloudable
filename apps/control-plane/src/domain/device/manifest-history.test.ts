import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as schema from "@cloudable/schema";
import { orgs } from "@cloudable/schema";
import { type PostgresJsDatabase, drizzle } from "drizzle-orm/postgres-js";
import { Effect, Layer } from "effect";
import postgres from "postgres";
import { config } from "../../config";
import { Db } from "../../db/layer";
import { EventBus } from "../../services/EventBus";
import { FakeProvisioningServiceLive } from "../../services/ProvisioningService.fake";
import { insertCloudDevices } from "../../test-support/cloud-device";
import { updateOrgPackages } from "../organisation/packages";
import { DeviceService } from "./DeviceService";
import { queryManifestHistory } from "./manifest-history";

// Same convention as `domain/organisation/packages.test.ts`: the shared
// docker-compose Postgres, every test scoped to a fresh random org.
describe("manifest history", () => {
  let sql: ReturnType<typeof postgres>;
  let db: PostgresJsDatabase<typeof schema>;
  let TestLayer: Layer.Layer<DeviceService | Db | EventBus>;

  beforeAll(() => {
    sql = postgres(config.databaseUrl);
    db = drizzle(sql, { schema });
    const dbLayer = Layer.succeed(Db, db);
    const eventBusLayer = EventBus.Default.pipe(Layer.provide(dbLayer));
    TestLayer = Layer.mergeAll(
      eventBusLayer,
      DeviceService.Default.pipe(Layer.provide(FakeProvisioningServiceLive)),
      dbLayer,
    ).pipe(Layer.provide(dbLayer));
  });

  afterAll(async () => {
    await sql.end();
  });

  const run = <A, E>(effect: Effect.Effect<A, E, DeviceService | Db | EventBus>) =>
    Effect.runPromise(Effect.provide(effect, TestLayer));

  async function seedOrg() {
    const [org] = await db
      .insert(orgs)
      .values({ name: `org-${crypto.randomUUID()}` })
      .returning();
    if (!org) throw new Error("seed failed");
    return org;
  }

  async function seedDevice(orgId: string, name: string) {
    const [device] = await insertCloudDevices(db, {
      orgId,
      name,
      provider: "fake",
      region: "eastus",
      sizeSku: "Standard_B2s",
      image: "ubuntu-24.04",
    });
    if (!device) throw new Error("seed failed");
    return device;
  }

  const history = (orgId: string, deviceId: string) =>
    Effect.runPromise(queryManifestHistory(db, { orgId, deviceId }));

  test("records an add, a version change and an exclusion, newest first, with both values", async () => {
    const org = await seedOrg();
    const device = await seedDevice(org.id, "m1");

    await run(
      Effect.gen(function* () {
        const service = yield* DeviceService;
        yield* service.updatePackages({
          deviceId: device.id,
          orgId: org.id,
          upserts: [{ packageName: "ripgrep" }],
          actorPersonId: null,
        });
        yield* service.updatePackages({
          deviceId: device.id,
          orgId: org.id,
          upserts: [{ packageName: "ripgrep", versionPin: "14" }],
          actorPersonId: null,
        });
        yield* service.updatePackages({
          deviceId: device.id,
          orgId: org.id,
          upserts: [{ packageName: "ripgrep", excluded: true }],
          actorPersonId: null,
        });
      }),
    );

    const page = await history(org.id, device.id);

    expect(page.items.map((entry) => entry.packageName)).toEqual(["ripgrep", "ripgrep", "ripgrep"]);
    expect(page.items.every((entry) => entry.scope === "device")).toBe(true);
    // Newest first, so the exclusion leads.
    expect(page.items[0]?.current).toEqual({
      versionPin: "14",
      locked: false,
      excluded: true,
      partOf: null,
      description: null,
      setting: "allowed",
    });
    expect(page.items[1]?.previous).toEqual({
      versionPin: null,
      locked: false,
      excluded: false,
      partOf: null,
      description: null,
      setting: "allowed",
    });
    expect(page.items[1]?.current).toEqual({
      versionPin: "14",
      locked: false,
      excluded: false,
      partOf: null,
      description: null,
      setting: "allowed",
    });
    // An add reads as "had nothing before".
    expect(page.items[2]?.previous).toBeNull();
  });

  test("includes org-scope edits, which change what this device resolves to", async () => {
    const org = await seedOrg();
    const device = await seedDevice(org.id, "m1");

    await run(
      updateOrgPackages({
        orgId: org.id,
        upserts: [{ packageName: "docker", versionPin: "24", locked: false }],
        actor: { actorType: "system", actorId: "test" },
      }),
    );

    const page = await history(org.id, device.id);

    // `org.setting_changed` carries no deviceId, so without this it could
    // never appear on any device's page at all.
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.scope).toBe("org");
    expect(page.items[0]?.packageName).toBe("docker");
  });

  test("never shows another device's edits", async () => {
    const org = await seedOrg();
    const mine = await seedDevice(org.id, "mine");
    const theirs = await seedDevice(org.id, "theirs");

    await run(
      Effect.gen(function* () {
        const service = yield* DeviceService;
        yield* service.updatePackages({
          deviceId: theirs.id,
          orgId: org.id,
          upserts: [{ packageName: "vim" }],
          actorPersonId: null,
        });
      }),
    );

    expect((await history(org.id, mine.id)).items).toHaveLength(0);
    expect((await history(org.id, theirs.id)).items).toHaveLength(1);
  });

  test("a device in another org reads as empty rather than leaking that it exists", async () => {
    const org = await seedOrg();
    const other = await seedOrg();
    const device = await seedDevice(org.id, "m1");

    await run(
      Effect.gen(function* () {
        const service = yield* DeviceService;
        yield* service.updatePackages({
          deviceId: device.id,
          orgId: org.id,
          upserts: [{ packageName: "vim" }],
          actorPersonId: null,
        });
      }),
    );

    expect((await history(other.id, device.id)).items).toHaveLength(0);
  });

  test("a non-package setting change is not manifest history", async () => {
    const org = await seedOrg();
    const device = await seedDevice(org.id, "m1");

    await run(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        yield* bus.publish([
          {
            id: "placeholder",
            type: "device.setting_changed",
            occurredAt: new Date(),
            recordedAt: new Date(),
            orgId: org.id,
            actorType: "person",
            actorId: "person-1",
            deviceId: device.id,
            correlationId: crypto.randomUUID(),
            schemaVersion: 1,
            payload: { key: "logging_tier", previous: 2, current: 3, overridesLevel: "org" },
          },
        ]);
      }),
    );

    expect((await history(org.id, device.id)).items).toHaveLength(0);
  });
});
