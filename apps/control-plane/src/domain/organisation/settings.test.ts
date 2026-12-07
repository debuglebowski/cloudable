import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type * as schema from "@cloudable/schema";
import { devices, orgs, settingValues } from "@cloudable/schema";
import { eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import { Db } from "../../db/layer";
import { LOGGING_TIER_KEY } from "../../logging/settings";
import { insertCloudDevices } from "../../test-support/cloud-device";
import { connectTestDb } from "../../test-support/db";
import { getOrgSettings } from "./settings";

// Focused on `loggingTierOverrideCount` — the one genuinely new query this
// unit added to `getOrgSettings` (an `innerJoin` scoping a `settingValues`
// count to one org's own devices). Every other field on `OrgSettingsView`
// is exercised indirectly by `logging/settings.test.ts` and
// `ApprovalService`'s own tests; this file exists so the join itself has
// direct coverage.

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
afterEach(async () => {
  while (testOrgIds.length > 0) {
    const orgId = testOrgIds.pop();
    if (orgId) {
      await db.delete(settingValues).where(eq(settingValues.scopeId, orgId));
      await db.delete(devices).where(eq(devices.orgId, orgId));
      await db.delete(orgs).where(eq(orgs.id, orgId));
    }
  }
});

async function seedOrg(): Promise<string> {
  const [org] = await db
    .insert(orgs)
    .values({ name: `settings-test-${crypto.randomUUID()}` })
    .returning();
  if (!org) throw new Error("seed failed");
  testOrgIds.push(org.id);
  return org.id;
}

async function seedDevice(orgId: string): Promise<string> {
  const [device] = await insertCloudDevices(db, {
    orgId,
    name: "m1",
    provider: "fake",
    region: "eastus",
    sizeSku: "Standard_B2s",
    image: "ubuntu-24.04",
  });
  if (!device) throw new Error("seed failed");
  return device.id;
}

const run = (orgId: string) =>
  Effect.runPromise(Effect.provideService(getOrgSettings(orgId), Db, db));

const seedDeviceOverride = (deviceId: string, tier: 1 | 2) =>
  db.insert(settingValues).values({
    scopeType: "device",
    scopeId: deviceId,
    key: LOGGING_TIER_KEY,
    value: tier,
    source: "device",
  });

describe("getOrgSettings — loggingTierOverrideCount", () => {
  test("is 0 when no device in the org has its own logging-tier override", async () => {
    const orgId = await seedOrg();
    await seedDevice(orgId);

    const settings = await run(orgId);
    expect(settings.loggingTierOverrideCount).toBe(0);
  });

  test("counts device-scoped logging_tier rows, one per overriding device", async () => {
    const orgId = await seedOrg();
    const overriddenDevice = await seedDevice(orgId);
    await seedDevice(orgId); // a second device with no override of its own

    await seedDeviceOverride(overriddenDevice, 2);

    const settings = await run(orgId);
    expect(settings.loggingTierOverrideCount).toBe(1);
  });

  test("never counts another org's device-level override", async () => {
    const orgId = await seedOrg();
    await seedDevice(orgId);

    const otherOrgId = await seedOrg();
    const otherDevice = await seedDevice(otherOrgId);
    await seedDeviceOverride(otherDevice, 1);

    const settings = await run(orgId);
    expect(settings.loggingTierOverrideCount).toBe(0);

    const otherSettings = await run(otherOrgId);
    expect(otherSettings.loggingTierOverrideCount).toBe(1);
  });
});
