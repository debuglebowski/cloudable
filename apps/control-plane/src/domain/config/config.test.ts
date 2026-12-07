import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import net from "node:net";
import { VULNERABILITY_SCAN_SETTING_KEYS } from "@cloudable/contracts";
import type * as schema from "@cloudable/schema";
import { events, devices, orgs, people, sessions, settingValues } from "@cloudable/schema";
import { and, eq, inArray, or } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { Effect, Layer } from "effect";
import postgres from "postgres";
import { Db } from "../../db/layer";
import { handleImportConfig, handlePatchSetting } from "../../http/handlers/config";
import { EventBus } from "../../services/EventBus";
import { FakeProvisioningServiceLive } from "../../services/ProvisioningService.fake";
import { connectAndMigrate } from "../../test-support/db";
import { TunnelServer } from "../../tunnel/server";
import { TunnelSignal } from "../../tunnel/signal";
import { DeviceService } from "../device/DeviceService";
import { ACCESS_METHODS_ENABLED_KEY } from "../device/settings";
import { getOrgSettings, updateOrgSettings } from "../organisation/settings";
import { AdminRoleRequiredError } from "../people/authorization";
import { EVENTS_RETENTION_DAYS_KEY, EVENTS_RETENTION_INVALID_REASON } from "../retention/policy";
import { applySettingChange } from "./apply-setting-change";
import { InvalidScopeError, InvalidSettingValueError, LockedSettingError } from "./errors";

// This suite runs against a real Postgres — the behaviour under test is the
// interaction between `settingValues`, `devices.desiredStateVersion`, and
// the append-only `events` table, which a fake/in-memory store would paper
// over. It deliberately does NOT use `@testcontainers/postgresql` (see
// `../../../test/testcontainers.ts`): `.start()` hangs indefinitely under
// Bun in this sandbox — a known upstream incompatibility
// (oven-sh/bun#21342, testcontainers-node#974), not something to debug
// here. Instead it connects to the same docker-compose Postgres the repo's
// own E2E verification uses (`DATABASE_URL`, defaulting to the
// docker-compose value), and skips itself entirely unless that instance is
// both reachable AND already migrated to include this unit's column —
// `bun test`/`test:unit` must stay green with no DB running, and must not
// fail against a stray/unmigrated Postgres that merely happens to be
// listening on the conventional port (observed in this multi-agent sandbox,
// where several concurrent worktrees' own Postgres containers can be
// reachable on the same host at once).
//
// To actually exercise this suite: `docker compose up -d` at the repo root,
// `bun run db:migrate`, then run this file.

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

async function hasDesiredStateVersionColumn(url: string): Promise<boolean> {
  const probeSql = postgres(url, { connect_timeout: 2, max: 1 });
  try {
    const rows = await probeSql`
      select 1 from information_schema.columns
      where table_name = 'devices' and column_name = 'desired_state_version'
    `;
    return rows.length > 0;
  } catch {
    return false;
  } finally {
    await probeSql.end({ timeout: 1 });
  }
}

const { hostname, port } = new URL(databaseUrl);
const postgresReachable =
  (await isReachable(hostname, Number(port) || 5432, 2000)) &&
  (await hasDesiredStateVersionColumn(databaseUrl));

describe.skipIf(!postgresReachable)("config (requires Postgres at DATABASE_URL)", () => {
  let close: () => Promise<void>;
  let db: PostgresJsDatabase<typeof schema>;
  let envLayer: Layer.Layer<Db | EventBus | TunnelServer>;
  let deviceLayer: Layer.Layer<DeviceService>;
  const createdOrgIds: string[] = [];
  const createdDeviceIds: string[] = [];

  beforeAll(async () => {
    const conn = await connectAndMigrate(databaseUrl);
    db = conn.db;
    close = conn.close;

    const dbLayer = Layer.succeed(Db, db);
    const eventBusLayer = EventBus.Default.pipe(Layer.provide(dbLayer));
    const tunnelSignalLayer = TunnelSignal.Default;
    const tunnelLayer = TunnelServer.Default.pipe(
      Layer.provide(Layer.mergeAll(dbLayer, eventBusLayer, tunnelSignalLayer)),
    );
    envLayer = Layer.mergeAll(dbLayer, eventBusLayer, tunnelLayer);
    deviceLayer = Layer.provide(
      DeviceService.Default,
      Layer.mergeAll(dbLayer, FakeProvisioningServiceLive),
    );
  });

  afterAll(async () => {
    // See the identical comment in `DeviceService.test.ts`'s own `afterAll`
    // — `close`/`db` are unset if `connectAndMigrate` in `beforeAll` threw.
    if (!close) return;
    if (createdOrgIds.length > 0 || createdDeviceIds.length > 0) {
      await db.delete(sessions).where(inArray(sessions.orgId, createdOrgIds));
      await db
        .delete(settingValues)
        .where(
          or(
            inArray(settingValues.scopeId, createdOrgIds),
            inArray(settingValues.scopeId, createdDeviceIds),
          ),
        );
      await db.delete(devices).where(inArray(devices.orgId, createdOrgIds));
      await db.delete(people).where(inArray(people.orgId, createdOrgIds));
      await db.delete(orgs).where(inArray(orgs.id, createdOrgIds));
    }
    await close();
  });

  const run = <A, E>(effect: Effect.Effect<A, E, Db | EventBus | TunnelServer>) =>
    Effect.runPromise(Effect.provide(effect, envLayer));

  const runDeviceService = <A, E>(effect: Effect.Effect<A, E, DeviceService>) =>
    Effect.runPromise(Effect.provide(effect, deviceLayer));

  async function seedOrg() {
    const [org] = await db
      .insert(orgs)
      .values({ name: `org-${crypto.randomUUID()}` })
      .returning();
    if (!org) throw new Error("seed failed");
    createdOrgIds.push(org.id);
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
        state: "running",
      })
      .returning();
    if (!device) throw new Error("seed failed");
    createdDeviceIds.push(device.id);
    return device;
  }

  /** An open (not-yet-ended) `sessions` row, as if a live web-terminal session were attached. */
  async function seedOpenSession(orgId: string, deviceId: string) {
    const [session] = await db
      .insert(sessions)
      .values({
        orgId,
        deviceId,
        personId: crypto.randomUUID(),
        method: "terminal",
        osUser: "ubuntu",
      })
      .returning();
    if (!session) throw new Error("seed failed");
    return session;
  }

  describe("applySettingChange", () => {
    test("rejects logging tier 3 (it does not exist) at org and device scope, writing nothing", async () => {
      const org = await seedOrg();
      const device = await seedDevice(org.id);

      for (const [scopeType, scopeId] of [
        ["org", org.id],
        ["device", device.id],
      ] as const) {
        const result = await run(
          Effect.either(
            applySettingChange({
              orgId: org.id,
              scopeType,
              scopeId,
              key: "logging_tier",
              value: 3,
              actorType: "person",
              actorId: "person-1",
              correlationId: crypto.randomUUID(),
            }),
          ),
        );
        expect(result._tag).toBe("Left");
        if (result._tag === "Left") expect(result.left).toBeInstanceOf(InvalidSettingValueError);
      }

      const rows = await db
        .select()
        .from(settingValues)
        .where(
          and(
            eq(settingValues.key, "logging_tier"),
            inArray(settingValues.scopeId, [org.id, device.id]),
          ),
        );
      expect(rows).toHaveLength(0);
      const orgEvents = await db.select().from(events).where(eq(events.orgId, org.id));
      expect(orgEvents).toHaveLength(0);
    });

    test("event retention takes a whole number of days at or above the floor, at org scope only, and writes nothing otherwise", async () => {
      const org = await seedOrg();
      const device = await seedDevice(org.id);
      const attempt = (scopeType: "org" | "device", scopeId: string, value: unknown) =>
        run(
          Effect.either(
            applySettingChange({
              orgId: org.id,
              scopeType,
              scopeId,
              key: EVENTS_RETENTION_DAYS_KEY,
              value,
              actorType: "person",
              actorId: "person-1",
              correlationId: crypto.randomUUID(),
            }),
          ),
        );

      for (const bad of [89, 0, -5, 120.5, "365", null]) {
        const result = await attempt("org", org.id, bad);
        expect(result._tag).toBe("Left");
        if (result._tag === "Left") expect(result.left).toBeInstanceOf(InvalidSettingValueError);
      }
      // The sweep reads the org row only, so a device row would look active and do nothing.
      const onDevice = await attempt("device", device.id, 365);
      expect(onDevice._tag).toBe("Left");
      if (onDevice._tag === "Left") expect(onDevice.left).toBeInstanceOf(InvalidScopeError);

      const keyRows = () =>
        db
          .select()
          .from(settingValues)
          .where(
            and(
              eq(settingValues.key, EVENTS_RETENTION_DAYS_KEY),
              inArray(settingValues.scopeId, [org.id, device.id]),
            ),
          );
      expect(await keyRows()).toHaveLength(0);
      expect(await db.select().from(events).where(eq(events.orgId, org.id))).toHaveLength(0);

      const accepted = await attempt("org", org.id, 90);
      expect(accepted._tag).toBe("Right");
      const [row] = await keyRows();
      expect(row?.value).toBe(90);
    });

    test("editing an org-scope setting is inert: no device or reconcile side-effects", async () => {
      const org = await seedOrg();
      const device = await seedDevice(org.id);
      const correlationId = crypto.randomUUID();

      const result = await run(
        applySettingChange({
          orgId: org.id,
          scopeType: "org",
          scopeId: org.id,
          key: "log_tier",
          value: 2,
          actorType: "person",
          actorId: "person-1",
          correlationId,
        }),
      );

      expect(result.previous).toBeNull();
      expect(result.current).toBe(2);

      const [row] = await db.select().from(settingValues).where(eq(settingValues.key, "log_tier"));
      expect(row?.value).toBe(2);

      // Inert: the device in the same org is untouched.
      const [refetchedDevice] = await db
        .select()
        .from(devices)
        .where(eq(devices.id, device.id));
      expect(refetchedDevice?.desiredStateVersion).toBe(0);

      // Exactly one event, org.setting_changed, with the right payload shape.
      const orgEvents = await db
        .select()
        .from(events)
        .where(eq(events.correlationId, correlationId));
      expect(orgEvents).toHaveLength(1);
      expect(orgEvents[0]?.type).toBe("org.setting_changed");
      expect(orgEvents[0]?.payload).toEqual({
        key: "log_tier",
        previous: null,
        current: 2,
        level: "org",
      });
    });

    test("editing a device-scope setting is inert and reports what it overrides", async () => {
      const org = await seedOrg();
      const device = await seedDevice(org.id);
      const correlationId = crypto.randomUUID();

      const result = await run(
        applySettingChange({
          orgId: org.id,
          scopeType: "device",
          scopeId: device.id,
          key: "log_tier",
          value: 3,
          actorType: "person",
          actorId: "person-1",
          correlationId,
        }),
      );

      expect(result.previous).toBeNull();
      expect(result.current).toBe(3);

      const [refetchedDevice] = await db
        .select()
        .from(devices)
        .where(eq(devices.id, device.id));
      expect(refetchedDevice?.desiredStateVersion).toBe(0);

      const deviceEvents = await db
        .select()
        .from(events)
        .where(eq(events.correlationId, correlationId));
      expect(deviceEvents).toHaveLength(1);
      expect(deviceEvents[0]?.type).toBe("device.setting_changed");
      expect(deviceEvents[0]?.deviceId).toBe(device.id);
      expect(deviceEvents[0]?.payload).toEqual({
        key: "log_tier",
        previous: null,
        current: 3,
        overridesLevel: "org",
      });
    });

    test("overriding a locked org-level package manifest entry is rejected", async () => {
      const org = await seedOrg();
      const device = await seedDevice(org.id);

      await run(
        applySettingChange({
          orgId: org.id,
          scopeType: "org",
          scopeId: org.id,
          key: "packages",
          value: [{ package: "docker" }],
          locked: true,
          actorType: "person",
          actorId: "person-1",
          correlationId: crypto.randomUUID(),
        }),
      );

      const error = await run(
        applySettingChange({
          orgId: org.id,
          scopeType: "device",
          scopeId: device.id,
          key: "packages",
          value: [{ package: "docker", version: "24" }],
          actorType: "person",
          actorId: "person-1",
          correlationId: crypto.randomUUID(),
        }).pipe(Effect.flip),
      );

      expect(error).toBeInstanceOf(LockedSettingError);
      expect(error).toMatchObject({
        key: "packages",
        lockedAtScopeType: "org",
        lockedAtScopeId: org.id,
      });

      // No device-scope row was written.
      const deviceRows = await db
        .select()
        .from(settingValues)
        .where(eq(settingValues.scopeType, "device"));
      expect(deviceRows.find((r) => r.key === "packages")).toBeUndefined();
    });

    test("the locked flag is a device-scope no-op — it's an org-scope-only concept", async () => {
      const org = await seedOrg();
      const device = await seedDevice(org.id);

      await run(
        applySettingChange({
          orgId: org.id,
          scopeType: "device",
          scopeId: device.id,
          key: "log_tier",
          value: 1,
          locked: true,
          actorType: "person",
          actorId: "person-1",
          correlationId: crypto.randomUUID(),
        }),
      );

      const [row] = await db
        .select()
        .from(settingValues)
        .where(and(eq(settingValues.scopeType, "device"), eq(settingValues.scopeId, device.id)));
      expect(row?.locked).toBe(false);
    });

    // Disabling terminates live sessions — not merely refuses
    // new ones. This is the gap this test closes: `applySettingChange` (the one
    // shared write path behind both the PATCH endpoint and Git import) must
    // itself call `TunnelServer.terminateSessionsForDevice`, not leave it
    // wired to nothing but its own test.
    test("disabling web terminal at device scope ends that device's open sessions", async () => {
      const org = await seedOrg();
      const device = await seedDevice(org.id);
      const session = await seedOpenSession(org.id, device.id);
      const correlationId = crypto.randomUUID();

      await run(
        applySettingChange({
          orgId: org.id,
          scopeType: "device",
          scopeId: device.id,
          key: ACCESS_METHODS_ENABLED_KEY,
          value: { webTerminal: false, ssh: true },
          actorType: "person",
          actorId: "person-1",
          correlationId,
        }),
      );

      const [refetchedSession] = await db
        .select()
        .from(sessions)
        .where(eq(sessions.id, session.id));
      expect(refetchedSession?.endedAt).not.toBeNull();

      const sessionEndedEvents = await db
        .select()
        .from(events)
        .where(and(eq(events.type, "access.session_ended"), eq(events.deviceId, device.id)));
      expect(sessionEndedEvents).toHaveLength(1);
    });

    test("re-enabling web terminal never terminates anything", async () => {
      const org = await seedOrg();
      const device = await seedDevice(org.id);
      const session = await seedOpenSession(org.id, device.id);

      await run(
        applySettingChange({
          orgId: org.id,
          scopeType: "device",
          scopeId: device.id,
          key: ACCESS_METHODS_ENABLED_KEY,
          value: { webTerminal: true, ssh: true },
          actorType: "person",
          actorId: "person-1",
          correlationId: crypto.randomUUID(),
        }),
      );

      const [refetchedSession] = await db
        .select()
        .from(sessions)
        .where(eq(sessions.id, session.id));
      expect(refetchedSession?.endedAt).toBeNull();
    });

    test("disabling web terminal at org scope ends sessions on every device without its own override, but spares one that overrides it back on", async () => {
      const org = await seedOrg();
      const inheritingDevice = await seedDevice(org.id);
      const overriddenDevice = await seedDevice(org.id);

      // `overriddenDevice` explicitly keeps web terminal on, overriding
      // whatever the org is about to set — its own row always wins
      // resolution, so the org-level change below must not touch it.
      await run(
        applySettingChange({
          orgId: org.id,
          scopeType: "device",
          scopeId: overriddenDevice.id,
          key: ACCESS_METHODS_ENABLED_KEY,
          value: { webTerminal: true, ssh: true },
          actorType: "person",
          actorId: "person-1",
          correlationId: crypto.randomUUID(),
        }),
      );

      const inheritingSession = await seedOpenSession(org.id, inheritingDevice.id);
      const overriddenSession = await seedOpenSession(org.id, overriddenDevice.id);

      await run(
        applySettingChange({
          orgId: org.id,
          scopeType: "org",
          scopeId: org.id,
          key: ACCESS_METHODS_ENABLED_KEY,
          value: { webTerminal: false, ssh: true },
          actorType: "person",
          actorId: "person-1",
          correlationId: crypto.randomUUID(),
        }),
      );

      const [refetchedInheriting] = await db
        .select()
        .from(sessions)
        .where(eq(sessions.id, inheritingSession.id));
      expect(refetchedInheriting?.endedAt).not.toBeNull();

      const [refetchedOverridden] = await db
        .select()
        .from(sessions)
        .where(eq(sessions.id, overriddenSession.id));
      expect(refetchedOverridden?.endedAt).toBeNull();
    });

    test("re-saving an already-disabled access setting does not re-terminate", async () => {
      const org = await seedOrg();
      const device = await seedDevice(org.id);

      await run(
        applySettingChange({
          orgId: org.id,
          scopeType: "device",
          scopeId: device.id,
          key: ACCESS_METHODS_ENABLED_KEY,
          value: { webTerminal: false, ssh: true },
          actorType: "person",
          actorId: "person-1",
          correlationId: crypto.randomUUID(),
        }),
      );

      // A session that starts only *after* the disable — as if minted through
      // some other, buggier path — must be untouched by a second, redundant
      // "disable" write; only a true enabled→disabled transition terminates.
      const session = await seedOpenSession(org.id, device.id);

      await run(
        applySettingChange({
          orgId: org.id,
          scopeType: "device",
          scopeId: device.id,
          key: ACCESS_METHODS_ENABLED_KEY,
          value: { webTerminal: false, ssh: true },
          actorType: "person",
          actorId: "person-1",
          correlationId: crypto.randomUUID(),
        }),
      );

      const [refetchedSession] = await db
        .select()
        .from(sessions)
        .where(eq(sessions.id, session.id));
      expect(refetchedSession?.endedAt).toBeNull();
    });
  });

  describe("PATCH and import parity", () => {
    test("handlePatchSetting and handleImportConfig produce byte-identical *.setting_changed payloads for an equivalent change", async () => {
      const org = await seedOrg();
      const deviceA = await seedDevice(org.id);
      const deviceB = await seedDevice(org.id);
      const currentUser = {
        orgId: org.id,
        personId: "person-1",
        email: "person-1@example.com",
        role: "owner",
        approver: false,
      };

      await run(
        handlePatchSetting(
          {
            scopeType: "device",
            scopeId: deviceA.id,
            key: "example_key",
            value: { foo: "bar" },
          },
          currentUser,
        ),
      );

      await run(
        handleImportConfig(
          {
            entries: [
              {
                scopeType: "device",
                scopeId: deviceB.id,
                key: "example_key",
                value: { foo: "bar" },
              },
            ],
          },
          currentUser,
        ),
      );

      const [eventA] = await db.select().from(events).where(eq(events.deviceId, deviceA.id));
      const [eventB] = await db.select().from(events).where(eq(events.deviceId, deviceB.id));

      expect(eventA?.type).toBe("device.setting_changed");
      expect(eventB?.type).toBe("device.setting_changed");
      // Same logical change, same resulting payload — both entry points call
      // the exact same `applySettingChange` function.
      expect(eventA?.payload).toEqual(eventB?.payload);
      expect(eventA?.payload).toEqual({
        key: "example_key",
        previous: null,
        current: { foo: "bar" },
        overridesLevel: "org",
      });
    });
  });

  describe("updateOrgSettings", () => {
    test("routes org-scoped writes through applySettingChange: same event a direct call would produce", async () => {
      const orgA = await seedOrg();
      const orgB = await seedOrg();

      await run(
        updateOrgSettings({
          orgId: orgA.id,
          loggingTier: 1,
          actor: { actorType: "person", actorId: "person-1" },
        }),
      );

      // The exact same call `updateOrgSettings` now makes internally,
      // issued directly against a second org.
      await run(
        applySettingChange({
          orgId: orgB.id,
          scopeType: "org",
          scopeId: orgB.id,
          key: "logging_tier",
          value: 1,
          actorType: "person",
          actorId: "person-1",
          correlationId: crypto.randomUUID(),
        }),
      );

      const [eventA] = await db.select().from(events).where(eq(events.orgId, orgA.id));
      const [eventB] = await db.select().from(events).where(eq(events.orgId, orgB.id));

      expect(eventA?.type).toBe("org.setting_changed");
      expect(eventA?.payload).toEqual(eventB?.payload);
      expect(eventA?.payload).toEqual({
        key: "logging_tier",
        previous: null,
        current: 1,
        level: "org",
      });
    });

    test("a PATCH touching multiple keys shares one correlationId across their events, same as one PATCH /config/settings call", async () => {
      const org = await seedOrg();

      await run(
        updateOrgSettings({
          orgId: org.id,
          loggingTier: 1,
          retentionDefaultDays: 90,
          actor: { actorType: "system", actorId: "system" },
        }),
      );

      const rows = await db.select().from(events).where(eq(events.orgId, org.id));
      expect(rows).toHaveLength(2);
      expect(new Set(rows.map((r) => r.correlationId)).size).toBe(1);
      expect(rows.every((r) => r.type === "org.setting_changed")).toBe(true);
    });

    test("rejects the whole PATCH before writing anything when one field fails validation, even if an earlier field would have succeeded", async () => {
      const org = await seedOrg();

      const error = await run(
        updateOrgSettings({
          orgId: org.id,
          approvalModes: { break_glass: "dual" },
          retentionDefaultDays: -5,
          actor: { actorType: "person", actorId: "person-1" },
        }).pipe(Effect.flip),
      );

      expect(error).toMatchObject({ reason: "retention_days_must_be_a_positive_integer" });

      // Nothing committed — not the settingValues row, and no event either.
      const [row] = await db
        .select()
        .from(settingValues)
        .where(
          and(
            eq(settingValues.scopeId, org.id),
            eq(settingValues.key, "approval_mode:break_glass"),
          ),
        );
      expect(row).toBeUndefined();
      const rows = await db.select().from(events).where(eq(events.orgId, org.id));
      expect(rows).toHaveLength(0);
    });

    test("previously-silent approval-mode and retention-days writes now emit org.setting_changed (the gap this unit closes)", async () => {
      const org = await seedOrg();

      await run(
        updateOrgSettings({
          orgId: org.id,
          approvalModes: { break_glass: "dual" },
          retentionDefaultDays: 45,
          actor: { actorType: "person", actorId: "person-1" },
        }),
      );

      const rows = await db.select().from(events).where(eq(events.orgId, org.id));
      const keys = rows.map((r) => (r.payload as { key: string }).key).sort();
      expect(keys).toEqual(["approval_mode:break_glass", "archive.retentionDays"]);
    });
  });

  describe("event retention in the org settings view", () => {
    const actor = { actorType: "person", actorId: "person-1" } as const;

    test("defaults to 365, round-trips, leaves the snapshot window alone, and rejects a value below the floor with nothing written", async () => {
      const org = await seedOrg();

      expect((await run(getOrgSettings(org.id))).eventRetentionDays).toBe(365);

      const updated = await run(
        updateOrgSettings({ orgId: org.id, eventRetentionDays: 180, actor }),
      );
      expect(updated.eventRetentionDays).toBe(180);
      // A separate setting: the snapshot window keeps its own default.
      expect(updated.retentionDefaultDays).toBe(30);

      const error = await run(
        updateOrgSettings({ orgId: org.id, eventRetentionDays: 60, actor }).pipe(Effect.flip),
      );
      expect(error).toMatchObject({ reason: EVENTS_RETENTION_INVALID_REASON });
      expect((await run(getOrgSettings(org.id))).eventRetentionDays).toBe(180);

      const rows = await db.select().from(events).where(eq(events.orgId, org.id));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.type).toBe("org.setting_changed");
      expect(rows[0]?.payload).toEqual({
        key: EVENTS_RETENTION_DAYS_KEY,
        previous: null,
        current: 180,
        level: "org",
      });
    });

    test("shows the window the sweep will really apply when a stored value is below the floor", async () => {
      const org = await seedOrg();
      // Written around validation, as a hand-edited row would be.
      await db.insert(settingValues).values({
        scopeType: "org",
        scopeId: org.id,
        key: EVENTS_RETENTION_DAYS_KEY,
        value: 5,
        source: "org",
      });

      expect((await run(getOrgSettings(org.id))).eventRetentionDays).toBe(90);
    });
  });

  describe("DeviceService.updatePackages", () => {
    test("emits device.setting_changed built from the exact same shape applySettingChange uses for a device-scope change", async () => {
      const org = await seedOrg();
      const deviceA = await seedDevice(org.id);
      const deviceB = await seedDevice(org.id);

      // The real device package-manifest write path (PATCH
      // /api/v1/devices/:id/packages) — package-manifest entries live in
      // their own `devicePackages` table, not `settingValues` (see
      // docs/inheritance.md: "packageName IS the setting key" but the
      // storage is scope-generic and set-shaped, deliberately not a row
      // inside settingValues), so this cannot literally call
      // `applySettingChange` without either corrupting that table's role
      // as the single source of truth for `resolveManifest`/reconcile/
      // compliance, or writing a second, drifting settingValues row nothing
      // reads. What IS shared, and asserted here, is the event: both this
      // and `applySettingChange`'s device branch build their
      // `device.setting_changed` event via the one `deviceSettingChangedEvent`
      // helper (`domain/device/events.ts`), so the audit trail shape can
      // never drift apart between the two.
      await runDeviceService(
        Effect.gen(function* () {
          const deviceService = yield* DeviceService;
          yield* deviceService.updatePackages({
            deviceId: deviceA.id,
            orgId: org.id,
            upserts: [{ packageName: "docker", versionPin: "24", locked: false }],
            actorPersonId: null,
          });
        }),
      );

      await run(
        applySettingChange({
          orgId: org.id,
          scopeType: "device",
          scopeId: deviceB.id,
          key: "docker",
          value: { versionPin: "24", locked: false },
          actorType: "system",
          actorId: "system",
          correlationId: crypto.randomUUID(),
        }),
      );

      const [eventA] = await db.select().from(events).where(eq(events.deviceId, deviceA.id));
      const [eventB] = await db.select().from(events).where(eq(events.deviceId, deviceB.id));

      expect(eventA?.type).toBe("device.setting_changed");
      expect(eventB?.type).toBe("device.setting_changed");
      // Same fields. `overridesLevel` differs by one pre-existing convention
      // (DeviceService reports "none" when no prior resolved value exists
      // anywhere in the chain; applySettingChange defaults to "org").
      expect(Object.keys(eventA?.payload as object).sort()).toEqual(
        Object.keys(eventB?.payload as object).sort(),
      );
      // The manifest path namespaces its key `package:<name>`, matching the
      // org-scope write path. That prefix is what `logging/tier-filter.ts`
      // recognises to never drop a manifest edit, and what the manifest-history
      // query selects on — a bare key could not be told apart from a real
      // setting like `logging_tier`. A generic setting change (eventB) keeps
      // its own key untouched.
      expect(eventA?.payload).toEqual({
        key: "package:docker",
        previous: null,
        current: {
          versionPin: "24",
          // The event stores the lock flag under its first name.
          pinned: false,
          excluded: false,
          partOf: null,
          description: null,
          setting: "allowed",
        },
        overridesLevel: "none",
      });
      expect(eventB?.payload).toEqual({
        key: "docker",
        previous: null,
        current: { versionPin: "24", locked: false },
        overridesLevel: "org",
      });
    });
  });
  describe("vulnerability scan settings", () => {
    const KEYS = VULNERABILITY_SCAN_SETTING_KEYS;

    async function seedPerson(
      orgId: string,
      role: string,
      options: { active?: boolean } = {},
    ): Promise<string> {
      const [person] = await db
        .insert(people)
        .values({
          orgId,
          email: `p-${crypto.randomUUID()}@test.local`,
          role,
          active: options.active ?? true,
        })
        .returning();
      if (!person) throw new Error("seed failed");
      return person.id;
    }

    // One owner per org, made the first time it is needed. Writing these settings takes an admin,
    // so a test that is not about permission acts as one.
    const ownerByOrg = new Map<string, string>();
    const ownerOf = async (orgId: string): Promise<string> => {
      const existing = ownerByOrg.get(orgId);
      if (existing) return existing;
      const created = await seedPerson(orgId, "owner");
      ownerByOrg.set(orgId, created);
      return created;
    };

    const writeAs = async (
      actor: { type: "person" | "system"; id: string },
      orgId: string,
      key: string,
      value: unknown,
      scopeId = orgId,
      scopeType: "org" | "device" = "org",
    ) =>
      run(
        Effect.either(
          applySettingChange({
            orgId,
            scopeType,
            scopeId,
            key,
            value,
            actorType: actor.type,
            actorId: actor.id,
            correlationId: crypto.randomUUID(),
          }),
        ),
      );

    const write = async (
      orgId: string,
      key: string,
      value: unknown,
      scopeId = orgId,
      scopeType: "org" | "device" = "org",
    ) =>
      writeAs({ type: "person", id: await ownerOf(orgId) }, orgId, key, value, scopeId, scopeType);

    const versionOf = async (deviceId: string) => {
      const [row] = await db.select().from(devices).where(eq(devices.id, deviceId));
      return row?.desiredStateVersion;
    };

    test("every key refuses a device-scope write, writing nothing", async () => {
      const org = await seedOrg();
      const device = await seedDevice(org.id);
      for (const key of Object.values(KEYS)) {
        const result = await write(org.id, key, true, device.id, "device");
        expect(result._tag).toBe("Left");
        if (result._tag === "Left") expect(result.left).toBeInstanceOf(InvalidScopeError);
      }
      const rows = await db
        .select()
        .from(settingValues)
        .where(eq(settingValues.scopeId, device.id));
      expect(rows).toHaveLength(0);
    });

    test("rejects an invalid value for each key, writing nothing and emitting nothing", async () => {
      const org = await seedOrg();
      const invalid: Array<[string, unknown]> = [
        [KEYS.enabled, "yes"],
        [KEYS.scanner, "grype"],
        [KEYS.scope, "libraries"],
        [KEYS.scanDays, []],
        [KEYS.scanTimeUtc, "25:00"],
        [KEYS.remediationDaysCritical, 0],
        [KEYS.remediationDaysHigh, 1000],
        [KEYS.dbRepository, "https://registry.example.com/db"],
      ];
      for (const [key, value] of invalid) {
        const result = await write(org.id, key, value);
        expect(result._tag).toBe("Left");
        if (result._tag === "Left") expect(result.left).toBeInstanceOf(InvalidSettingValueError);
      }
      const rows = await db.select().from(settingValues).where(eq(settingValues.scopeId, org.id));
      expect(rows).toHaveLength(0);
      expect(await db.select().from(events).where(eq(events.orgId, org.id))).toHaveLength(0);
    });

    test("turning scanning on is an audited org.setting_changed event naming who did it", async () => {
      const org = await seedOrg();
      const result = await write(org.id, KEYS.enabled, true);
      expect(result._tag).toBe("Right");

      const recorded = await db.select().from(events).where(eq(events.orgId, org.id));
      expect(recorded).toHaveLength(1);
      expect(recorded[0]?.type).toBe("org.setting_changed");
      expect(recorded[0]?.actorType).toBe("person");
      expect(recorded[0]?.actorId).toBe(ownerByOrg.get(org.id) ?? "no owner was made");
      expect(recorded[0]?.payload).toEqual({
        key: KEYS.enabled,
        previous: null,
        current: true,
        level: "org",
      });
    });

    describe("who may change them", () => {
      const refusalIn = async (
        actor: { type: "person" | "system"; id: string },
        orgId: string,
        key: string = KEYS.enabled,
        value: unknown = true,
      ) => writeAs(actor, orgId, key, value);

      test("a member is refused, and nothing is written, versioned or recorded", async () => {
        const org = await seedOrg();
        const device = await seedDevice(org.id);
        const member = await seedPerson(org.id, "member");

        for (const key of Object.values(KEYS)) {
          const result = await refusalIn({ type: "person", id: member }, org.id, key, true);
          expect(result._tag).toBe("Left");
          if (result._tag === "Left") expect(result.left).toBeInstanceOf(AdminRoleRequiredError);
        }
        expect(
          await db.select().from(settingValues).where(eq(settingValues.scopeId, org.id)),
        ).toHaveLength(0);
        expect(await db.select().from(events).where(eq(events.orgId, org.id))).toHaveLength(0);
        expect(await versionOf(device.id)).toBe(0);
      });

      test("an owner and an admin may", async () => {
        const org = await seedOrg();
        const owner = await seedPerson(org.id, "owner");
        const admin = await seedPerson(org.id, "admin");
        expect((await refusalIn({ type: "person", id: owner }, org.id))._tag).toBe("Right");
        expect(
          (await refusalIn({ type: "person", id: admin }, org.id, KEYS.scanTimeUtc, "05:00"))._tag,
        ).toBe("Right");
      });

      test("the role must match exactly: a lookalike is not an admin", async () => {
        const org = await seedOrg();
        for (const role of ["Owner", "ADMIN", "administrator", "owner ", ""]) {
          const person = await seedPerson(org.id, role);
          const result = await refusalIn({ type: "person", id: person }, org.id);
          expect(result._tag).toBe("Left");
        }
      });

      test("a deactivated admin is refused", async () => {
        const org = await seedOrg();
        const gone = await seedPerson(org.id, "owner", { active: false });
        expect((await refusalIn({ type: "person", id: gone }, org.id))._tag).toBe("Left");
      });

      test("an admin of another org is refused", async () => {
        const mine = await seedOrg();
        const theirs = await seedOrg();
        const stranger = await seedPerson(theirs.id, "owner");
        expect((await refusalIn({ type: "person", id: stranger }, mine.id))._tag).toBe("Left");
      });

      test("someone who is not a person at all is refused, as an answer and not a crash", async () => {
        const org = await seedOrg();
        for (const id of [crypto.randomUUID(), "person-1", "", "'; drop table people; --"]) {
          const result = await refusalIn({ type: "person", id }, org.id);
          expect(result._tag).toBe("Left");
          if (result._tag === "Left") expect(result.left).toBeInstanceOf(AdminRoleRequiredError);
        }
      });

      test("the control plane itself, acting as the system, is not held to a role", async () => {
        const org = await seedOrg();
        expect((await refusalIn({ type: "system", id: "control-plane" }, org.id))._tag).toBe(
          "Right",
        );
      });

      test("other settings are not affected: a member may still change them", async () => {
        const org = await seedOrg();
        const member = await seedPerson(org.id, "member");
        expect(
          (await refusalIn({ type: "person", id: member }, org.id, "logging_tier", 2))._tag,
        ).toBe("Right");
      });
    });

    test("a changed value bumps every live device in the org, and nobody else's", async () => {
      const org = await seedOrg();
      const other = await seedOrg();
      const live = await seedDevice(org.id);
      const [archived] = await db
        .insert(devices)
        .values({
          orgId: org.id,
          name: "gone",
          provider: "fake",
          region: "eastus",
          sizeSku: "Standard_B2s",
          image: "ubuntu-24.04",
          state: "archived_restorable",
        })
        .returning();
      if (!archived) throw new Error("seed failed");
      createdDeviceIds.push(archived.id);
      const elsewhere = await seedDevice(other.id);

      await write(org.id, KEYS.enabled, true);
      expect(await versionOf(live.id)).toBe(1);
      expect(await versionOf(archived.id)).toBe(0);
      expect(await versionOf(elsewhere.id)).toBe(0);

      await write(org.id, KEYS.scanTimeUtc, "03:30");
      expect(await versionOf(live.id)).toBe(2);
    });

    test("saving the same value again does not make the fleet re-read its settings", async () => {
      const org = await seedOrg();
      const device = await seedDevice(org.id);
      await write(org.id, KEYS.enabled, true);
      await write(org.id, KEYS.enabled, true);
      expect(await versionOf(device.id)).toBe(1);
    });

    test("other settings still leave desired state alone", async () => {
      const org = await seedOrg();
      const device = await seedDevice(org.id);
      await write(org.id, "logging_tier", 2);
      expect(await versionOf(device.id)).toBe(0);
    });
  });
});
