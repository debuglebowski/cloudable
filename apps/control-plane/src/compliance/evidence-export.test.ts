import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type * as schema from "@cloudable/schema";
import { complianceFindingState, devices, orgs, people, upgradeAttempts } from "@cloudable/schema";
import { eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { Effect, Layer } from "effect";
import { Db } from "../db/layer";
import { insertCloudDevices } from "../test-support/cloud-device";
import { connectTestDb } from "../test-support/db";
import {
  type ControlFindingRow,
  assetInventoryCsv,
  collectOpenFindingsByControl,
  findingsByControlCsv,
  openFindingsCsv,
} from "./evidence-export";

/** `.returning()` always yields exactly one row for a single-row insert. */
function mustFirst<T>(rows: T[]): T {
  const [row] = rows;
  if (!row) throw new Error("expected at least one row");
  return row;
}

const sampleRows: ControlFindingRow[] = [
  {
    controlId: "access-management",
    controlLabel: "Access management",
    framework: "ISO 27001 A.9",
    checkId: "access-revoked-on-offboarding",
    checkLabel: "Access revoked on offboarding",
    deviceId: "device-1",
    firstSeenAt: new Date("2026-01-01T00:00:00Z"),
    ageDays: 3,
    severity: "high",
    detail: { certificateId: "cert-1" },
  },
  {
    controlId: "asset-management",
    controlLabel: "Asset management",
    framework: "ISO 27001 A.8",
    checkId: "devices-reporting",
    checkLabel: "Devices are reporting",
    deviceId: "device-2",
    firstSeenAt: new Date("2026-01-02T00:00:00Z"),
    ageDays: 1,
    severity: "low",
    detail: { lastVerifiedAt: null },
  },
];

describe("evidence-export CSVs (pure rendering)", () => {
  test("findingsByControlCsv keeps a stable column shape and renders each row's own severity", () => {
    const csv = findingsByControlCsv(sampleRows);
    const [header, ...lines] = csv.trim().split("\r\n");

    expect(header).toBe(
      "control,control_label,framework,check,check_label,device_id,first_seen_at,open_days,severity,detail",
    );
    expect(lines).toHaveLength(2);
    // The two rows' severities differ — sourced per-check, not one constant
    // stamped onto every row (what this unit replaces).
    expect(lines[0]).toContain(",high,");
    expect(lines[1]).toContain(",low,");
  });

  test("openFindingsCsv keeps a stable column shape and renders each row's own severity", () => {
    const csv = openFindingsCsv(sampleRows);
    const [header, ...lines] = csv.trim().split("\r\n");

    expect(header).toBe("control,check,device_id,severity,open_since");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(",high,");
    expect(lines[1]).toContain(",low,");
  });
});

describe("evidence-export (live DB)", () => {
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
      if (!orgId) continue;
      // Dependency order: complianceFindingState/upgradeAttempts/devices/people
      // reference (or are scoped to) the org, so they're cleared before the org
      // row itself. Never touches `events` — nothing here writes to it.
      await db.delete(complianceFindingState).where(eq(complianceFindingState.orgId, orgId));
      await db.delete(upgradeAttempts).where(eq(upgradeAttempts.orgId, orgId));
      await db.delete(devices).where(eq(devices.orgId, orgId));
      await db.delete(people).where(eq(people.orgId, orgId));
      await db.delete(orgs).where(eq(orgs.id, orgId));
    }
  });

  const freshOrg = async () => {
    const org = mustFirst(await db.insert(orgs).values({ name: "Acme" }).returning());
    testOrgIds.push(org.id);
    return org.id;
  };

  test("collectOpenFindingsByControl sources severity per-check, not one constant for every row", async () => {
    const orgId = await freshOrg();

    // Device A: no owner -> triggers `active-owner` (severity "medium").
    // lastVerifiedAt is fresh so it doesn't also trigger `devices-reporting`.
    await insertCloudDevices(db, {
      orgId,
      ownerPersonId: null,
      name: "no-owner",
      provider: "fake",
      region: "eastus",
      sizeSku: "Standard_B2s",
      image: "ubuntu-24.04",
      state: "running",
      lastVerifiedAt: new Date(),
    });

    // Device B: owned by an active person, but hasn't reported in well over
    // the 5-minute staleness threshold -> triggers `devices-reporting`
    // (severity "low"), not `active-owner`.
    const owner = mustFirst(
      await db
        .insert(people)
        .values({ orgId, email: `${crypto.randomUUID()}@acme.test`, active: true })
        .returning(),
    );
    await insertCloudDevices(db, {
      orgId,
      ownerPersonId: owner.id,
      name: "stale",
      provider: "fake",
      region: "eastus",
      sizeSku: "Standard_B2s",
      image: "ubuntu-24.04",
      state: "running",
      lastVerifiedAt: new Date(Date.now() - 10 * 60_000),
    });

    const rows = await Effect.runPromise(
      Effect.provide(collectOpenFindingsByControl(orgId), Layer.succeed(Db, db)),
    );

    const activeOwnerRow = rows.find((row) => row.checkId === "active-owner");
    const reportingRow = rows.find((row) => row.checkId === "devices-reporting");

    expect(activeOwnerRow?.severity).toBe("medium");
    expect(reportingRow?.severity).toBe("low");
    // The whole point of this unit: two findings from two different checks
    // carry two different severities, not the same fixed default.
    expect(activeOwnerRow?.severity).not.toBe(reportingRow?.severity);
  });

  test("assetInventoryCsv derives encryption_status from provider, patch_status from upgrade history, and hardening_baseline from the reported stamp", async () => {
    const orgId = await freshOrg();

    // Fake device, never upgraded: no platform encryption guarantee, and no
    // upgrade_attempts row at all.
    const neverUpgraded = mustFirst(
      await insertCloudDevices(db, {
        orgId,
        ownerPersonId: null,
        name: "asset-fake",
        provider: "fake",
        region: "eastus",
        sizeSku: "Standard_B2s",
        image: "ubuntu-24.04",
        state: "running",
        lastVerifiedAt: new Date(),
      }),
    );

    // Azure device, most recent upgrade attempt succeeded.
    const upToDate = mustFirst(
      await insertCloudDevices(db, {
        orgId,
        ownerPersonId: null,
        name: "asset-azure",
        provider: "azure",
        region: "eastus",
        sizeSku: "Standard_B2s",
        image: "ubuntu-24.04",
        state: "running",
        lastVerifiedAt: new Date(),
        hardeningBaseline: "cis-ubuntu-l1-v1",
      }),
    );
    await db.insert(upgradeAttempts).values({
      orgId,
      deviceId: upToDate.id,
      previousImage: "ubuntu-22.04",
      targetImage: "ubuntu-24.04",
      outcome: "success",
      backoffMs: 1000,
      attemptedAt: new Date(Date.now() - 1000),
      nextEligibleAt: new Date(Date.now() + 1000),
    });

    // Fake device whose most recent upgrade attempt failed and rolled back —
    // still on its previous image.
    const upgradeFailed = mustFirst(
      await insertCloudDevices(db, {
        orgId,
        ownerPersonId: null,
        name: "asset-failed",
        provider: "fake",
        region: "eastus",
        sizeSku: "Standard_B2s",
        image: "ubuntu-22.04",
        state: "running",
        lastVerifiedAt: new Date(),
      }),
    );
    await db.insert(upgradeAttempts).values({
      orgId,
      deviceId: upgradeFailed.id,
      previousImage: "ubuntu-22.04",
      targetImage: "ubuntu-24.04",
      outcome: "rolled_back",
      backoffMs: 1000,
      attemptedAt: new Date(Date.now() - 1000),
      nextEligibleAt: new Date(Date.now() + 1000),
    });

    const csv = await Effect.runPromise(
      Effect.provide(assetInventoryCsv(orgId), Layer.succeed(Db, db)),
    );
    const [header, ...lines] = csv.trim().split("\r\n");

    expect(header).toBe(
      "device_id,device_name,owner,state,encryption_status,drift_status,patch_status,hardening_baseline,vulnerability_scan_status,last_scan_at,open_critical,open_high,kind,os_name,os_version,serial_number,model,disk_encryption_source,firewall,firewall_source,pending_security_updates,security_updates_pending_since,auto_updates,posture_reported_at,running_kernel,open_in_not_running_kernel",
    );
    expect(lines).toHaveLength(3);

    const line = (deviceId: string) => lines.find((l) => l?.startsWith(`${deviceId},`));
    expect(line(neverUpgraded.id)).toContain(",unknown,");
    // No posture reported and no platform guarantee: every posture fact reads unknown.
    expect(
      line(neverUpgraded.id)?.endsWith(
        ",never_upgraded,none,disabled,,0,0,cloud,,,,,,unknown,,,,unknown,,,0",
      ),
    ).toBe(true);
    expect(line(upToDate.id)).toContain(",encrypted_at_rest,");
    // Azure without a posture yet: encryption and firewall come from the platform.
    expect(
      line(upToDate.id)?.endsWith(
        ",up_to_date,cis-ubuntu-l1-v1,disabled,,0,0,cloud,,,,,azure_platform,on,azure_platform,,,unknown,,,0",
      ),
    ).toBe(true);
    expect(line(upgradeFailed.id)).toContain(",unknown,");
    expect(line(upgradeFailed.id)).toContain(",upgrade_failed,none,disabled,,0,0,cloud,");
  });
  test("assetInventoryCsv prints the reported posture: OS, serial, encryption, firewall, patches", async () => {
    const orgId = await freshOrg();
    const pendingSince = new Date("2026-11-01T00:00:00.000Z");
    const reportedAt = new Date("2026-12-08T10:00:00.000Z");
    const device = mustFirst(
      await insertCloudDevices(db, {
        orgId,
        ownerPersonId: null,
        name: "asset-posture",
        provider: "docker",
        sizeSku: "dev",
        image: "ubuntu-24.04",
        state: "running",
        lastVerifiedAt: new Date(),
        posture: {
          collectedAt: reportedAt.toISOString(),
          platform: "linux",
          osName: "Ubuntu",
          osVersion: "24.04",
          diskEncrypted: true,
          firewallEnabled: false,
          pendingUpdates: 7,
          pendingSecurityUpdates: 3,
          autoUpdatesEnabled: true,
          sipEnabled: null,
          gatekeeperEnabled: null,
          screenLockEnabled: null,
          serialNumber: "SN-1",
          model: "Standard_D2s_v5",
          kernelRelease: "7.0.0-1020-azure",
        },
        postureReportedAt: reportedAt,
        securityUpdatesPendingSince: pendingSince,
      }),
    );

    const csv = await Effect.runPromise(
      Effect.provide(assetInventoryCsv(orgId), Layer.succeed(Db, db)),
    );
    const row = csv
      .trim()
      .split("\r\n")
      .find((l) => l.startsWith(`${device.id},`));
    expect(row).toContain(",encrypted,");
    expect(
      row?.endsWith(
        `,cloud,Ubuntu,24.04,SN-1,Standard_D2s_v5,agent,off,agent,3,${pendingSince.toISOString()},on,${reportedAt.toISOString()},7.0.0-1020-azure,0`,
      ),
    ).toBe(true);
  });

  test("assetInventoryCsv says drift is not applicable to a Mac, not clean", async () => {
    const orgId = await freshOrg();
    const mac = mustFirst(
      await db
        .insert(devices)
        .values({ orgId, name: "asset-mac", kind: "physical", state: "running" })
        .returning(),
    );
    const csv = await Effect.runPromise(
      Effect.provide(assetInventoryCsv(orgId), Layer.succeed(Db, db)),
    );
    const row = csv
      .trim()
      .split("\r\n")
      .find((l) => l.startsWith(`${mac.id},`));
    expect(row?.split(",")[5]).toBe("not_applicable");
  });

  test("a Mac's duplicate app copies are evidence for asset management, with every copy", async () => {
    const orgId = await freshOrg();
    const appCopies = [
      {
        bundleId: "com.googlecode.iterm2",
        copies: [
          { path: "/Applications/iTerm Rosetta.app", version: "3.4.15" },
          { path: "/Applications/iTerm.app", version: "3.7.6" },
        ],
      },
    ];
    const mac = mustFirst(
      await db
        .insert(devices)
        .values({
          orgId,
          name: "copies-mac",
          kind: "physical",
          state: "running",
          lastVerifiedAt: new Date(),
          posture: {
            collectedAt: new Date().toISOString(),
            platform: "darwin",
            osName: "macOS",
            osVersion: "27.2",
            diskEncrypted: true,
            firewallEnabled: true,
            pendingUpdates: 0,
            pendingSecurityUpdates: 0,
            autoUpdatesEnabled: true,
            sipEnabled: true,
            gatekeeperEnabled: true,
            screenLockEnabled: true,
            serialNumber: null,
            model: null,
            appCopies,
          },
          postureReportedAt: new Date(),
        })
        .returning(),
    );
    const rows = await Effect.runPromise(
      Effect.provide(collectOpenFindingsByControl(orgId), Layer.succeed(Db, db)),
    );
    const row = rows.find((r) => r.checkId === "no-duplicate-app-copies");
    expect(row?.controlId).toBe("asset-management");
    expect(row?.deviceId).toBe(mac.id);
    expect(row?.severity).toBe("low");
    expect(row?.checkLabel).toBe("No duplicate app copies");
    const csv = findingsByControlCsv(rows);
    const line = csv.split("\r\n").find((l) => l.includes("no-duplicate-app-copies"));
    expect(line).toContain("/Applications/iTerm Rosetta.app");
    expect(line).toContain("3.4.15");
  });
});
