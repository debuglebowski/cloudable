import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as schema from "@cloudable/schema";
import { and, eq } from "drizzle-orm";
import { config } from "../src/config";
import { issueCliToken } from "../src/services/CliToken";
import { type IsolatedDb, createIsolatedDb } from "../src/test-support/isolated-db";
import { isDbReachable } from "../src/testing/db-reachable";
import { isDockerReachable } from "../src/testing/docker-reachable";

/**
 * Linux posture on a real device, end to end (decision D9).
 *
 * The real control plane (`src/server.ts`, as a process, on its own migrated database)
 * creates a Local Docker device through `POST /api/v1/devices`. The docker backend starts the
 * `cloudable-local-machine-v2` image, whose agent attests and reports. Then, through the real
 * API only:
 * - `GET /api/v1/devices/:id` serves the posture the agent read, and each fact matches what
 *   the same commands print inside the container;
 * - the effective view adds nothing for a Docker device (`docs/agents.md`, "Posture");
 * - `device.posture_changed` was recorded once, marked `initial`;
 * - `GET /api/v1/compliance/findings` judges the four Linux posture checks the way
 *   `docs/compliance.md`, "Checks #9-14", says it will.
 *
 * The image must carry this commit's agent. `ensureImageBuilt` reuses any image with the
 * tag, so the check compares the agent binary inside the container with
 * `apps/agent/dist`. CI builds both fresh (`docker-provisioning-check.yml`). Locally, rebuild
 * the agent and the image first (see the failure message).
 *
 * Takes one to two minutes. `bun run test:linux-posture`. Needs Docker and a Postgres at
 * DATABASE_URL to create its own database on. Skips without either, unless
 * LINUX_POSTURE_CHECK_REQUIRED=1, which CI sets.
 */

const dockerReachable = await isDockerReachable();
const dbReachable = await isDbReachable(config.databaseUrl);
if ((!dockerReachable || !dbReachable) && process.env.LINUX_POSTURE_CHECK_REQUIRED === "1") {
  throw new Error(
    `LINUX_POSTURE_CHECK_REQUIRED is set but ${dockerReachable ? "Postgres" : "Docker"} does not answer`,
  );
}

const CLI_TOKEN_SECRET = "linux-posture-check";
const JOIN_TOKEN_SECRET = "linux-posture-check";
const AGENT_DIR = join(import.meta.dir, "../../agent");
// The binary `ensureImageBuilt` copies into the image, for the control plane's own arch.
const AGENT_BINARY = join(
  AGENT_DIR,
  `dist/cloudable-agent-linux-${process.arch === "arm64" ? "arm64" : "x64"}`,
);
const POSTURE_CHECKS = [
  "disk-encrypted",
  "firewall-enabled",
  "os-patched",
  "auto-updates-enabled",
] as const;

interface Exec {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

async function exec(argv: readonly string[]): Promise<Exec> {
  const proc = Bun.spawn([...argv], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

async function waitFor<T>(
  what: string,
  timeoutMs: number,
  check: () => Promise<T | undefined>,
  onTimeout: () => Promise<string>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${what}\n${await onTimeout()}`);
    await Bun.sleep(2000);
  }
}

/** `KEY=value` from os-release, quotes removed. */
const osRelease = (text: string, key: string): string | null => {
  const match = new RegExp(`^${key}=(.*)$`, "m").exec(text);
  return match?.[1] ? match[1].replace(/^["']|["']$/g, "") : null;
};

/**
 * The firewall as the container's own tools show it. Written out again here, not imported
 * from the agent: true when ufw is active or an input chain drops by default, false when a
 * tool answered and none does, null when none answered.
 */
const firewallFromTools = (ufw: Exec, nft: Exec, iptables: Exec): boolean | null => {
  if (ufw.exitCode === 0 && /^Status: active/m.test(ufw.stdout)) return true;
  if (nft.exitCode === 0 && /hook input.*policy drop/.test(nft.stdout)) return true;
  if (
    iptables.exitCode === 0 &&
    /^(-P INPUT DROP|-A INPUT -j (DROP|REJECT))/m.test(iptables.stdout)
  ) {
    return true;
  }
  return [ufw, nft, iptables].some((r) => r.exitCode === 0) ? false : null;
};

describe.skipIf(!dockerReachable || !dbReachable)(
  "Linux posture on a Local Docker device (control plane + agent + Docker)",
  () => {
    const workDir = mkdtempSync(join(tmpdir(), "linux-posture-"));
    const serverLogPath = join(workDir, "control-plane.log");
    let isolated: IsolatedDb;
    let server: ReturnType<typeof Bun.spawn> | undefined;
    let base: string;
    let token: string;
    let deviceId: string | undefined;
    const container = () => `cloudable-machine-${deviceId}`;

    const api = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text}`);
      return JSON.parse(text) as Record<string, unknown>;
    };

    const inContainer = (...argv: string[]) =>
      exec(["docker", "exec", "-e", "LC_ALL=C", container(), ...argv]);

    const serverLog = async () =>
      (
        await Bun.file(serverLogPath)
          .text()
          .catch(() => "")
      ).slice(-4000);
    const agentLog = async () => {
      const r = await exec(["docker", "logs", "--tail", "60", container()]);
      return `${r.stdout}${r.stderr}`;
    };
    const diagnostics = async (extra = "") =>
      [
        extra,
        "--- agent ---",
        deviceId ? await agentLog() : "(no device)",
        "--- control plane ---",
        await serverLog(),
      ].join("\n");

    beforeAll(async () => {
      isolated = await createIsolatedDb(config.databaseUrl);
      const [org] = await isolated.db
        .insert(schema.orgs)
        .values({ name: "linux-posture" })
        .returning();
      if (!org) throw new Error("no org");
      const [admin] = await isolated.db
        .insert(schema.people)
        .values({ orgId: org.id, email: "admin@linux-posture.local", role: "admin" })
        .returning();
      if (!admin) throw new Error("no person");

      process.env.CLI_TOKEN_SECRET = CLI_TOKEN_SECRET;
      token = issueCliToken({ personId: admin.id });

      const probe = Bun.serve({ port: 0, fetch: () => new Response() });
      const port = probe.port;
      probe.stop(true);
      base = `http://localhost:${port}`;
      server = Bun.spawn(["bun", "run", "src/server.ts"], {
        cwd: join(import.meta.dir, ".."),
        env: {
          ...process.env,
          DATABASE_URL: isolated.url,
          PORT: String(port),
          CLI_TOKEN_SECRET,
          JOIN_TOKEN_SECRET,
          DEFAULT_ADMIN_EMAIL: "",
          DEFAULT_ADMIN_PASSWORD: "",
        },
        stdout: Bun.file(serverLogPath),
        stderr: "inherit",
      });
      await waitFor(
        "the control plane to listen",
        60_000,
        () =>
          fetch(`${base}/api/v1/health`)
            .then((res) => res.ok || undefined)
            .catch(() => undefined),
        serverLog,
      );

      await api("POST", "/api/v1/integrations", {
        kind: "cloud",
        provider: "docker",
        identifier: "Docker",
        config: { provider: "docker" },
      });
      const created = await api("POST", "/api/v1/devices", {
        name: "linux-posture",
        provider: "docker",
        sizeSku: "dev",
        image: "ubuntu-22.04",
        ownerPersonId: admin.id,
      });
      deviceId = created.id as string;
      if (created.state !== "running") {
        throw new Error(`device is ${created.state}\n${await diagnostics()}`);
      }
    }, 600_000);

    afterAll(async () => {
      if (deviceId) await exec(["docker", "rm", "-f", container()]);
      server?.kill();
      await server?.exited;
      await isolated?.drop();
      rmSync(workDir, { recursive: true, force: true });
    });

    test("runs this commit's agent", async () => {
      const inside = await inContainer("sha256sum", "/usr/local/bin/cloudable-agent");
      const expected = createHash("sha256").update(readFileSync(AGENT_BINARY)).digest("hex");
      if (inside.stdout.split(" ")[0] !== expected) {
        throw new Error(
          [
            `the container runs an older agent than ${AGENT_BINARY}. Rebuild both:`,
            "  bun run --cwd apps/agent build[:arm64]",
            "  docker rmi -f cloudable-local-machine-v2:22.04",
            `inside: ${inside.stdout}${inside.stderr}`,
          ].join("\n"),
        );
      }
    });

    test("posture arrives through GET /api/v1/devices/:id and matches the device", async () => {
      // Facts come with the first report. Pending updates run in the background and come
      // with the first report that finds them done: the agent reports every 30 seconds.
      const device = await waitFor(
        "a posture with pending update counts",
        240_000,
        async () => {
          const body = await api("GET", `/api/v1/devices/${deviceId}`);
          const reported = (body.posture as { reported?: Record<string, unknown> | null })
            ?.reported;
          return reported && reported.pendingUpdates !== null ? body : undefined;
        },
        async () =>
          diagnostics(
            `--- posture ---\n${JSON.stringify(
              (await api("GET", `/api/v1/devices/${deviceId}`).catch(String)) as unknown,
              null,
              2,
            )}`,
          ),
      );
      const view = device.posture as {
        reported: Record<string, unknown>;
        diskEncrypted: { value: unknown; source: unknown };
        firewallEnabled: { value: unknown; source: unknown };
        securityUpdatesPendingSince: string | null;
      };
      const reported = view.reported;
      console.log(`posture: ${JSON.stringify(view)}`);

      const tools = {
        whichTools: await inContainer("sh", "-c", "command -v apt-get apt-config ufw iptables"),
        osRelease: await inContainer("cat", "/etc/os-release"),
        uname: await inContainer("uname", "-r"),
        ufw: await inContainer("ufw", "status"),
        nft: await inContainer("nft", "list", "ruleset"),
        iptables: await inContainer("iptables", "-S", "INPUT"),
        aptSimulation: await inContainer(
          "apt-get",
          "-s",
          "-o",
          "Debug::NoLocking=true",
          "dist-upgrade",
        ),
        aptConfig: await inContainer("apt-config", "dump"),
        unattended: await inContainer("test", "-x", "/usr/bin/unattended-upgrade"),
      };
      const inst = tools.aptSimulation.stdout.split("\n").filter((l) => l.startsWith("Inst "));
      const periodic = (key: string) =>
        new RegExp(`^APT::Periodic::${key} "([^"]*)";$`, "m").exec(tools.aptConfig.stdout)?.[1];
      const on = (v: string | undefined) =>
        v !== undefined && !["", "0", "false", "no", "off", "never"].includes(v.toLowerCase());
      const expected = {
        osName: osRelease(tools.osRelease.stdout, "NAME"),
        osVersion: osRelease(tools.osRelease.stdout, "VERSION_ID"),
        firewallEnabled: firewallFromTools(tools.ufw, tools.nft, tools.iptables),
        pendingUpdates: inst.length,
        pendingSecurityUpdates: inst.filter((l) => /\(.*security/i.test(l)).length,
        autoUpdatesEnabled:
          tools.unattended.exitCode === 0 &&
          on(periodic("Update-Package-Lists")) &&
          on(periodic("Unattended-Upgrade")),
      };

      const evidence = () =>
        [
          "--- posture ---",
          JSON.stringify(view, null, 2),
          "--- expected from the container ---",
          JSON.stringify(expected, null, 2),
          ...Object.entries(tools).map(
            ([name, r]) =>
              `--- ${name} (exit ${r.exitCode}) ---\n${r.stdout.slice(0, 2000)}${r.stderr.slice(0, 1000)}`,
          ),
        ].join("\n");

      try {
        // The image has what the Linux collector reads.
        expect(tools.whichTools.exitCode).toBe(0);
        expect(expected.osName).not.toBeNull();
        expect(expected.osVersion).not.toBeNull();
        // ufw is installed and readable: the container really has no firewall, so false.
        expect(expected.firewallEnabled).toBe(false);

        expect(reported.platform).toBe("linux");
        expect(reported.osName).toBe(expected.osName);
        expect(reported.osVersion).toBe(expected.osVersion);
        // The running kernel, as `uname -r` prints it. The vulnerability check reads it.
        expect(reported.kernelRelease).toBe(tools.uname.stdout.trim());
        expect(typeof reported.firewallEnabled).toBe("boolean");
        expect(reported.firewallEnabled).toBe(expected.firewallEnabled);
        expect(Number.isInteger(reported.pendingUpdates)).toBe(true);
        expect(Number.isInteger(reported.pendingSecurityUpdates)).toBe(true);
        expect(reported.pendingUpdates).toBe(expected.pendingUpdates);
        expect(reported.pendingSecurityUpdates).toBe(expected.pendingSecurityUpdates);
        expect(typeof reported.autoUpdatesEnabled).toBe("boolean");
        expect(reported.autoUpdatesEnabled).toBe(expected.autoUpdatesEnabled);
        // Linux never reads disk encryption, and nothing vouches for a Docker device's disk.
        expect(reported.diskEncrypted).toBeNull();
        expect(view.diskEncrypted).toEqual({ value: null, source: null });
        expect(view.firewallEnabled).toEqual({ value: reported.firewallEnabled, source: "agent" });
        for (const macOnly of ["sipEnabled", "gatekeeperEnabled", "screenLockEnabled"]) {
          expect(reported[macOnly]).toBeNull();
        }
      } catch (error) {
        console.error(await diagnostics(evidence()));
        throw error;
      }

      // The agent reports; the control plane records the first posture as `initial`.
      const changed = await isolated.db
        .select({ payload: schema.events.payload })
        .from(schema.events)
        .where(
          and(
            eq(schema.events.deviceId, deviceId as string),
            eq(schema.events.type, "device.posture_changed"),
          ),
        );
      const initial = changed.filter((e) => (e.payload as { initial?: boolean }).initial === true);
      expect(initial).toHaveLength(1);

      // `docs/compliance.md`, "When the fact is missing": a running device that sent a posture
      // fails a fact it could not read with `unknown`, and a false fact with its reason.
      // Pending security updates only fail after 14 days, so `os-patched` passes here.
      const reasonsFor = (value: unknown, failReason: string) =>
        value === true ? null : value === false ? [failReason] : ["unknown"];
      const expectedFindings: Record<(typeof POSTURE_CHECKS)[number], string[] | null> = {
        "disk-encrypted": ["unknown"],
        "firewall-enabled": reasonsFor(reported.firewallEnabled, "firewall_off"),
        "os-patched": null,
        "auto-updates-enabled": reasonsFor(reported.autoUpdatesEnabled, "auto_updates_off"),
      };
      const findings = await api("GET", "/api/v1/compliance/findings");
      const checks = findings.checks as Array<{
        checkId: string;
        status: string;
        findings: Array<{ deviceId: string | null; detail: { reasons?: string[] } }>;
      }>;
      const actual = Object.fromEntries(
        POSTURE_CHECKS.map((id) => {
          const check = checks.find((c) => c.checkId === id);
          const mine = check?.findings.find((f) => f.deviceId === deviceId);
          return [id, check ? (mine?.detail.reasons ?? null) : "missing"];
        }),
      );
      try {
        expect(actual).toEqual(expectedFindings);
        for (const id of POSTURE_CHECKS) {
          const check = checks.find((c) => c.checkId === id);
          expect(check?.status).toBe(expectedFindings[id] ? "fail" : "pass");
        }
      } catch (error) {
        console.error(
          `--- posture ---\n${JSON.stringify(view, null, 2)}\n--- posture checks ---\n${JSON.stringify(
            checks.filter((c) => (POSTURE_CHECKS as readonly string[]).includes(c.checkId)),
            null,
            2,
          )}`,
        );
        throw error;
      }
    }, 300_000);
  },
);
