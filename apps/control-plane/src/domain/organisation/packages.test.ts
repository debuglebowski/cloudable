import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as schema from "@cloudable/schema";
import { events, devicePackages, devices, orgs } from "@cloudable/schema";
import { and, eq } from "drizzle-orm";
import { type PostgresJsDatabase, drizzle } from "drizzle-orm/postgres-js";
import { Effect, Layer } from "effect";
import postgres from "postgres";
import { config } from "../../config";
import { Db } from "../../db/layer";
import { EventBus } from "../../services/EventBus";
import { FakeProvisioningServiceLive } from "../../services/ProvisioningService.fake";
import { DeviceService } from "../device/DeviceService";
import { PackageLockConflictError } from "../device/errors";
import { type OrgPackagesError, listOrgPackages, updateOrgPackages } from "./packages";

// Runs against the docker-compose Postgres (already migrated — see
// CLAUDE.md's E2E verification section), same convention as
// `services/ApprovalService.test.ts`: every test scopes its rows by a fresh
// random org, so this doesn't need an isolated container.
describe("org-scope package manifest write path", () => {
  let sql: ReturnType<typeof postgres>;
  let db: PostgresJsDatabase<typeof schema>;
  let TestLayer: Layer.Layer<DeviceService | Db | EventBus>;

  beforeAll(() => {
    sql = postgres(config.databaseUrl);
    db = drizzle(sql, { schema });
    const dbLayer = Layer.succeed(Db, db);
    const eventBusLayer = EventBus.Default.pipe(Layer.provide(dbLayer));
    // Mirrors `layers.ts`'s `buildAppLive`: `DeviceService.Default` needs
    // `EventBus`/`Db` internally (its own `dependencies: [EventBus.Default]`
    // only satisfies that internally, it doesn't re-expose the `EventBus` tag),
    // so `eventBusLayer` is listed both as its own sibling (to expose `EventBus`
    // to `updateOrgPackages`/`listOrgPackages` below) and via the trailing
    // `Layer.provide(dbLayer)` that resolves every sibling's remaining `Db` need.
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

  const runFail = <A, E>(effect: Effect.Effect<A, E, DeviceService | Db | EventBus>) =>
    Effect.runPromise(Effect.provide(Effect.flip(effect), TestLayer));

  async function seedOrg() {
    const [org] = await db
      .insert(orgs)
      .values({ name: `org-${crypto.randomUUID()}` })
      .returning();
    if (!org) throw new Error("seed failed");
    return org;
  }

  async function seedDevice(orgId: string) {
    const [device] = await db
      .insert(devices)
      .values({
        orgId,
        name: "m1",
        provider: "fake",
        region: "eastus",
        sizeSku: "Standard_B2s",
        image: "ubuntu-24.04",
      })
      .returning();
    if (!device) throw new Error("seed failed");
    return device;
  }

  test("an org-scope package with no device-level entry or override becomes the resolved default on a device", async () => {
    const org = await seedOrg();
    const device = await seedDevice(org.id);

    await run(
      updateOrgPackages({
        orgId: org.id,
        upserts: [
          {
            packageName: "docker",
            versionPin: "24",
            locked: false,
            partOf: null,
            description: null,
            setting: "allowed",
          },
        ],
        actor: { actorType: "system", actorId: "test" },
      }),
    );

    const detail = await run(
      Effect.gen(function* () {
        const service = yield* DeviceService;
        return yield* service.getById(device.id, org.id);
      }),
    );

    expect(detail.manifest).toEqual([
      {
        packageName: "docker",
        versionPin: "24",
        locked: false,
        excluded: false,
        partOf: null,
        description: null,
        setting: "allowed",
        source: "org",
        resolvedFromScopeId: org.id,
      },
    ]);
  });

  test("a locked org-scope entry rejects a conflicting device-level override with PackageLockConflictError (422), not a silent no-op", async () => {
    const org = await seedOrg();
    const device = await seedDevice(org.id);

    await run(
      updateOrgPackages({
        orgId: org.id,
        upserts: [
          {
            packageName: "docker",
            versionPin: "24",
            locked: true,
            partOf: null,
            description: null,
            setting: "allowed",
          },
        ],
        actor: { actorType: "system", actorId: "test" },
      }),
    );

    const error = await runFail(
      Effect.gen(function* () {
        const service = yield* DeviceService;
        return yield* service.updatePackages({
          deviceId: device.id,
          orgId: org.id,
          upserts: [{ packageName: "docker", versionPin: "26" }],
        });
      }),
    );

    expect(error).toBeInstanceOf(PackageLockConflictError);
    expect((error as PackageLockConflictError).error.code).toBe("locked_entry_conflict");
    expect((error as PackageLockConflictError).error.details.conflicts).toEqual([
      {
        packageName: "docker",
        lockedAtScope: "org",
        lockedAtScopeId: org.id,
        lockedVersionPin: "24",
      },
    ]);

    // The edit failed atomically — no device-level row was ever written.
    const deviceRows = await db
      .select()
      .from(devicePackages)
      .where(
        and(eq(devicePackages.scopeType, "device"), eq(devicePackages.scopeId, device.id)),
      );
    expect(deviceRows).toEqual([]);
  });

  test("a locked org-scope entry also rejects a device trying to exclude it", async () => {
    const org = await seedOrg();
    const device = await seedDevice(org.id);

    await run(
      updateOrgPackages({
        orgId: org.id,
        upserts: [
          {
            packageName: "docker",
            versionPin: "24",
            locked: true,
            partOf: null,
            description: null,
            setting: "allowed",
          },
        ],
        actor: { actorType: "system", actorId: "test" },
      }),
    );

    // Excluding is an override like changing a version is, so the lock has to
    // stop it too. A device that could opt out of a locked package would make
    // the lock decorative.
    const error = await runFail(
      Effect.gen(function* () {
        const service = yield* DeviceService;
        return yield* service.updatePackages({
          deviceId: device.id,
          orgId: org.id,
          upserts: [{ packageName: "docker", excluded: true }],
        });
      }),
    );

    expect(error).toBeInstanceOf(PackageLockConflictError);

    const deviceRows = await db
      .select()
      .from(devicePackages)
      .where(
        and(eq(devicePackages.scopeType, "device"), eq(devicePackages.scopeId, device.id)),
      );
    expect(deviceRows).toEqual([]);
  });

  test("an unlocked org package can be excluded on one device without touching the org's own entry", async () => {
    const org = await seedOrg();
    const device = await seedDevice(org.id);
    const other = await seedDevice(org.id);

    await run(
      updateOrgPackages({
        orgId: org.id,
        upserts: [
          {
            packageName: "docker",
            versionPin: "24",
            locked: false,
            partOf: null,
            description: null,
            setting: "allowed",
          },
        ],
        actor: { actorType: "system", actorId: "test" },
      }),
    );

    const result = await run(
      Effect.gen(function* () {
        const service = yield* DeviceService;
        return yield* service.updatePackages({
          deviceId: device.id,
          orgId: org.id,
          upserts: [{ packageName: "docker", excluded: true }],
        });
      }),
    );

    expect(result.manifest).toEqual([
      {
        packageName: "docker",
        // The device row carries no version of its own — it exists only to
        // say "not here". Lifting the exclusion deletes the row rather than
        // leaving this null behind to shadow the org's "24" (asserted below).
        versionPin: null,
        locked: false,
        excluded: true,
        partOf: null,
        description: null,
        setting: "allowed",
        source: "device",
        resolvedFromScopeId: device.id,
      },
    ]);

    const lifted = await run(
      Effect.gen(function* () {
        const service = yield* DeviceService;
        return yield* service.updatePackages({
          deviceId: device.id,
          orgId: org.id,
          upserts: [{ packageName: "docker", excluded: false }],
        });
      }),
    );

    // Back to inheriting, version pin and all — not an empty device-level
    // override declaring "any version" forever.
    expect(lifted.manifest).toEqual([
      {
        packageName: "docker",
        versionPin: "24",
        locked: false,
        excluded: false,
        partOf: null,
        description: null,
        setting: "allowed",
        source: "org",
        resolvedFromScopeId: org.id,
      },
    ]);

    // Every other device still resolves the org's entry untouched.
    const otherDetail = await run(
      Effect.gen(function* () {
        const service = yield* DeviceService;
        return yield* service.getById(other.id, org.id);
      }),
    );
    expect(otherDetail.manifest[0]?.excluded).toBe(false);
    expect(otherDetail.manifest[0]?.source).toBe("org");
  });

  test("upserting then removing an org package is reflected by listOrgPackages", async () => {
    const org = await seedOrg();

    await run(
      updateOrgPackages({
        orgId: org.id,
        upserts: [{ packageName: "nodejs", versionPin: "20" }],
        actor: { actorType: "system", actorId: "test" },
      }),
    );
    expect(await run(listOrgPackages(org.id))).toEqual([
      {
        packageName: "nodejs",
        versionPin: "20",
        locked: false,
        partOf: null,
        description: null,
        setting: "allowed",
      },
    ]);

    await run(
      updateOrgPackages({
        orgId: org.id,
        removals: ["nodejs"],
        actor: { actorType: "system", actorId: "test" },
      }),
    );
    expect(await run(listOrgPackages(org.id))).toEqual([]);
  });

  test("editing an org package emits a namespaced org.setting_changed event (level: org)", async () => {
    const org = await seedOrg();

    await run(
      updateOrgPackages({
        orgId: org.id,
        upserts: [{ packageName: "curl", versionPin: null }],
        actor: { actorType: "system", actorId: "test-actor" },
      }),
    );

    const rows = await db.select().from(events).where(eq(events.orgId, org.id));
    expect(rows).toHaveLength(1);
    const [event] = rows;
    expect(event?.type).toBe("org.setting_changed");
    expect(event?.actorId).toBe("test-actor");
    expect(event?.payload).toMatchObject({
      key: "package:curl",
      previous: null,
      // The event stores the lock flag under its first name.
      current: { packageName: "curl", versionPin: null, pinned: false },
      level: "org",
    });
  });

  test("an upsert that omits `locked` preserves an existing entry's lock instead of silently stripping it", async () => {
    const org = await seedOrg();

    await run(
      updateOrgPackages({
        orgId: org.id,
        upserts: [
          {
            packageName: "docker",
            versionPin: "24",
            locked: true,
            partOf: null,
            description: null,
            setting: "allowed",
          },
        ],
        actor: { actorType: "system", actorId: "test" },
      }),
    );

    // Only `versionPin` is sent this time — `locked` is omitted entirely.
    const result = await run(
      updateOrgPackages({
        orgId: org.id,
        upserts: [{ packageName: "docker", versionPin: "26" }],
        actor: { actorType: "system", actorId: "test" },
      }),
    );

    expect(result).toEqual([
      {
        packageName: "docker",
        versionPin: "26",
        locked: true,
        partOf: null,
        description: null,
        setting: "allowed",
      },
    ]);
    expect(await run(listOrgPackages(org.id))).toEqual([
      {
        packageName: "docker",
        versionPin: "26",
        locked: true,
        partOf: null,
        description: null,
        setting: "allowed",
      },
    ]);
  });

  test("listOrgPackages/updateOrgPackages reject a nonexistent org with org_not_found", async () => {
    const bogusOrgId = crypto.randomUUID();

    const listError = await runFail(listOrgPackages(bogusOrgId));
    expect((listError as OrgPackagesError).reason).toBe("org_not_found");

    const updateError = await runFail(
      updateOrgPackages({
        orgId: bogusOrgId,
        upserts: [{ packageName: "docker" }],
        actor: { actorType: "system", actorId: "test" },
      }),
    );
    expect((updateError as OrgPackagesError).reason).toBe("org_not_found");
  });
});
