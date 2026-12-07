import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { DomainEvent } from "@cloudable/events";
import type * as schema from "@cloudable/schema";
import { settingValues } from "@cloudable/schema";
import { eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import { packageSettingKey } from "../domain/device/manifest";
import { cleanupOrgRows, connectTestDb } from "../test-support/db";
import { LOGGING_TIER_KEY, type LoggingTier } from "./settings";
import { filterByLoggingTier } from "./tier-filter";

// Unit-level tests of `filterByLoggingTier` itself, isolated from
// `EventBus.publish` (see `../services/EventBus.test.ts` for the
// integration-level coverage of the whole publish path). These focus on
// the thing this unit added: a device-scoped `logging_tier` row actually
// changing what gets filtered for that specific device, without
// disturbing the tier-1-always-emitted invariant or any other org's/
// device's own effective tier.

let db: PostgresJsDatabase<typeof schema>;
let close: () => Promise<void>;

beforeAll(() => {
  const conn = connectTestDb();
  db = conn.db;
  close = conn.close;
});

afterAll(async () => {
  await close();
});

const testOrgIds: string[] = [];
const testDeviceIds: string[] = [];
afterEach(async () => {
  while (testOrgIds.length > 0) {
    const orgId = testOrgIds.pop();
    if (orgId) await cleanupOrgRows(db, orgId);
  }
  while (testDeviceIds.length > 0) {
    const deviceId = testDeviceIds.pop();
    if (deviceId) await db.delete(settingValues).where(eq(settingValues.scopeId, deviceId));
  }
});

const freshOrgId = () => {
  const id = crypto.randomUUID();
  testOrgIds.push(id);
  return id;
};

const freshDeviceId = () => {
  const id = crypto.randomUUID();
  testDeviceIds.push(id);
  return id;
};

const seedTier = (scopeType: "org" | "device", scopeId: string, tier: LoggingTier) =>
  db
    .insert(settingValues)
    .values({ scopeType, scopeId, key: LOGGING_TIER_KEY, value: tier, source: scopeType });

// Tier 1 (compliance floor) — carries no deviceId in practice for most
// tier-1 types, but this unit's job is device-level resolution, so most
// fixtures below give it one anyway to exercise that path.
const tier1Event = (orgId: string, deviceId: string | null): DomainEvent => ({
  id: "placeholder",
  type: "device.created",
  occurredAt: new Date(),
  recordedAt: new Date(),
  orgId,
  actorType: "person",
  actorId: "person-1",
  deviceId,
  correlationId: crypto.randomUUID(),
  schemaVersion: 1,
  payload: {
    name: "dev-box",
    provider: "fake",
    region: "eastus",
    size: "Standard_B2s",
    image: "ubuntu-24.04",
  },
});

// Tier 2 — the catalogue's real device-scoped tier-2 type, same one
// `EventBus.test.ts` uses.
const tier2Event = (orgId: string, deviceId: string): DomainEvent => ({
  id: "placeholder",
  type: "device.state_reported",
  occurredAt: new Date(),
  recordedAt: new Date(),
  orgId,
  actorType: "system",
  actorId: "reconciler",
  deviceId,
  correlationId: crypto.randomUUID(),
  schemaVersion: 1,
  payload: { changes: { agentVersion: "1.2.3" } },
});

// A device.setting_changed event recording a change to a given key —
// tier 2, same as tier2Event above, but with the real `device.setting_
// changed` payload shape so the `payload.key === LOGGING_TIER_KEY`
// exemption in `filterByLoggingTier` can be exercised precisely.
const settingChangedEvent = (orgId: string, deviceId: string, key: string): DomainEvent => ({
  id: "placeholder",
  type: "device.setting_changed",
  occurredAt: new Date(),
  recordedAt: new Date(),
  orgId,
  actorType: "person",
  actorId: "person-1",
  deviceId,
  correlationId: crypto.randomUUID(),
  schemaVersion: 1,
  payload: { key, previous: 2, current: 1, overridesLevel: "org" },
});

const run = (batch: ReadonlyArray<DomainEvent>) =>
  Effect.runPromise(filterByLoggingTier(db, batch));

describe("filterByLoggingTier", () => {
  test("tier-1 events are never dropped, even for a device whose own override is below tier 1's requirement", async () => {
    const orgId = freshOrgId();
    const deviceId = freshDeviceId();
    await seedTier("org", orgId, 2);
    await seedTier("device", deviceId, 1);

    const result = await run([tier1Event(orgId, deviceId)]);

    expect(result).toHaveLength(1);
    expect(result[0]?.type).toBe("device.created");
  });

  test("tier-1 events are never dropped even with no configuration at all", async () => {
    const orgId = freshOrgId();
    const deviceId = freshDeviceId();
    // No org or device setting_values row seeded.

    const result = await run([tier1Event(orgId, deviceId)]);

    expect(result).toHaveLength(1);
  });

  test("a device-level override changes filtering for that device specifically, independent of the org default", async () => {
    const orgId = freshOrgId();
    const overriddenDevice = freshDeviceId();
    const plainDevice = freshDeviceId();

    // Org default would drop a tier-2 event...
    await seedTier("org", orgId, 1);
    // ...but this device has its own override raising it to tier 2.
    await seedTier("device", overriddenDevice, 2);

    const result = await run([
      tier2Event(orgId, overriddenDevice),
      tier2Event(orgId, plainDevice),
    ]);

    // The overridden device's event survives; the other device in the
    // same org, with no override of its own, still falls back to the org
    // default and gets dropped.
    expect(result).toHaveLength(1);
    expect(result[0]?.deviceId).toBe(overriddenDevice);
  });

  test("a device-level override can also lower the effective tier below the org default", async () => {
    const orgId = freshOrgId();
    const overriddenDevice = freshDeviceId();
    const plainDevice = freshDeviceId();

    // Org default allows tier-2 events through...
    await seedTier("org", orgId, 2);
    // ...but this device overrides down to tier 1, below the tier-2 event's requirement.
    await seedTier("device", overriddenDevice, 1);

    const result = await run([
      tier2Event(orgId, overriddenDevice),
      tier2Event(orgId, plainDevice),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0]?.deviceId).toBe(plainDevice);
  });

  test("a device with no override falls back to the org default", async () => {
    const orgId = freshOrgId();
    const deviceId = freshDeviceId();
    await seedTier("org", orgId, 2);

    const result = await run([tier2Event(orgId, deviceId)]);

    expect(result).toHaveLength(1);
  });

  test("with nothing configured anywhere, a tier-2 event is allowed through (DEFAULT_LOGGING_TIER)", async () => {
    const orgId = freshOrgId();
    const deviceId = freshDeviceId();

    const result = await run([tier2Event(orgId, deviceId)]);

    expect(result).toHaveLength(1);
  });

  test("an org-scoped event (no deviceId) takes the plain org-default path without touching any device's override", async () => {
    const orgId = freshOrgId();
    const otherDevice = freshDeviceId();
    await seedTier("org", orgId, 1);
    // A device in the same org has a much higher override — the
    // deviceId:null branch must not accidentally pick this up.
    await seedTier("device", otherDevice, 2);

    // No tier-2+ event type is ever org-scoped in the real catalogue (see
    // `filterByLoggingTier`'s doc comment), so this only exercises that the
    // deviceId:null branch runs cleanly alongside an unrelated device
    // override in the same batch — real tier-1-always-emitted coverage is
    // the other tests above.
    const result = await run([tier1Event(orgId, null)]);

    expect(result).toHaveLength(1);
  });

  test("a device's own logging_tier change is never dropped, even by the very downgrade it records", async () => {
    const orgId = freshOrgId();
    const deviceId = freshDeviceId();
    // Simulates the write having already committed by the time publish
    // (and therefore this filter) runs: the device's own tier is now 1,
    // below `device.setting_changed`'s tier-2 requirement. Without the
    // exemption, the event recording this exact downgrade would be
    // dropped by the tier it just set.
    await seedTier("device", deviceId, 1);

    const result = await run([settingChangedEvent(orgId, deviceId, LOGGING_TIER_KEY)]);

    expect(result).toHaveLength(1);
  });

  test("the logging_tier exemption is scoped to that key — a same-tier change to a different key is still filtered normally", async () => {
    const orgId = freshOrgId();
    const deviceId = freshDeviceId();
    await seedTier("device", deviceId, 1);

    const result = await run([settingChangedEvent(orgId, deviceId, "region")]);

    expect(result).toHaveLength(0);
  });

  test("a package manifest edit survives tier 1, the way the org-scope one already did", async () => {
    const orgId = freshOrgId();
    const deviceId = freshDeviceId();
    await seedTier("org", orgId, 1);
    await seedTier("device", deviceId, 1);

    // The same user action at org scope rides on `org.setting_changed`, which
    // is tier 1 and always kept. Without this carve-out a tier-1 org would
    // keep every org-level package change and silently discard every
    // per-device one, leaving holes in the device's own manifest history.
    const result = await run([settingChangedEvent(orgId, deviceId, packageSettingKey("docker"))]);

    expect(result).toHaveLength(1);
  });

  test("the package exemption is prefix-scoped — a setting merely named like one is still filtered", async () => {
    const orgId = freshOrgId();
    const deviceId = freshDeviceId();
    await seedTier("device", deviceId, 1);

    const result = await run([settingChangedEvent(orgId, deviceId, "packages_enabled")]);

    expect(result).toHaveLength(0);
  });
});
