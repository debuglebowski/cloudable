import { afterAll, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import type { StoredDevicePosture } from "@cloudable/schema";
import { complianceFindingState, devices, orgs, physicalDevices } from "@cloudable/schema";
import { inArray } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { Db } from "../../db/layer";
import type { ComplianceCheck } from "../../domain/compliance/types";
import { insertCloudDevices } from "../../test-support/cloud-device";
import { connectTestDb } from "../../test-support/db";
import { isDbReachable } from "../../testing/db-reachable";
import {
  POSTURE_GRACE_HOURS,
  SECURITY_UPDATE_WINDOW_DAYS,
  autoUpdatesEnabledCheck,
  diskEncryptedCheck,
  firewallEnabledCheck,
  noDuplicateAppCopiesCheck,
  osPatchedCheck,
  screenLockEnabledCheck,
  sipGatekeeperEnabledCheck,
} from "./posture";

const databaseUrl =
  process.env.DATABASE_URL ?? "postgres://cloudable:cloudable@localhost:5442/cloudable";

const DAY = 24 * 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms);

const LINUX: StoredDevicePosture = {
  collectedAt: new Date().toISOString(),
  platform: "linux",
  osName: "Ubuntu",
  osVersion: "24.04",
  diskEncrypted: null,
  firewallEnabled: true,
  pendingUpdates: 0,
  pendingSecurityUpdates: 0,
  autoUpdatesEnabled: true,
  sipEnabled: null,
  gatekeeperEnabled: null,
  screenLockEnabled: null,
  serialNumber: null,
  model: null,
};

const MAC: StoredDevicePosture = {
  ...LINUX,
  platform: "darwin",
  osName: "macOS",
  osVersion: "15.1.1",
  diskEncrypted: true,
  sipEnabled: true,
  gatekeeperEnabled: true,
  serialNumber: "C02XYZ",
  model: "Mac15,6",
};

describe.skipIf(!(await isDbReachable(databaseUrl)))(
  "posture compliance checks (requires Postgres at DATABASE_URL)",
  () => {
    const { db, close } = connectTestDb();
    const orgIds: string[] = [];

    afterAll(async () => {
      if (orgIds.length > 0) {
        await db
          .delete(complianceFindingState)
          .where(inArray(complianceFindingState.orgId, orgIds));
        const orgDevices = db
          .select({ id: devices.id })
          .from(devices)
          .where(inArray(devices.orgId, orgIds));
        await db.delete(physicalDevices).where(inArray(physicalDevices.deviceId, orgDevices));
        await db.delete(devices).where(inArray(devices.orgId, orgIds));
        await db.delete(orgs).where(inArray(orgs.id, orgIds));
      }
      await close();
    });

    const freshOrg = async () => {
      const [org] = await db
        .insert(orgs)
        .values({ name: `posture-${crypto.randomUUID()}` })
        .returning();
      if (!org) throw new Error("org");
      orgIds.push(org.id);
      return org.id;
    };

    const cloud = async (
      orgId: string,
      provider: "azure" | "docker",
      fields: Partial<typeof devices.$inferInsert> = {},
    ) => {
      const [device] = await insertCloudDevices(db, {
        orgId,
        ownerPersonId: null,
        name: `d-${crypto.randomUUID()}`,
        provider,
        sizeSku: "dev",
        image: "ubuntu-24.04",
        state: "running",
        createdAt: ago(3 * DAY),
        ...fields,
      });
      if (!device) throw new Error("device");
      return device.id;
    };

    const mac = async (orgId: string, posture: StoredDevicePosture | null) => {
      const [device] = await db
        .insert(devices)
        .values({
          orgId,
          name: `mac-${crypto.randomUUID()}`,
          kind: "physical",
          state: "running",
          createdAt: ago(3 * DAY),
          posture,
          postureReportedAt: posture ? new Date() : null,
        })
        .returning();
      if (!device) throw new Error("mac");
      await db.insert(physicalDevices).values({ deviceId: device.id, serialNumber: "C02XYZ" });
      return device.id;
    };

    const run = async (check: ComplianceCheck, orgId: string) => {
      const layer = Layer.succeed(Db, db);
      const applies = await Effect.runPromise(Effect.provide(check.appliesTo({ orgId }), layer));
      const findings = applies
        ? await Effect.runPromise(Effect.provide(check.evaluate({ orgId }), layer))
        : [];
      return {
        applies,
        reasons: new Map(findings.map((f) => [f.deviceId, f.detail.reasons as string[]])),
      };
    };

    test("disk encryption: Azure passes on the platform, a docker device is unknown, a Mac says itself", async () => {
      const orgId = await freshOrg();
      const azure = await cloud(orgId, "azure", { posture: LINUX });
      const docker = await cloud(orgId, "docker", { posture: LINUX });
      const fileVaultOff = await mac(orgId, { ...MAC, diskEncrypted: false });
      const fileVaultOn = await mac(orgId, MAC);

      const { applies, reasons } = await run(diskEncryptedCheck, orgId);
      expect(applies).toBe(true);
      expect(reasons.has(azure)).toBe(false);
      expect(reasons.get(docker)).toEqual(["unknown"]);
      expect(reasons.get(fileVaultOff)).toEqual(["not_encrypted"]);
      expect(reasons.has(fileVaultOn)).toBe(false);
    });

    test("no posture yet: not reported after the grace, nothing before it, nothing while stopped", async () => {
      const orgId = await freshOrg();
      const old = await cloud(orgId, "docker");
      const fresh = await cloud(orgId, "docker", {
        createdAt: ago((POSTURE_GRACE_HOURS - 1) * 60 * 60 * 1000),
      });
      const stopped = await cloud(orgId, "docker", { state: "stopped" });
      const stoppedFirewallOff = await cloud(orgId, "docker", {
        state: "stopped",
        posture: { ...LINUX, firewallEnabled: false },
      });
      const azureOld = await cloud(orgId, "azure");

      const { reasons } = await run(firewallEnabledCheck, orgId);
      expect(reasons.get(old)).toEqual(["not_reported"]);
      expect(reasons.has(fresh)).toBe(false);
      expect(reasons.has(stopped)).toBe(false);
      // A fact that fails still fails on a stopped device.
      expect(reasons.get(stoppedFirewallOff)).toEqual(["firewall_off"]);
      // The network security group covers an Azure device even before its agent reports.
      expect(reasons.has(azureOld)).toBe(false);

      const autoUpdates = await run(autoUpdatesEnabledCheck, orgId);
      expect(autoUpdates.reasons.get(old)).toEqual(["not_reported"]);
      expect(autoUpdates.reasons.get(azureOld)).toEqual(["not_reported"]);
    });

    test("OS patched: fails once security updates have been pending past the window", async () => {
      const orgId = await freshOrg();
      const withPending = { ...LINUX, pendingSecurityUpdates: 2 };
      const overdue = await cloud(orgId, "azure", {
        posture: withPending,
        securityUpdatesPendingSince: ago((SECURITY_UPDATE_WINDOW_DAYS + 1) * DAY),
      });
      const recent = await cloud(orgId, "azure", {
        posture: withPending,
        securityUpdatesPendingSince: ago(DAY),
      });
      const clean = await cloud(orgId, "azure", { posture: LINUX });
      const cannotCount = await cloud(orgId, "azure", {
        posture: { ...LINUX, pendingSecurityUpdates: null },
      });

      const { reasons } = await run(osPatchedCheck, orgId);
      expect(reasons.get(overdue)).toEqual(["security_updates_overdue"]);
      expect(reasons.has(recent)).toBe(false);
      expect(reasons.has(clean)).toBe(false);
      expect(reasons.get(cannotCount)).toEqual(["unknown"]);
    });

    test("SIP and Gatekeeper: not applicable without a Mac, Macs only with one", async () => {
      const linuxOnly = await freshOrg();
      await cloud(linuxOnly, "azure", { posture: LINUX });
      expect((await run(sipGatekeeperEnabledCheck, linuxOnly)).applies).toBe(false);

      const withMacs = await freshOrg();
      const linux = await cloud(withMacs, "azure", { posture: LINUX });
      const good = await mac(withMacs, MAC);
      const bad = await mac(withMacs, { ...MAC, sipEnabled: false, gatekeeperEnabled: false });
      const { applies, reasons } = await run(sipGatekeeperEnabledCheck, withMacs);
      expect(applies).toBe(true);
      expect(reasons.has(linux)).toBe(false);
      expect(reasons.has(good)).toBe(false);
      expect(reasons.get(bad)).toEqual(["sip_off", "gatekeeper_off"]);
    });

    test("screen lock: not applicable until a Mac reports it (D10)", async () => {
      const orgId = await freshOrg();
      await mac(orgId, MAC);
      expect((await run(screenLockEnabledCheck, orgId)).applies).toBe(false);

      const locked = await mac(orgId, { ...MAC, screenLockEnabled: true });
      const unlocked = await mac(orgId, { ...MAC, screenLockEnabled: false });
      const { applies, reasons } = await run(screenLockEnabledCheck, orgId);
      expect(applies).toBe(true);
      expect(reasons.has(locked)).toBe(false);
      expect(reasons.get(unlocked)).toEqual(["screen_lock_off"]);
    });

    test("duplicate app copies: Macs only, not applicable until one reports them", async () => {
      const orgId = await freshOrg();
      await cloud(orgId, "azure", { posture: LINUX });
      // An older Mac agent sends no app copies.
      const older = await mac(orgId, MAC);
      expect((await run(noDuplicateAppCopiesCheck, orgId)).applies).toBe(false);

      const clean = await mac(orgId, { ...MAC, appCopies: [] });
      const iterm = {
        bundleId: "com.googlecode.iterm2",
        copies: [
          { path: "/Applications/iTerm Rosetta.app", version: "3.4.15" },
          { path: "/Applications/iTerm.app", version: "3.7.6" },
        ],
      };
      const twice = await mac(orgId, { ...MAC, appCopies: [iterm] });
      const layer = Layer.succeed(Db, db);
      expect(
        await Effect.runPromise(
          Effect.provide(noDuplicateAppCopiesCheck.appliesTo({ orgId }), layer),
        ),
      ).toBe(true);
      const findings = await Effect.runPromise(
        Effect.provide(noDuplicateAppCopiesCheck.evaluate({ orgId }), layer),
      );
      expect(findings.map((f) => f.deviceId)).toEqual([twice]);
      expect(findings[0]?.detail).toEqual({
        reasons: ["duplicate_app_copies"],
        appCopies: [iterm],
      });
      expect(findings.some((f) => f.deviceId === older || f.deviceId === clean)).toBe(false);
      expect(noDuplicateAppCopiesCheck.severity).toBe("low");
      expect(noDuplicateAppCopiesCheck.controlRefs).toEqual(["asset-management"]);
    });
  },
);
