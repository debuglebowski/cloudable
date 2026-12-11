// Real Postgres (not testcontainers, which hangs in this sandbox — see the sibling
// `*.integration-check.ts` files' own comments, and `docs/access.md`/`docs/lifecycle.md`).
// `appliesTo` for each check below is a plain SQL existence check, not meaningfully
// fakeable — this is the piece newly widened to require `Db` (see
// `domain/compliance/types.ts`) and, before this unit, every one of these was a hardcoded
// `Effect.succeed(true)` that never actually queried anything.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as schema from "@cloudable/schema";
import { certificates, orgs, snapshots } from "@cloudable/schema";
import { eq } from "drizzle-orm";
import { type PostgresJsDatabase, drizzle } from "drizzle-orm/postgres-js";
import { Effect, Layer } from "effect";
import postgres from "postgres";
import { ulid } from "ulid";
import { config } from "../../config";
import { Db } from "../../db/layer";
import { insertCloudDevices } from "../../test-support/cloud-device";
import { isDbReachable } from "../../testing/db-reachable";
import { accessRevokedOnOffboardingCheck } from "./access-revoked";
import { activeOwnerCheck } from "./active-owner";
import { elevatedAccessApprovedCheck } from "./elevated-access-approved";
import { noUnapprovedAptSourcesCheck } from "./no-unapproved-apt-sources";
import { noUndeclaredSoftwareCheck } from "./no-undeclared-software";
import { retentionHonouredCheck } from "./retention-honoured";

const databaseUrl = config.databaseUrl;
const dbReachable = await isDbReachable(databaseUrl);

describe.skipIf(!dbReachable)("compliance checks: appliesTo (requires Postgres)", () => {
  let sql: ReturnType<typeof postgres>;
  let db: PostgresJsDatabase<typeof schema>;
  let TestLayer: Layer.Layer<Db>;

  beforeAll(() => {
    sql = postgres(databaseUrl);
    db = drizzle(sql, { schema });
    TestLayer = Layer.succeed(Db, db);
  });

  afterAll(async () => {
    await sql.end();
  });

  const appliesTo = (
    check: { appliesTo: (ctx: { orgId: string }) => Effect.Effect<boolean, never, Db> },
    orgId: string,
  ) => Effect.runPromise(Effect.provide(check.appliesTo({ orgId }), TestLayer));

  async function seedOrg() {
    const [org] = await db
      .insert(orgs)
      .values({ name: `applies-to-${crypto.randomUUID()}` })
      .returning();
    if (!org) throw new Error("seed failed");
    return org;
  }

  async function seedLiveDevice(orgId: string) {
    const [device] = await insertCloudDevices(db, {
      orgId,
      name: "m1",
      provider: "fake",
      region: "eastus",
      sizeSku: "Standard_B2s",
      image: "ubuntu-24.04",
      state: "running",
    });
    if (!device) throw new Error("seed failed");
    return device;
  }

  test("access-revoked-on-offboarding: not applicable for an org with zero certificates, applicable once it has one", async () => {
    const org = await seedOrg();
    expect(await appliesTo(accessRevokedOnOffboardingCheck, org.id)).toBe(false);

    await db.insert(certificates).values({
      orgId: org.id,
      personId: crypto.randomUUID(),
      deviceScope: "all",
      fingerprint: "SHA256:fake",
      expiresAt: new Date(Date.now() + 3600_000),
    });

    expect(await appliesTo(accessRevokedOnOffboardingCheck, org.id)).toBe(true);
  });

  test("active-owner: not applicable for an org with zero live devices, applicable once it has one", async () => {
    const org = await seedOrg();
    expect(await appliesTo(activeOwnerCheck, org.id)).toBe(false);

    await seedLiveDevice(org.id);

    expect(await appliesTo(activeOwnerCheck, org.id)).toBe(true);
  });

  test("active-owner: an org with only archived devices is still not applicable", async () => {
    const org = await seedOrg();
    await insertCloudDevices(db, {
      orgId: org.id,
      name: "archived-m1",
      provider: "fake",
      region: "eastus",
      sizeSku: "Standard_B2s",
      image: "ubuntu-24.04",
      state: "archived_restorable",
    });

    expect(await appliesTo(activeOwnerCheck, org.id)).toBe(false);
  });

  test("no-undeclared-software: not applicable for an org with zero live devices, applicable once it has one", async () => {
    const org = await seedOrg();
    expect(await appliesTo(noUndeclaredSoftwareCheck, org.id)).toBe(false);

    await seedLiveDevice(org.id);

    expect(await appliesTo(noUndeclaredSoftwareCheck, org.id)).toBe(true);
  });

  test("software and apt checks: not applicable for an org whose only device is a Mac", async () => {
    const org = await seedOrg();
    const [mac] = await db
      .insert(schema.devices)
      .values({
        orgId: org.id,
        name: "mac",
        kind: "physical",
        state: "running",
      })
      .returning();
    if (!mac) throw new Error("seed failed");

    expect(await appliesTo(noUndeclaredSoftwareCheck, org.id)).toBe(false);
    expect(await appliesTo(noUnapprovedAptSourcesCheck, org.id)).toBe(false);

    // Once the Mac reports its software, the software check applies to it. Apt sources never do.
    await db
      .update(schema.devices)
      .set({ installedPackages: ["mac:com.google.Chrome"] })
      .where(eq(schema.devices.id, mac.id));
    expect(await appliesTo(noUndeclaredSoftwareCheck, org.id)).toBe(true);
    expect(await appliesTo(noUnapprovedAptSourcesCheck, org.id)).toBe(false);

    await seedLiveDevice(org.id);

    expect(await appliesTo(noUndeclaredSoftwareCheck, org.id)).toBe(true);
    expect(await appliesTo(noUnapprovedAptSourcesCheck, org.id)).toBe(true);
  });

  test("elevated-access-approved: not applicable for an org that has never granted elevated access, applicable once it has", async () => {
    const org = await seedOrg();
    expect(await appliesTo(elevatedAccessApprovedCheck, org.id)).toBe(false);

    const device = await seedLiveDevice(org.id);
    await db.insert(schema.events).values({
      id: ulid(),
      type: "access.elevation_granted",
      occurredAt: new Date(),
      orgId: org.id,
      actorType: "person",
      actorId: "person-1",
      deviceId: device.id,
      correlationId: ulid(),
      schemaVersion: 1,
      payload: { level: "shell", expiresAt: new Date().toISOString(), approvalId: null },
    });

    expect(await appliesTo(elevatedAccessApprovedCheck, org.id)).toBe(true);
  });

  test("retention-honoured: not applicable for an org with zero snapshots, applicable once it has one", async () => {
    const org = await seedOrg();
    const device = await seedLiveDevice(org.id);
    expect(await appliesTo(retentionHonouredCheck, org.id)).toBe(false);

    await db.insert(snapshots).values({
      orgId: org.id,
      deviceId: device.id,
      trigger: "manual",
      region: "eastus",
      containsData: true,
      containsConfig: true,
      legalHold: false,
      retentionDays: 30,
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    });

    expect(await appliesTo(retentionHonouredCheck, org.id)).toBe(true);
  });
});
