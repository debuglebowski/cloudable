import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type * as schema from "@cloudable/schema";
import { devices, orgs } from "@cloudable/schema";
import { eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import { insertCloudDevices } from "../../test-support/cloud-device";
import { connectTestDb } from "../../test-support/db";
import { recordHardeningBaseline } from "./hardening-baseline";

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
      await db.delete(devices).where(eq(devices.orgId, orgId));
      await db.delete(orgs).where(eq(orgs.id, orgId));
    }
  }
});

async function freshDevice(): Promise<string> {
  const [org] = await db.insert(orgs).values({ name: "Acme" }).returning();
  if (!org) throw new Error("org insert returned nothing");
  testOrgIds.push(org.id);
  const [device] = await insertCloudDevices(db, {
    orgId: org.id,
    ownerPersonId: null,
    name: "baseline-test",
    provider: "fake",
    region: "eastus",
    sizeSku: "Standard_B2s",
    image: "ubuntu-24.04",
    state: "running",
  });
  if (!device) throw new Error("device insert returned nothing");
  return device.id;
}

const stored = async (deviceId: string) => {
  const [row] = await db
    .select({ baseline: devices.hardeningBaseline })
    .from(devices)
    .where(eq(devices.id, deviceId));
  return row?.baseline;
};

describe("recordHardeningBaseline", () => {
  test("a new device has no baseline until it reports one", async () => {
    expect(await stored(await freshDevice())).toBeNull();
  });

  test("stores the label the agent reported", async () => {
    const id = await freshDevice();
    await Effect.runPromise(recordHardeningBaseline(db, id, "cis-ubuntu-l1-v1"));
    expect(await stored(id)).toBe("cis-ubuntu-l1-v1");
  });

  test("a report without one clears it, so a vanished stamp reads as none", async () => {
    const id = await freshDevice();
    await Effect.runPromise(recordHardeningBaseline(db, id, "cis-ubuntu-l1-v1"));
    await Effect.runPromise(recordHardeningBaseline(db, id, undefined));
    expect(await stored(id)).toBeNull();
  });

  test("only touches the device it was told about", async () => {
    const a = await freshDevice();
    const b = await freshDevice();
    await Effect.runPromise(recordHardeningBaseline(db, a, "cis-ubuntu-l1-v1"));
    expect(await stored(b)).toBeNull();
  });
});
