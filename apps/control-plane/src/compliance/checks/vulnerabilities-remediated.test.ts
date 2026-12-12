import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  VULNERABILITY_SCAN_SETTING_KEYS as KEYS,
  type VulnerabilityScanReport,
} from "@cloudable/contracts";
import type * as schema from "@cloudable/schema";
import {
  events,
  complianceFindingState,
  deviceVulnerabilities,
  deviceVulnerabilityScans,
  devices,
  orgs,
  physicalDevices,
  settingValues,
} from "@cloudable/schema";
import { eq, inArray } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { Effect, Layer } from "effect";
import { Db } from "../../db/layer";
import { recordVulnerabilityScan } from "../../domain/vulnerability-scan/ingest";
import { deviceVulnerabilityView } from "../../domain/vulnerability-scan/queries";
import { readVulnerabilityScanSettings } from "../../domain/vulnerability-scan/settings";
import { insertCloudDevices } from "../../test-support/cloud-device";
import { connectAndMigrate } from "../../test-support/db";
import { isDbReachable } from "../../testing/db-reachable";
import { CHECK_ID, vulnerabilitiesRemediatedCheck } from "./vulnerabilities-remediated";

const databaseUrl =
  process.env.DATABASE_URL ?? "postgres://cloudable:cloudable@localhost:5442/cloudable";

const DAY = 24 * 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms);

describe.skipIf(!(await isDbReachable(databaseUrl)))(
  "vulnerabilities-remediated check (requires Postgres at DATABASE_URL)",
  () => {
    let db: PostgresJsDatabase<typeof schema>;
    let close: () => Promise<void>;
    const orgIds: string[] = [];

    beforeAll(async () => {
      const conn = await connectAndMigrate(databaseUrl);
      db = conn.db;
      close = conn.close;
    });

    afterAll(async () => {
      if (!close) return;
      if (orgIds.length > 0) {
        await db.delete(events).where(inArray(events.orgId, orgIds));
        const orgDevices = db
          .select({ id: devices.id })
          .from(devices)
          .where(inArray(devices.orgId, orgIds));
        await db
          .delete(deviceVulnerabilities)
          .where(inArray(deviceVulnerabilities.deviceId, orgDevices));
        await db
          .delete(deviceVulnerabilityScans)
          .where(inArray(deviceVulnerabilityScans.deviceId, orgDevices));
        await db
          .delete(complianceFindingState)
          .where(inArray(complianceFindingState.orgId, orgIds));
        await db.delete(settingValues).where(inArray(settingValues.scopeId, orgIds));
        await db.delete(devices).where(inArray(devices.orgId, orgIds));
        await db.delete(orgs).where(inArray(orgs.id, orgIds));
      }
      await close();
    });

    const run = <A>(effect: Effect.Effect<A, never, Db>) =>
      Effect.runPromise(Effect.provide(effect, Layer.succeed(Db, db)));

    async function seedOrg(
      options: { enabled?: boolean; settings?: Record<string, unknown>; enabledAt?: Date } = {},
    ) {
      const [org] = await db
        .insert(orgs)
        .values({ name: `org-${crypto.randomUUID()}` })
        .returning();
      if (!org) throw new Error("seed failed");
      orgIds.push(org.id);
      const values: Record<string, unknown> = {
        ...(options.enabled === false ? {} : { [KEYS.enabled]: true }),
        ...options.settings,
      };
      for (const [key, value] of Object.entries(values)) {
        await db.insert(settingValues).values({
          scopeType: "org",
          scopeId: org.id,
          key,
          value,
          source: "org",
          updatedAt: key === KEYS.enabled ? (options.enabledAt ?? ago(60 * DAY)) : new Date(),
        });
      }
      return org.id;
    }

    async function seedDevice(
      orgId: string,
      options: { state?: "running" | "stopped" | "archived_restorable"; createdAt?: Date } = {},
    ) {
      const [device] = await insertCloudDevices(db, {
        orgId,
        name: `m-${crypto.randomUUID().slice(0, 8)}`,
        provider: "fake",
        region: "eastus",
        sizeSku: "Standard_B2s",
        image: "ubuntu-24.04",
        state: options.state ?? "running",
        createdAt: options.createdAt ?? ago(60 * DAY),
      });
      if (!device) throw new Error("seed failed");
      return device.id;
    }

    const seedScan = (
      deviceId: string,
      options: { finishedAgo: number; dbAgeAtScan?: number | null } = { finishedAgo: 1 * DAY },
    ) => {
      const finishedAt = ago(options.finishedAgo);
      return db.insert(deviceVulnerabilityScans).values({
        deviceId,
        scanId: crypto.randomUUID(),
        scanner: "trivy",
        scannerVersion: "0.75.0",
        outcome: "completed",
        startedAt: new Date(finishedAt.getTime() - 60_000),
        finishedAt,
        dbBuiltAt:
          options.dbAgeAtScan === null
            ? null
            : new Date(finishedAt.getTime() - (options.dbAgeAtScan ?? 6 * 60 * 60 * 1000)),
        counts: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
      });
    };

    const seedFinding = (
      deviceId: string,
      options: {
        id?: string;
        severity: "critical" | "high" | "medium" | "low";
        fixAvailableAgo: number | null;
        resolved?: boolean;
        packageName?: string;
      },
    ) =>
      db.insert(deviceVulnerabilities).values({
        deviceId,
        vulnerabilityId: options.id ?? `CVE-${crypto.randomUUID().slice(0, 8)}`,
        packageName: options.packageName ?? "openssl",
        installedVersion: "3.0.2",
        fixedVersion: options.fixAvailableAgo === null ? null : "3.0.3",
        severity: options.severity,
        firstSeenAt: ago((options.fixAvailableAgo ?? 1 * DAY) + DAY),
        lastSeenAt: new Date(),
        fixAvailableSince: options.fixAvailableAgo === null ? null : ago(options.fixAvailableAgo),
        resolvedAt: options.resolved ? new Date() : null,
      });

    const evaluate = (orgId: string) => run(vulnerabilitiesRemediatedCheck.evaluate({ orgId }));

    /** What the device's agent last reported as its running kernel (`uname -r`). */
    const setRunningKernel = (deviceId: string, kernelRelease: string | null) =>
      db
        .update(devices)
        .set({
          posture: {
            collectedAt: new Date().toISOString(),
            platform: "linux",
            osName: "Ubuntu",
            osVersion: "24.04",
            diskEncrypted: null,
            firewallEnabled: null,
            pendingUpdates: null,
            pendingSecurityUpdates: null,
            autoUpdatesEnabled: null,
            sipEnabled: null,
            gatekeeperEnabled: null,
            screenLockEnabled: null,
            serialNumber: null,
            model: null,
            kernelRelease,
          },
        })
        .where(eq(devices.id, deviceId));

    // golden-comet's previous kernel, kept by Ubuntu as a boot fallback.
    const PREVIOUS_KERNEL_PACKAGES = [
      "linux-azure-7.0-cloud-tools-7.0.0-1017",
      "linux-azure-7.0-headers-7.0.0-1017",
      "linux-azure-7.0-tools-7.0.0-1017",
      "linux-cloud-tools-7.0.0-1017",
      "linux-headers-7.0.0-1017",
      "linux-modules-7.0.0-1017-azure",
      "linux-tools-7.0.0-1017",
      "linux-image-7.0.0-1017-azure",
    ];
    const seedPreviousKernelFindings = async (deviceId: string) => {
      for (const packageName of PREVIOUS_KERNEL_PACKAGES) {
        await seedFinding(deviceId, {
          severity: "critical",
          fixAvailableAgo: 60 * DAY,
          packageName,
        });
        await seedFinding(deviceId, { severity: "high", fixAvailableAgo: 60 * DAY, packageName });
      }
    };

    describe("a kernel that is installed but not running", () => {
      test("its overdue fixes do not fail the check (golden-comet)", async () => {
        const orgId = await seedOrg();
        const deviceId = await seedDevice(orgId);
        await seedScan(deviceId);
        await setRunningKernel(deviceId, "7.0.0-1020-azure");
        await seedPreviousKernelFindings(deviceId);
        // The running kernel's packages and kernel-neutral ones, none overdue.
        await seedFinding(deviceId, {
          severity: "critical",
          fixAvailableAgo: 2 * DAY,
          packageName: "linux-modules-7.0.0-1020-azure",
        });
        await seedFinding(deviceId, {
          severity: "high",
          fixAvailableAgo: null,
          packageName: "linux-libc-dev",
        });
        expect(await evaluate(orgId)).toEqual([]);
      });

      test("booting into that kernel makes them count", async () => {
        const orgId = await seedOrg();
        const deviceId = await seedDevice(orgId);
        await seedScan(deviceId);
        await setRunningKernel(deviceId, "7.0.0-1020-azure");
        await seedPreviousKernelFindings(deviceId);
        expect(await evaluate(orgId)).toEqual([]);

        await setRunningKernel(deviceId, "7.0.0-1017-azure");
        const findings = await evaluate(orgId);
        expect(findings).toHaveLength(1);
        expect(reasonsOf(findings[0] as never)).toEqual(["fix_overdue"]);
        expect(findings[0]?.detail.overdueFixes).toBe(PREVIOUS_KERNEL_PACKAGES.length * 2);
        expect(findings[0]?.detail.notRunningKernel).toEqual({ open: 0, overdueFixes: 0 });
      });

      test("an agent that does not report its kernel has nothing left out", async () => {
        const orgId = await seedOrg();
        const deviceId = await seedDevice(orgId);
        await seedScan(deviceId);
        await seedPreviousKernelFindings(deviceId);
        const findings = await evaluate(orgId);
        expect(reasonsOf(findings[0] as never)).toEqual(["fix_overdue"]);
        expect(findings[0]?.detail.runningKernel).toBeNull();
      });

      test("the device view keeps them open and lists them apart", async () => {
        const orgId = await seedOrg();
        const deviceId = await seedDevice(orgId);
        await seedScan(deviceId);
        await setRunningKernel(deviceId, "7.0.0-1020-azure");
        await seedPreviousKernelFindings(deviceId);
        await seedFinding(deviceId, {
          severity: "high",
          fixAvailableAgo: null,
          packageName: "linux-libc-dev",
        });
        const settings = await Effect.runPromise(readVulnerabilityScanSettings(db, orgId));
        const view = await Effect.runPromise(
          deviceVulnerabilityView(db, { orgId, deviceId, settings, now: new Date() }),
        );
        const n = PREVIOUS_KERNEL_PACKAGES.length;
        expect(view?.runningKernel).toBe("7.0.0-1020-azure");
        expect(view?.open.counts).toMatchObject({ critical: n, high: n + 1 });
        expect(view?.open.notRunningKernel).toEqual({
          counts: { critical: n, high: n, medium: 0, low: 0, unknown: 0 },
          fixable: 2 * n,
        });
        const marked = view?.findings.filter((finding) => finding.notRunningKernel) ?? [];
        expect(marked).toHaveLength(2 * n);
        expect(
          view?.findings.find((finding) => finding.packageName === "linux-libc-dev")
            ?.notRunningKernel,
        ).toBe(false);
      });

      test("kernel-neutral packages always count, and the detail shows what was left out", async () => {
        const orgId = await seedOrg();
        const deviceId = await seedDevice(orgId);
        await seedScan(deviceId);
        await setRunningKernel(deviceId, "7.0.0-1020-azure");
        await seedPreviousKernelFindings(deviceId);
        await seedFinding(deviceId, {
          id: "CVE-LIBC",
          severity: "high",
          fixAvailableAgo: 60 * DAY,
          packageName: "linux-libc-dev",
        });
        await seedFinding(deviceId, {
          severity: "low",
          fixAvailableAgo: null,
          packageName: "linux-tools-7.0.0-1017",
        });
        const findings = await evaluate(orgId);
        expect(findings).toHaveLength(1);
        expect(reasonsOf(findings[0] as never)).toEqual(["fix_overdue"]);
        expect(findings[0]?.detail.overdueFixes).toBe(1);
        expect(findings[0]?.detail.overdue).toEqual([
          expect.objectContaining({ vulnerabilityId: "CVE-LIBC" }),
        ]);
        expect(findings[0]?.detail.runningKernel).toBe("7.0.0-1020-azure");
        expect(findings[0]?.detail.notRunningKernel).toEqual({
          open: PREVIOUS_KERNEL_PACKAGES.length * 2 + 1,
          overdueFixes: PREVIOUS_KERNEL_PACKAGES.length * 2,
        });
      });
    });
    const reasonsOf = (finding: { detail: Record<string, unknown> }) => finding.detail.reasons;

    test("is a high severity check evidencing vulnerability management", () => {
      expect(vulnerabilitiesRemediatedCheck.id).toBe(CHECK_ID);
      expect(vulnerabilitiesRemediatedCheck.severity).toBe("high");
      expect(vulnerabilitiesRemediatedCheck.controlRefs).toEqual(["vulnerability-management"]);
    });

    test("does not apply while scanning is off, and applies once it is on", async () => {
      const off = await seedOrg({ enabled: false });
      const on = await seedOrg();
      await seedDevice(off);
      await seedDevice(on);
      expect(await run(vulnerabilitiesRemediatedCheck.appliesTo({ orgId: off }))).toBe(false);
      expect(await run(vulnerabilitiesRemediatedCheck.appliesTo({ orgId: on }))).toBe(true);
    });

    async function seedMac(orgId: string, options: { lostAt?: Date } = {}) {
      const [mac] = await db
        .insert(devices)
        .values({
          orgId,
          name: `mac-${crypto.randomUUID().slice(0, 8)}`,
          kind: "physical",
          state: "running",
          createdAt: ago(60 * DAY),
        })
        .returning();
      if (!mac) throw new Error("seed failed");
      await db.insert(physicalDevices).values({ deviceId: mac.id, lostAt: options.lostAt ?? null });
      return mac.id;
    }

    /** A Mac's `brew vulns` scan, as its agent reports it. */
    const macReport = (
      overrides: Partial<VulnerabilityScanReport> = {},
    ): VulnerabilityScanReport => {
      const finishedAt = new Date(Date.now() - 60_000).toISOString();
      return {
        scanId: crypto.randomUUID(),
        scanner: "brew-vulns",
        scannerVersion: "7.0.17",
        scope: "os",
        startedAt: new Date(Date.now() - 120_000).toISOString(),
        finishedAt,
        outcome: "completed",
        dbBuiltAt: finishedAt,
        truncated: false,
        findings: [
          {
            vulnerabilityId: "CVE-2026-32316",
            ecosystem: "brew",
            packageName: "brew:jq",
            installedVersion: "1.8.1",
            fixedVersion: null,
            severity: "high",
          },
          {
            vulnerabilityId: "CVE-2026-55868",
            ecosystem: "brew",
            packageName: "brew:srt",
            installedVersion: "1.5.4",
            fixedVersion: "1.5.5",
            severity: "critical",
          },
        ],
        coverage: { checked: 178, skipped: 81, approximate: 4 },
        ...overrides,
      };
    };

    const macFailure = (
      failureReason: "homebrew_missing" | "homebrew_too_old",
    ): VulnerabilityScanReport => ({
      scanId: crypto.randomUUID(),
      scanner: "brew-vulns",
      scannerVersion: failureReason === "homebrew_too_old" ? "4.6.0" : null,
      scope: "os",
      startedAt: new Date(Date.now() - 120_000).toISOString(),
      finishedAt: new Date(Date.now() - 60_000).toISOString(),
      outcome: "failed",
      failureReason,
    });

    const ingest = (orgId: string, deviceId: string, report: VulnerabilityScanReport) =>
      Effect.runPromise(
        recordVulnerabilityScan(db, { orgId, deviceId, report, receivedAt: new Date() }),
      );

    describe("a Mac", () => {
      test("applies to an org whose only device is a Mac, which is never scanned until it is", async () => {
        const orgId = await seedOrg();
        const mac = await seedMac(orgId);
        expect(await run(vulnerabilitiesRemediatedCheck.appliesTo({ orgId }))).toBe(true);
        expect((await evaluate(orgId)).map((f) => [f.deviceId, reasonsOf(f)])).toEqual([
          [mac, ["never_scanned"]],
        ]);
        await ingest(orgId, mac, macReport());
        // A Critical with a released fix, just found: inside its window. A High with no fix.
        expect(await evaluate(orgId)).toEqual([]);
      });

      test("an overdue released fix fails it, with the same windows as a cloud device", async () => {
        const orgId = await seedOrg();
        const mac = await seedMac(orgId);
        await ingest(orgId, mac, macReport());
        await db
          .update(deviceVulnerabilities)
          .set({ fixAvailableSince: ago(8 * DAY) })
          .where(eq(deviceVulnerabilities.deviceId, mac));
        const findings = await evaluate(orgId);
        expect(findings.map((f) => f.deviceId)).toEqual([mac]);
        expect(reasonsOf(findings[0] as never)).toEqual(["fix_overdue"]);
        expect(findings[0]?.detail.overdue).toEqual([
          expect.objectContaining({ vulnerabilityId: "CVE-2026-55868" }),
        ]);
      });

      test("the device view says it is a Mac and what the scan covered", async () => {
        const orgId = await seedOrg();
        const mac = await seedMac(orgId);
        await ingest(orgId, mac, macReport());
        const settings = await Effect.runPromise(readVulnerabilityScanSettings(db, orgId));
        const view = await Effect.runPromise(
          deviceVulnerabilityView(db, { orgId, deviceId: mac, settings, now: new Date() }),
        );
        expect(view?.deviceKind).toBe("physical");
        expect(view?.status).toBe("current");
        expect(view?.dbStale).toBe(false);
        expect(view?.lastScan?.scanner).toBe("brew-vulns");
        expect(view?.lastScan?.coverage).toEqual({ checked: 178, skipped: 81, approximate: 4 });
        expect(view?.open.fixable).toBe(1);
        expect(view?.findings.map((f) => [f.packageName, f.ecosystem])).toEqual([
          ["brew:srt", "brew"],
          ["brew:jq", "brew"],
        ]);
      });

      test("a Mac with no Homebrew is not failed for scans it cannot run", async () => {
        const orgId = await seedOrg();
        const mac = await seedMac(orgId);
        await ingest(orgId, mac, macFailure("homebrew_missing"));
        expect(await evaluate(orgId)).toEqual([]);
        // Homebrew too old is the admin's to fix: still never scanned.
        const old = await seedMac(orgId);
        await ingest(orgId, old, macFailure("homebrew_too_old"));
        expect((await evaluate(orgId)).map((f) => [f.deviceId, reasonsOf(f)])).toEqual([
          [old, ["never_scanned"]],
        ]);
      });

      test("a lost Mac is not failed for scans it cannot run, but is for an overdue fix", async () => {
        const orgId = await seedOrg();
        const lost = await seedMac(orgId, { lostAt: ago(3 * DAY) });
        expect(await evaluate(orgId)).toEqual([]);
        await seedFinding(lost, { severity: "critical", fixAvailableAgo: 20 * DAY });
        expect((await evaluate(orgId)).map((f) => [f.deviceId, reasonsOf(f)])).toEqual([
          [lost, ["fix_overdue"]],
        ]);
      });
    });

    test("passes for a running device with a recent scan and nothing overdue", async () => {
      const orgId = await seedOrg();
      const deviceId = await seedDevice(orgId);
      await seedScan(deviceId);
      await seedFinding(deviceId, { severity: "critical", fixAvailableAgo: 2 * DAY });
      expect(await evaluate(orgId)).toEqual([]);
    });

    test("an unreadable scan stays never_scanned until a real compact scan is ingested", async () => {
      // Captured from the fixed scan manager on Ubuntu 24.04, trimmed to four findings.
      const captured = JSON.parse(
        readFileSync(
          new URL(
            "../../../../agent/src/vulnerability-scan/fixtures/trivy-ubuntu-24.04-agent-report.json",
            import.meta.url,
          ),
          "utf8",
        ),
      ) as VulnerabilityScanReport;
      const orgId = await seedOrg();
      const deviceId = await seedDevice(orgId);
      const receivedAt = new Date();
      const common = {
        scanner: captured.scanner,
        scannerVersion: captured.scannerVersion,
        scope: captured.scope,
        startedAt: ago(60_000).toISOString(),
        finishedAt: receivedAt.toISOString(),
      };
      await Effect.runPromise(
        recordVulnerabilityScan(db, {
          orgId,
          deviceId,
          receivedAt,
          report: {
            ...common,
            scanId: crypto.randomUUID(),
            outcome: "failed",
            failureReason: "unreadable_output",
          },
        }),
      );
      expect(reasonsOf((await evaluate(orgId))[0] as never)).toEqual(["never_scanned"]);

      await Effect.runPromise(
        recordVulnerabilityScan(db, {
          orgId,
          deviceId,
          receivedAt,
          report: {
            ...captured,
            ...common,
            scanId: crypto.randomUUID(),
            dbBuiltAt: ago(6 * 60 * 60 * 1000).toISOString(),
          },
        }),
      );
      expect(await evaluate(orgId)).toEqual([]);
      const stored = await db
        .select()
        .from(deviceVulnerabilities)
        .where(eq(deviceVulnerabilities.deviceId, deviceId));
      expect(stored).toHaveLength(4);
      expect(
        stored.every((finding) => finding.severity === "critical" && finding.fixedVersion === null),
      ).toBe(true);
      const scans = await db
        .select()
        .from(deviceVulnerabilityScans)
        .where(eq(deviceVulnerabilityScans.deviceId, deviceId));
      expect(scans.find((scan) => scan.outcome === "completed")?.counts.critical).toBe(4);
      const recorded = await db.select().from(events).where(eq(events.deviceId, deviceId));
      expect(recorded.map((event) => event.type).sort()).toEqual([
        "device.vulnerability_scan_completed",
        "device.vulnerability_scan_failed",
      ]);
    });

    test("fails for a Critical whose fix has been available longer than 7 days", async () => {
      const orgId = await seedOrg();
      const deviceId = await seedDevice(orgId);
      await seedScan(deviceId);
      await seedFinding(deviceId, {
        id: "CVE-2026-9999",
        severity: "critical",
        fixAvailableAgo: 8 * DAY,
      });

      const findings = await evaluate(orgId);
      expect(findings).toHaveLength(1);
      expect(findings[0]?.deviceId).toBe(deviceId);
      expect(reasonsOf(findings[0] as never)).toEqual(["fix_overdue"]);
      expect(findings[0]?.detail.overdue).toEqual([
        expect.objectContaining({ vulnerabilityId: "CVE-2026-9999", severity: "critical" }),
      ]);
    });

    test("uses 30 days for a High", async () => {
      const orgId = await seedOrg();
      const fine = await seedDevice(orgId);
      const late = await seedDevice(orgId);
      for (const id of [fine, late]) await seedScan(id);
      await seedFinding(fine, { severity: "high", fixAvailableAgo: 29 * DAY });
      await seedFinding(late, { severity: "high", fixAvailableAgo: 31 * DAY });

      const findings = await evaluate(orgId);
      expect(findings.map((f) => f.deviceId)).toEqual([late]);
    });

    test("uses the org's own windows", async () => {
      const orgId = await seedOrg({ settings: { [KEYS.remediationDaysCritical]: 1 } });
      const deviceId = await seedDevice(orgId);
      await seedScan(deviceId);
      await seedFinding(deviceId, { severity: "critical", fixAvailableAgo: 2 * DAY });
      expect(await evaluate(orgId)).toHaveLength(1);
    });

    test("a vulnerability with no fix never fails the check, however old", async () => {
      const orgId = await seedOrg();
      const deviceId = await seedDevice(orgId);
      await seedScan(deviceId);
      await seedFinding(deviceId, { severity: "critical", fixAvailableAgo: null });
      expect(await evaluate(orgId)).toEqual([]);
    });

    test("Medium and Low never fail it, and resolved findings do not count", async () => {
      const orgId = await seedOrg();
      const deviceId = await seedDevice(orgId);
      await seedScan(deviceId);
      await seedFinding(deviceId, { severity: "medium", fixAvailableAgo: 400 * DAY });
      await seedFinding(deviceId, { severity: "low", fixAvailableAgo: 400 * DAY });
      await seedFinding(deviceId, {
        severity: "critical",
        fixAvailableAgo: 400 * DAY,
        resolved: true,
      });
      expect(await evaluate(orgId)).toEqual([]);
    });

    test("a running device whose last scan is older than the schedule allows is overdue", async () => {
      const orgId = await seedOrg();
      const ok = await seedDevice(orgId);
      const late = await seedDevice(orgId);
      await seedScan(ok, { finishedAgo: 7 * DAY });
      await seedScan(late, { finishedAgo: 9 * DAY });

      const findings = await evaluate(orgId);
      expect(findings.map((f) => f.deviceId)).toEqual([late]);
      expect(reasonsOf(findings[0] as never)).toEqual(["scan_overdue"]);
    });

    test("a daily schedule is overdue much sooner", async () => {
      const orgId = await seedOrg({
        settings: { [KEYS.scanDays]: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] },
      });
      const deviceId = await seedDevice(orgId);
      await seedScan(deviceId, { finishedAgo: 3 * DAY });
      expect(reasonsOf((await evaluate(orgId))[0] as never)).toEqual(["scan_overdue"]);
    });

    test("a device never scanned gets a day from the later of its creation and the switch-on", async () => {
      const orgId = await seedOrg({ enabledAt: ago(10 * DAY) });
      const fresh = await seedDevice(orgId, { createdAt: ago(60 * 60 * 1000) });
      const waiting = await seedDevice(orgId, { createdAt: ago(3 * DAY) });
      const findings = await evaluate(orgId);
      expect(findings.map((f) => f.deviceId)).toEqual([waiting]);
      expect(reasonsOf(findings[0] as never)).toEqual(["never_scanned"]);
      expect(fresh).toBeDefined();
    });

    test("switching scanning on starts the clock for old devices too", async () => {
      const orgId = await seedOrg({ enabledAt: ago(60 * 60 * 1000) });
      await seedDevice(orgId, { createdAt: ago(200 * DAY) });
      expect(await evaluate(orgId)).toEqual([]);
    });

    test("a scan against a stale database does not count", async () => {
      const orgId = await seedOrg();
      const deviceId = await seedDevice(orgId);
      await seedScan(deviceId, { finishedAgo: 1 * DAY, dbAgeAtScan: 10 * DAY });
      expect(reasonsOf((await evaluate(orgId))[0] as never)).toEqual(["database_stale"]);
    });

    test("a stopped device is not failed for scans it cannot run, but is for an overdue fix", async () => {
      const orgId = await seedOrg();
      const idle = await seedDevice(orgId, { state: "stopped" });
      const exposed = await seedDevice(orgId, { state: "stopped" });
      await seedScan(idle, { finishedAgo: 40 * DAY });
      await seedScan(exposed, { finishedAgo: 40 * DAY });
      await seedFinding(exposed, { severity: "critical", fixAvailableAgo: 20 * DAY });

      const findings = await evaluate(orgId);
      expect(findings.map((f) => f.deviceId)).toEqual([exposed]);
      expect(reasonsOf(findings[0] as never)).toEqual(["fix_overdue"]);
    });

    test("an archived device is out of scope entirely", async () => {
      const orgId = await seedOrg();
      const deviceId = await seedDevice(orgId, { state: "archived_restorable" });
      await seedFinding(deviceId, { severity: "critical", fixAvailableAgo: 90 * DAY });
      expect(await evaluate(orgId)).toEqual([]);
    });

    test("one finding per device, with every reason on it", async () => {
      const orgId = await seedOrg();
      const deviceId = await seedDevice(orgId);
      await seedScan(deviceId, { finishedAgo: 12 * DAY });
      await seedFinding(deviceId, { severity: "critical", fixAvailableAgo: 30 * DAY });
      await seedFinding(deviceId, { severity: "high", fixAvailableAgo: 60 * DAY });

      const findings = await evaluate(orgId);
      expect(findings).toHaveLength(1);
      expect(reasonsOf(findings[0] as never)).toEqual(["fix_overdue", "scan_overdue"]);
      expect(findings[0]?.detail.overdueFixes).toBe(2);
    });

    test("another org's devices never appear", async () => {
      const mine = await seedOrg();
      const theirs = await seedOrg();
      const theirDevice = await seedDevice(theirs);
      await seedFinding(theirDevice, { severity: "critical", fixAvailableAgo: 90 * DAY });
      expect(await evaluate(mine)).toEqual([]);
      expect(await evaluate(theirs)).toHaveLength(1);
    });

    test("a finding keeps its first-seen time across evaluations, and closes when fixed", async () => {
      const orgId = await seedOrg();
      const deviceId = await seedDevice(orgId);
      await seedScan(deviceId);
      const [row] = await db
        .insert(deviceVulnerabilities)
        .values({
          deviceId,
          vulnerabilityId: "CVE-2026-1111",
          packageName: "openssl",
          installedVersion: "3.0.2",
          fixedVersion: "3.0.3",
          severity: "critical",
          firstSeenAt: ago(20 * DAY),
          lastSeenAt: new Date(),
          fixAvailableSince: ago(20 * DAY),
        })
        .returning();

      const first = await evaluate(orgId);
      const second = await evaluate(orgId);
      expect(second[0]?.firstSeenAt.getTime()).toBe(first[0]?.firstSeenAt.getTime() ?? -1);

      await db
        .update(deviceVulnerabilities)
        .set({ resolvedAt: new Date() })
        .where(eq(deviceVulnerabilities.id, row?.id ?? ""));
      expect(await evaluate(orgId)).toEqual([]);
      const state = await db
        .select()
        .from(complianceFindingState)
        .where(eq(complianceFindingState.orgId, orgId));
      expect(state).toHaveLength(0);
    });
  },
);
