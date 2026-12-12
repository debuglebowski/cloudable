import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EVENT_TYPES } from "@cloudable/events";
import postgres from "postgres";
import { config } from "../src/config";
import { generateBigDataset } from "./migration-upgrade/big-dataset";
import {
  type DatabaseDump,
  compareDumps,
  dumpDatabase,
  dumpSchema,
  expectedEventPayload,
  renameEventType,
} from "./migration-upgrade/fingerprint";
import { AgentClient, ApiClient } from "./migration-upgrade/http";
import {
  OLD_EVENT_TYPES,
  OLD_SECRETS,
  type SeedResult,
  seedOld,
  writeOldBinariesDir,
} from "./migration-upgrade/seed-old";
import { type RunningServer, startServer } from "./migration-upgrade/server";
import { cloneDatabase, timeMigrations } from "./migration-upgrade/timing";

/**
 * Deploying migrations 0038-0042 onto a database the old code filled.
 *
 * Every other check starts from an empty database migrated to head. Production does not:
 * it holds real data the pre-rename code wrote (last pre-rename commit: `OLD_REF`, 7a44aa5).
 * This check rebuilds that:
 *
 * 1. The OLD control plane (built from `OLD_TREE`, a checkout of the old commit) boots on an
 *    empty database, which migrates it to 0037 with the old migration files.
 * 2. It is driven over its real HTTP API, as people and agents drove it: people, profiles,
 *    packages, approvals, devices on the fake provider, agent attest and reports (packages,
 *    volume usage, hardening, scanner, scans), package actions, a resize, stop and start,
 *    sessions, SSH certificates, an elevation, snapshots and an archive, offboarding, an apt
 *    repository. What the old API cannot produce on a test rig is written with SQL in the old
 *    code's shapes, and listed (`synthesizedTypes`, plus the restore rows and the Azure shape
 *    of the archived device, see `seed-old.ts`). Every old event type is there at least once.
 * 3. The whole database is dumped.
 * 4. This commit's control plane boots on it and migrates it, as a deploy does
 *    (`migrateOnBoot`). Each migration is also timed on its own, on a copy.
 * 5. The dump after is compared row by row with the dump before, transformed by the rules
 *    of the rename (worked out here in TypeScript, not by the migration's SQL).
 * 6. The migrated data is used through the new API, and the old devices' `jt.` tokens attest.
 * 7. A second boot changes nothing.
 * 8. 0038 runs on a big generated event table, timed, with a reader measuring how long it is
 *    blocked.
 *
 * Not covered: Entra database auth (the migration runs as the managed identity in production,
 * as the owner of every table here), Azure itself (devices use the fake provider; the archived
 * one is given an Azure shape with SQL), and the old revision still serving while the new one
 * migrates (it waits on the migration's locks, then fails on the renamed tables).
 *
 * About a minute. `bun run test:migration-upgrade`; CI runs it in
 * migration-upgrade-check.yml. Needs Postgres at DATABASE_URL (any database: the check
 * creates and drops its own) and `OLD_TREE` with its dependencies installed. Skips without
 * them, unless `MIGRATION_UPGRADE_CHECK_REQUIRED=1`.
 */

const OLD_TREE = process.env.OLD_TREE ?? "";
const BIG_EVENTS = Number(process.env.MIGRATION_UPGRADE_BIG_EVENTS ?? 200_000);
/** Generous: a deploy's container startup budget is minutes, and 0038 is the slow one. */
const BOOT_BUDGET_MS = 120_000;
const BIG_BOOT_BUDGET_MS = 300_000;
/** 0038 rewrites every event row. On the big table it must stay well under this. */
const BIG_0038_BUDGET_MS = 120_000;

const NEW_MIGRATIONS = join(import.meta.dir, "../../../packages/schema/migrations");
const CONTROL_PLANE_DIR = join(import.meta.dir, "..");
/** Index of 0038 in the journal: the first migration this check is about. */
const FIRST_NEW = 38;
const ORG_A_OWNER = "owner@a.example";

const serverUp = async (url: string): Promise<boolean> => {
  const probe = postgres(url, { max: 1, connect_timeout: 3, onnotice: () => {} });
  try {
    await probe`select 1`;
    return true;
  } catch {
    return false;
  } finally {
    await probe.end({ timeout: 1 });
  }
};

const dbReachable = await serverUp(config.databaseUrl);
const oldTreeReady =
  OLD_TREE !== "" && existsSync(join(OLD_TREE, "apps/control-plane/node_modules"));
const ready = dbReachable && oldTreeReady;
if (!ready && process.env.MIGRATION_UPGRADE_CHECK_REQUIRED === "1") {
  throw new Error(
    `MIGRATION_UPGRADE_CHECK_REQUIRED is set but ${
      dbReachable
        ? "OLD_TREE is unset or has no dependencies installed"
        : "Postgres does not answer"
    }`,
  );
}

/** A table's rows from a dump; throws when the table is missing. */
const rows = (dump: DatabaseDump, table: string) => {
  const found = dump[table];
  if (!found) throw new Error(`table ${table} is missing from the dump`);
  return found.rows;
};

const dbUrl = (name: string) => {
  const url = new URL(config.databaseUrl);
  url.pathname = `/${name}`;
  return url.toString();
};
const adminUrl = dbUrl("postgres");

async function createDatabase(name: string) {
  const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }
}
async function dropDatabase(name: string) {
  const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  } finally {
    await admin.end();
  }
}

describe.skipIf(!ready)("migrations 0038-0042 on a database the old code filled", () => {
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
  const dbName = `cloudable_mu_${suffix}`;
  const copyName = `cloudable_mu_${suffix}_copy`;
  const url = dbUrl(dbName);
  const workDir = mkdtempSync(join(tmpdir(), "migration-upgrade-"));
  const logDir = process.env.MIGRATION_UPGRADE_LOG_DIR ?? join(workDir, "logs");
  let sql: postgres.Sql;
  let seed: SeedResult;
  let before: DatabaseDump;
  let after: DatabaseDump;
  let server: RunningServer | undefined;
  let serverRuns = 0;
  const report: string[] = [];

  const startNewServer = async (budgetMs = BOOT_BUDGET_MS, databaseUrl = url) => {
    serverRuns += 1;
    return startServer({
      controlPlaneDir: CONTROL_PLANE_DIR,
      databaseUrl,
      logPath: join(logDir, `new-control-plane-${serverRuns}.log`),
      bootBudgetMs: budgetMs,
      env: { ...OLD_SECRETS, ADMIN_ACCESS_POLICY: "never" },
    });
  };
  const ownerApi = (orgId: string) => {
    const token = seed.ownerTokens[orgId];
    if (!server || !token) throw new Error("no server or no owner token");
    return new ApiClient(server.baseUrl, token);
  };

  beforeAll(async () => {
    mkdirSync(logDir, { recursive: true });
    await createDatabase(dbName);

    // 1-2. The old control plane migrates the empty database to 0037 and is driven.
    const binDir = join(workDir, "old-binaries");
    writeOldBinariesDir(binDir);
    const old = await startServer({
      controlPlaneDir: join(OLD_TREE, "apps/control-plane"),
      databaseUrl: url,
      logPath: join(logDir, "old-control-plane.log"),
      bootBudgetMs: BOOT_BUDGET_MS,
      env: {
        ...OLD_SECRETS,
        DEFAULT_ADMIN_EMAIL: ORG_A_OWNER,
        DEFAULT_ADMIN_PASSWORD: "migration-upgrade-check-password",
        AGENT_BINARIES_DIR: binDir,
      },
    });
    sql = postgres(url, { max: 4, onnotice: () => {} });
    try {
      seed = await seedOld({ baseUrl: old.baseUrl, sql, ownerEmail: ORG_A_OWNER });
    } finally {
      await old.stop();
    }
    // Production's devices are weeks old. One stays new, inside the 24-hour posture grace.
    await sql`update machines set created_at = now() - interval '30 days' where name <> 'hana-dev'`;
    report.push(`old event types written with SQL: ${seed.synthesizedTypes.join(", ")}`);

    // 3. Everything, before.
    before = await dumpDatabase(sql);
    await sql.end();

    // 4a. Each migration timed on its own, on a copy.
    await cloneDatabase(adminUrl, dbName, copyName);
    const timings = await timeMigrations(dbUrl(copyName), NEW_MIGRATIONS, FIRST_NEW);
    await dropDatabase(copyName);
    report.push(
      `per-migration timings (seeded data): ${timings.map((t) => `${t.tag} ${t.ms} ms`).join(", ")}`,
    );

    // 4b. This commit's control plane boots on it, as a deploy does.
    server = await startNewServer();
    report.push(`new control plane boot incl. all migrations: ${server.bootMs} ms`);
    sql = postgres(url, { max: 4, onnotice: () => {} });
    after = await dumpDatabase(sql);
  }, 600_000);

  afterAll(async () => {
    console.log(`\n--- migration upgrade check ---\n${report.join("\n")}\n`);
    await server?.stop();
    await sql?.end().catch(() => {});
    await dropDatabase(dbName).catch(() => {});
    await dropDatabase(copyName).catch(() => {});
    rmSync(workDir, { recursive: true, force: true });
  });

  test("the old migration files are this commit's 0000-0037, unchanged", () => {
    const oldJournal = JSON.parse(
      readFileSync(join(OLD_TREE, "packages/schema/migrations/meta/_journal.json"), "utf8"),
    ) as { entries: { tag: string; when: number }[] };
    const newJournal = JSON.parse(
      readFileSync(join(NEW_MIGRATIONS, "meta/_journal.json"), "utf8"),
    ) as { entries: { tag: string; when: number }[] };
    expect(oldJournal.entries.length).toBe(FIRST_NEW);
    expect(newJournal.entries.slice(0, FIRST_NEW)).toEqual(oldJournal.entries);
    for (const entry of oldJournal.entries) {
      const oldSql = readFileSync(
        join(OLD_TREE, `packages/schema/migrations/${entry.tag}.sql`),
        "utf8",
      );
      const newSql = readFileSync(join(NEW_MIGRATIONS, `${entry.tag}.sql`), "utf8");
      expect(newSql).toBe(oldSql);
    }
  });

  test("the seed went through the old API and has every old event type", () => {
    expect(seed.skipped).toEqual([]);
    const types = new Set([...rows(before, "events").values()].map((r) => String(r.type)));
    for (const type of OLD_EVENT_TYPES) expect(types.has(type)).toBe(true);
    // Devices in every state the old code had.
    const states = new Set([...rows(before, "machines").values()].map((r) => r.state));
    for (const state of [
      "running",
      "stopped",
      "archived_restorable",
      "archived_expired",
      "error",
    ]) {
      expect(states.has(state)).toBe(true);
    }
  });

  test("the new control plane migrated the old database on boot", async () => {
    const [row] = await sql<
      { n: number }[]
    >`select count(*)::int as n from drizzle.__drizzle_migrations`;
    const journal = JSON.parse(
      readFileSync(join(NEW_MIGRATIONS, "meta/_journal.json"), "utf8"),
    ) as {
      entries: unknown[];
    };
    expect(row?.n).toBe(journal.entries.length);
    expect(server?.bootMs ?? Number.POSITIVE_INFINITY).toBeLessThan(BOOT_BUDGET_MS);
  });

  test("existing rows survive with the expected migration changes", () => {
    const { diffs, extra } = compareDumps(before, after);
    if (diffs.length > 0) {
      throw new Error(
        `${diffs.length} difference(s):\n${diffs
          .slice(0, 20)
          .map((d) => `${d.table} ${d.key}: ${d.problem}`)
          .join("\n")}`,
      );
    }
    // The only rows on top in an old table: one `org.events_rewritten` per touched org.
    expect(Object.keys(extra)).toEqual(["events"]);
    for (const row of extra.events ?? []) expect(row.type).toBe("org.events_rewritten");
    expect(after.scim_tokens?.rows.size).toBe(0);
  });

  test("every device is a cloud device, its cloud facts moved with the same values", () => {
    const devices = after.devices?.rows;
    const cloud = after.cloud_devices?.rows;
    if (!devices || !cloud) throw new Error("devices or cloud_devices missing");
    expect(devices.size).toBe(rows(before, "machines").size);
    expect(cloud.size).toBe(devices.size);
    for (const [id, machine] of rows(before, "machines")) {
      const device = devices.get(id);
      expect(device?.kind).toBe("cloud");
      expect(device?.posture).toBeNull();
      expect(device?.posture_reported_at).toBeNull();
      expect(device?.security_updates_pending_since).toBeNull();
      expect(cloud.get(id)).toEqual({
        device_id: id,
        provider: machine.provider,
        region: machine.region,
        size_sku: machine.size_sku,
        image: machine.image,
        external_resource_id: machine.external_resource_id,
        last_error: machine.last_error,
        volume_usage: machine.volume_usage,
      });
    }
    // The Azure-shaped one and the failed one carried real values.
    const values = [...cloud.values()];
    expect(values.some((c) => c.region === "swedencentral")).toBe(true);
    expect(values.some((c) => typeof c.last_error === "string")).toBe(true);
    expect(values.filter((c) => c.volume_usage !== null).length).toBeGreaterThan(3);
    for (const table of ["physical_devices", "enroll_tokens", "device_credentials"]) {
      expect(after[table]?.rows.size).toBe(0);
    }
  });

  test("events: machine.* is device.*, payloads rewritten, one org.events_rewritten per touched org", () => {
    const newTypes = new Set<string>(EVENT_TYPES);
    const rewritten = [...rows(after, "events").values()].filter(
      (r) => r.type === "org.events_rewritten",
    );
    for (const row of rows(after, "events").values()) {
      expect(String(row.type).startsWith("machine.")).toBe(false);
      // Every stored type is one this commit's code knows.
      expect(newTypes.has(String(row.type))).toBe(true);
    }

    // What each org's recording event must say, worked out from the old rows.
    const perOrg = new Map<string, { count: number; renames: Map<string, number> }>();
    for (const old of rows(before, "events").values()) {
      const oldType = String(old.type);
      const newType = renameEventType(oldType);
      const changed =
        newType !== oldType ||
        !Bun.deepEquals(expectedEventPayload(oldType, old.payload), old.payload);
      if (!changed) continue;
      const org = perOrg.get(String(old.org_id)) ?? { count: 0, renames: new Map() };
      org.count += 1;
      if (newType !== oldType) org.renames.set(oldType, (org.renames.get(oldType) ?? 0) + 1);
      perOrg.set(String(old.org_id), org);
    }
    expect(rewritten.length).toBe(perOrg.size);
    // Org C has no event that names a device: no recording event.
    const orgC = seed.orgIds[2];
    expect(perOrg.has(String(orgC))).toBe(false);
    expect(perOrg.size).toBe(2);

    const maxOldId = [...rows(before, "events").keys()].sort().at(-1) ?? "";
    const correlation = new Set(rewritten.map((r) => r.correlation_id));
    expect(correlation.size).toBe(1);
    for (const row of rewritten) {
      const want = perOrg.get(String(row.org_id));
      if (!want) throw new Error(`org.events_rewritten for an untouched org ${row.org_id}`);
      expect(String(row.id) > maxOldId).toBe(true);
      expect(String(row.id)).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
      expect(row.actor_type).toBe("system");
      expect(row.device_id).toBeNull();
      expect(row.schema_version).toBe(1);
      expect(row.payload).toEqual({
        migration: "0038_device_rename",
        rewrittenCount: want.count,
        typeRenames: [...want.renames.entries()]
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([from, count]) => ({ from, to: renameEventType(from), count })),
      });
    }
    report.push(
      `events: ${rows(before, "events").size} before, ${rows(after, "events").size} after; rewritten per org: ${[
        ...perOrg.values(),
      ]
        .map((o) => o.count)
        .join(", ")}`,
    );
  });

  test("the rewrite hits codes and keys, and leaves free text and nested data alone", () => {
    const events = [...rows(after, "events").values()];
    const payloads = (type: string) =>
      events.filter((e) => e.type === type).map((e) => e.payload as Record<string, unknown>);
    const reasons = payloads("access.session_ended").map((p) => p.reason);
    expect(reasons).toContain("device_stopped");
    expect(reasons).toContain("device_restarted");
    expect(reasons).toContain("the machine went away");
    expect(payloads("access.session_denied").map((p) => p.reason)).toContain("device_not_running");
    const attestFailures = payloads("agent.attestation_failed").map((p) => p.reason);
    expect(attestFailures).toContain("unknown_device");
    expect(attestFailures).toContain("wrong_device");
    expect(payloads("org.setting_changed").map((p) => p.key)).toContain(
      "approval_mode:device_resize",
    );
    expect(payloads("org.setting_changed").map((p) => p.key)).toContain("device.persistentPaths");
    const deviceSetting = payloads("device.setting_changed");
    expect(deviceSetting.map((p) => p.overridesLevel)).toContain("device");
    const reconciled = payloads("device.reconciled")[0] as { changes: Record<string, unknown> };
    expect(Object.keys(reconciled.changes)).toContain("machineId");
    expect(payloads("snapshot.restored")[0]).toHaveProperty("targetDeviceId");
    expect(payloads("snapshot.restored")[0]).toHaveProperty("createdNewDevice", false);
    // Stored values outside events.
    const settings = [...rows(after, "setting_values").values()];
    expect(settings.some((s) => s.scope_type === "machine" || s.source === "machine")).toBe(false);
    expect(settings.some((s) => String(s.key).startsWith("machine."))).toBe(false);
    expect(settings.map((s) => s.key)).toContain("approval_mode:device_resize");
    const sessions = [...rows(after, "sessions").values()].map((s) => s.termination_reason);
    expect(sessions).toContain("device_stopped");
    expect(sessions).toContain("device_restarted");
    const findings = [...rows(after, "compliance_finding_state").values()].map((f) => f.check_id);
    expect(findings).toContain("devices-reporting");
    const approvals = [...rows(after, "approvals").values()];
    expect(approvals.map((a) => a.action_type)).toContain("device_resize");
    expect(JSON.stringify(approvals.map((a) => a.payload))).not.toMatch(/[Mm]achine/);
    const restores = [...rows(after, "restore_requests").values()].map((r) => r.target_kind);
    expect(restores.sort()).toEqual(["existing_device", "new_device"]);
  });

  test("references still point at the same devices", async () => {
    const dangling = await sql<{ t: string; n: number }[]>`
      select 'snapshots' as t, count(*)::int as n from snapshots s
        where not exists (select 1 from devices d where d.id = s.device_id)
      union all select 'sessions', count(*)::int from sessions s
        where not exists (select 1 from devices d where d.id = s.device_id)
      union all select 'device_package_actions', count(*)::int from device_package_actions a
        where not exists (select 1 from devices d where d.id = a.device_id)
      union all select 'events', count(*)::int from events e
        where e.device_id is not null and not exists (select 1 from devices d where d.id = e.device_id)
          -- A refused attest names the device its token claimed, which need not exist.
          and e.type <> 'agent.attestation_failed'
      union all select 'elevations', count(*)::int from elevations e
        where not exists (select 1 from devices d where d.id = e.device_id)
      union all select 'device_vulnerability_scans', count(*)::int from device_vulnerability_scans s
        where not exists (select 1 from devices d where d.id = s.device_id)`;
    for (const row of dangling)
      expect({ table: row.t, dangling: row.n }).toEqual({ table: row.t, dangling: 0 });
    // Certificates scoped to device ids still name the same ids.
    for (const [id, cert] of rows(before, "certificates")) {
      expect(rows(after, "certificates").get(id)?.device_scope).toEqual(cert.machine_scope);
    }
  });

  test("the new API reads the migrated data", async () => {
    for (const orgId of seed.orgIds) {
      const api = ownerApi(orgId);
      const list = await api.ok("GET", "/api/v1/devices?limit=100");
      const ids = (list.items as { id: string }[]).map((d) => d.id).sort();
      const want = [...rows(before, "machines").values()]
        .filter((m) => m.org_id === orgId)
        .map((m) => String(m.id))
        .sort();
      expect(ids).toEqual(want);
      for (const id of ids) {
        const device = await api.ok("GET", `/api/v1/devices/${id}`);
        expect(device.id).toBe(id);
        expect(device.kind).toBe("cloud");
        await api.ok("GET", `/api/v1/devices/${id}/packages`);
        await api.ok("GET", `/api/v1/devices/${id}/vulnerabilities`);
        await api.ok("GET", `/api/v1/devices/${id}/manifest-history`);
      }
      for (const path of [
        "/api/v1/people",
        "/api/v1/profiles",
        "/api/v1/approvals",
        "/api/v1/archive/snapshots",
        "/api/v1/access/sessions",
        "/api/v1/access/certificates",
        "/api/v1/organisation",
        "/api/v1/organisation/packages",
        "/api/v1/organisation/apt-repositories",
        "/api/v1/integrations",
        "/api/v1/vulnerability-scan",
        "/api/v1/compliance/control-map",
      ]) {
        await api.ok("GET", path);
      }
    }
  });

  test("compliance checks run; old devices without posture fail as not_reported", async () => {
    const orgA = String(seed.orgIds[0]);
    const findings = await ownerApi(orgA).ok("GET", "/api/v1/compliance/findings");
    const byId = new Map(
      (
        findings.checks as {
          checkId: string;
          status: string;
          findings: { deviceId: string; detail: { reasons?: string[] } }[];
        }[]
      ).map((c) => [c.checkId, c]),
    );
    const running = [...rows(before, "machines").values()]
      .filter((m) => m.org_id === orgA && m.state === "running")
      .map((m) => String(m.id))
      .sort();
    expect(running.length).toBeGreaterThan(0);
    for (const checkId of ["os-patched", "auto-updates-enabled"]) {
      const check = byId.get(checkId);
      expect(check?.status).toBe("fail");
      const notReported = (check?.findings ?? [])
        .filter((f) => f.detail.reasons?.includes("not_reported"))
        .map((f) => f.deviceId)
        .sort();
      expect(notReported).toEqual(running);
    }
    // Org B's only device was created minutes ago, inside the posture grace: no finding yet.
    const orgB = String(seed.orgIds[1]);
    const findingsB = await ownerApi(orgB).ok("GET", "/api/v1/compliance/findings");
    const osB = (findingsB.checks as { checkId: string; findings: unknown[] }[]).find(
      (c) => c.checkId === "os-patched",
    );
    expect(osB?.findings).toEqual([]);
    // The devices-reporting state carried over under its new check id.
    expect(byId.get("devices-reporting")).toBeDefined();
    report.push(
      `compliance org A: ${[...byId.values()].map((c) => `${c.checkId}=${c.status}`).join(", ")}`,
    );
  });

  test("evidence: every stored event lists, and the CSV exports render every row", async () => {
    for (const orgId of seed.orgIds) {
      const api = ownerApi(orgId);
      const ids: string[] = [];
      let cursor: string | null = null;
      do {
        const page = await api.ok(
          "GET",
          `/api/v1/evidence?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
        );
        for (const record of page.data as { id: string; summary: string }[]) {
          ids.push(record.id);
          expect(record.summary.length).toBeGreaterThan(0);
        }
        cursor = page.pageInfo.hasMore ? page.pageInfo.nextCursor : null;
      } while (cursor);
      const [count] = await sql<{ n: number }[]>`
        select count(*)::int as n from events where org_id = ${orgId}`;
      expect(ids.length).toBe(count?.n ?? -1);

      const inventory = await api.call("GET", "/api/v1/compliance/exports/asset-inventory.csv");
      expect(inventory.status).toBe(200);
      const lines = inventory.text.trim().split("\n");
      const devices = [...rows(before, "machines").values()].filter((m) => m.org_id === orgId);
      expect(lines.length).toBe(devices.length + 1);
      for (const device of devices) expect(inventory.text).toContain(String(device.id));
      for (const path of [
        "/api/v1/compliance/exports/findings.csv",
        "/api/v1/compliance/exports/vulnerabilities.csv",
        "/api/v1/compliance/findings/export",
      ]) {
        const res = await api.call("GET", path);
        expect({ path, status: res.status }).toEqual({ path, status: 200 });
      }
    }
  });

  test("the old devices' legacy jt. join tokens still attest, poll and report", async () => {
    if (!server) throw new Error("no server");
    const live = seed.devices.filter((d) => {
      const state = rows(before, "machines").get(d.id)?.state;
      return state === "running" || state === "stopped";
    });
    expect(live.length).toBeGreaterThan(3);
    for (const device of live) {
      const agent = new AgentClient(server.baseUrl, device.joinToken);
      const attested = await agent.attest();
      expect({ device: device.name, status: attested.status }).toEqual({
        device: device.name,
        status: 200,
      });
      // Wire name, kept: deployed agents read `machineId`.
      expect(attested.body.machineId).toBe(device.id);
      await agent.poll();
      // The old report shape: no posture.
      await agent.report({
        agentVersion: "7a44aa5",
        observedAt: new Date().toISOString(),
        installedPackages: ["bash", "curl", "git"],
        openPorts: [22],
        configState: { runningAccessMethods: ["webTerminal"] },
        volumeUsage: { persistent: { usedBytes: 1, totalBytes: 2 } },
      });
    }
    const attested = await sql<{ payload: unknown }[]>`
      select payload from events where type = 'agent.attested' and occurred_at > now() - interval '5 minutes'
        and id > ${[...rows(before, "events").keys()].sort().at(-1) ?? ""}`;
    expect(attested.length).toBeGreaterThanOrEqual(live.length);
    for (const row of attested) expect(row.payload).toEqual({ method: "join_token" });
  });

  test("a second boot runs no migration and changes no schema", async () => {
    await server?.stop();
    server = undefined;
    const schemaBefore = await dumpSchema(sql);
    const eventsBefore = await sql<{ id: string; type: string; payload: unknown }[]>`
      select id, type, payload from events order by id`;
    server = await startNewServer();
    report.push(`second boot: ${server.bootMs} ms`);
    await server.stop();
    server = undefined;
    expect(await dumpSchema(sql)).toEqual(schemaBefore);
    // Events are append-only: every one is still there, unchanged, and none says rewritten again.
    const eventsAfter = await sql<{ id: string; type: string; payload: unknown }[]>`
      select id, type, payload from events order by id`;
    const afterById = new Map(eventsAfter.map((e) => [e.id, e]));
    for (const event of eventsBefore) expect(afterById.get(event.id)).toEqual(event);
    const rewritten = eventsAfter.filter((e) => e.type === "org.events_rewritten");
    expect(rewritten.length).toBe(
      eventsBefore.filter((e) => e.type === "org.events_rewritten").length,
    );
  }, 180_000);

  test(`0038 on ${BIG_EVENTS.toLocaleString("en")} old events: timed, and how long a reader waits`, async () => {
    const bigName = `cloudable_mu_${suffix}_big`;
    const bigUrl = dbUrl(bigName);
    await createDatabase(bigName);
    try {
      const generated = await generateBigDataset({
        databaseUrl: bigUrl,
        oldMigrations: join(OLD_TREE, "packages/schema/migrations"),
        events: BIG_EVENTS,
      });
      report.push(`big dataset: ${generated.summary}`);

      // Each migration on its own, on a copy.
      await cloneDatabase(adminUrl, bigName, `${bigName}_copy`);
      const timings = await timeMigrations(dbUrl(`${bigName}_copy`), NEW_MIGRATIONS, FIRST_NEW);
      await dropDatabase(`${bigName}_copy`);
      report.push(
        `per-migration timings (big): ${timings.map((t) => `${t.tag} ${t.ms} ms`).join(", ")}`,
      );
      const t0038 = timings.find((t) => t.tag.startsWith("0038"))?.ms ?? Number.POSITIVE_INFINITY;
      expect(t0038).toBeLessThan(BIG_0038_BUDGET_MS);

      // The real thing: the new control plane boots on it. Meanwhile an old replica's reader
      // asks for events and waits on the migration's lock; how long is what users see.
      const reader = postgres(bigUrl, { max: 1, onnotice: () => {} });
      let readerWaitMs = -1;
      let sawLock = false;
      const bootPromise = startNewServer(BIG_BOOT_BUDGET_MS, bigUrl);
      const readerPromise = (async () => {
        // Until the migration holds its lock on events (the rename takes it first).
        for (let i = 0; i < 600; i++) {
          const [locked] = await reader<{ n: number }[]>`
            select count(*)::int as n from pg_locks l join pg_class c on c.oid = l.relation
            where c.relname = 'events' and l.mode = 'AccessExclusiveLock' and l.granted`;
          if ((locked?.n ?? 0) > 0) {
            sawLock = true;
            break;
          }
          await Bun.sleep(50);
        }
        const started = performance.now();
        await reader`select count(*) from events where org_id = ${generated.orgIds[0] ?? null}`;
        readerWaitMs = Math.round(performance.now() - started);
      })();
      const big = await bootPromise;
      await readerPromise;
      await reader.end();
      report.push(
        `big dataset boot incl. migrations: ${big.bootMs} ms; ${
          sawLock
            ? `a reader of events, started once the migration held its lock, waited ${readerWaitMs} ms`
            : "the migration's lock on events was never seen held (too quick to catch)"
        }`,
      );
      const check = postgres(bigUrl, { max: 1, onnotice: () => {} });
      try {
        const [counts] = await check<{ total: number; machine: number; rewritten: number }[]>`
          select count(*)::int as total,
            count(*) filter (where type like 'machine.%')::int as machine,
            count(*) filter (where type = 'org.events_rewritten')::int as rewritten
          from events`;
        expect(counts?.machine).toBe(0);
        expect(counts?.rewritten).toBe(generated.orgIds.length);
        expect(counts?.total).toBe(generated.events + generated.orgIds.length);
        const [cloud] = await check<{ n: number }[]>`select count(*)::int as n from cloud_devices`;
        expect(cloud?.n).toBe(generated.devices);
      } finally {
        await check.end();
        await big.stop();
      }
    } finally {
      await dropDatabase(bigName);
    }
  }, 900_000);
});
