import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as schema from "@cloudable/schema";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { config } from "../src/config";
import { issueCliToken } from "../src/services/CliToken";
import { joinTokenAttestation } from "../src/services/attestation/JoinTokenAttestation";
import { insertCloudDevices } from "../src/test-support/cloud-device";
import { type IsolatedDb, createIsolatedDb } from "../src/test-support/isolated-db";
import { isDbReachable } from "../src/testing/db-reachable";
import { isDockerReachable } from "../src/testing/docker-reachable";

/**
 * Agents and tunnel daemons already on devices keep working against this control plane.
 *
 * On deploy day every device still runs the binaries it was given, built before the
 * machine -> device rename, holding a legacy `jt.` join token in `MACHINE_TOKEN`. This runs
 * exactly that: OLD compiled binaries (`OLD_AGENT_BINARY`, `OLD_TUNNEL_DAEMON_BINARY`, built
 * by `.github/workflows/agent-compat-check.yml` from a fixed old commit) in a fresh Ubuntu
 * 24.04 container, against the real control plane from this commit (`src/server.ts` as a
 * process, on its own migrated database).
 *
 * In order:
 * 1. The old agent attests with its join token, polls, reports in the old shape (no
 *    posture), and the device goes running. `agent.attested` says `join_token`.
 * 2. The old agent collects a package action, runs it, and its result is recorded.
 * 3. The old tunnel daemon attests, connects its tunnel, and carries a real terminal
 *    session: the session token's `targetMachineId` claim is checked by old code.
 * 4. The old agent updates itself to this commit's agent through the poll's `agentRelease`,
 *    the way it will on deploy day, and the new agent goes on with the same join token.
 * 5. The new agent then installs this commit's tunnel daemon from the same release,
 *    restarts it, and confirms it connected. The new daemon carries a terminal session.
 *    There is no systemd in the container: a `systemctl` stand-in restarts the daemon the
 *    way systemd would (`SYSTEMCTL_SHIM` below).
 * 6. The join token works because the device never enrolled. Once it enrolls (this commit's
 *    agent spends an enroll token once), the old binaries' join token is refused with
 *    `join_token_superseded`.
 *
 * Not covered: Azure managed identity. Devices on Azure attest that way, and nothing outside
 * Azure can mint the token.
 *
 * About four minutes. `bun run test:agent-compat`; CI runs it in agent-compat-check.yml.
 * Needs Docker, a migrated Postgres at DATABASE_URL to create its own database on, the npm
 * registry, and the two old binaries for Docker's architecture. Skips without them, unless
 * `AGENT_COMPAT_CHECK_REQUIRED=1`.
 */

const OLD_AGENT_BINARY = process.env.OLD_AGENT_BINARY ?? "";
const OLD_TUNNEL_DAEMON_BINARY = process.env.OLD_TUNNEL_DAEMON_BINARY ?? "";
/** What the old agent reports as its version. Checked when given. */
const OLD_AGENT_VERSION = process.env.OLD_AGENT_VERSION;

const dockerReachable = await isDockerReachable();
const dbReachable = await isDbReachable(config.databaseUrl);
const binariesGiven = OLD_AGENT_BINARY !== "" && OLD_TUNNEL_DAEMON_BINARY !== "";
const ready = dockerReachable && dbReachable && binariesGiven;
// CI sets this, so a runner missing any of them fails instead of passing by skipping.
if (!ready && process.env.AGENT_COMPAT_CHECK_REQUIRED === "1") {
  throw new Error(
    `AGENT_COMPAT_CHECK_REQUIRED is set but ${
      !dockerReachable
        ? "Docker does not answer"
        : !dbReachable
          ? "Postgres does not answer"
          : "OLD_AGENT_BINARY or OLD_TUNNEL_DAEMON_BINARY is unset"
    }`,
  );
}

const PACKAGE = "npm:is-number";
const VERSION = "7.0.0";
const JOIN_TOKEN_SECRET = "agent-compat-check";
const CLI_TOKEN_SECRET = "agent-compat-check";
/** What this commit's agent reports, so the update can be told apart from the old one. */
const NEW_AGENT_VERSION = "compat-new";

const AGENT_DIR = join(import.meta.dir, "../../agent");
const DAEMON_DIR = join(import.meta.dir, "../../tunnel-daemon");
const FIXTURE_DIR = join(AGENT_DIR, "docker/fresh-user-device");
// Same tag as ensure-settles.integration-check.ts and apps/agent's fresh-user-device.ts.
const IMAGE = `cloudable-fresh-user-device:${createHash("sha256")
  .update(readFileSync(join(FIXTURE_DIR, "Dockerfile")))
  .digest("hex")
  .slice(0, 12)}`;

// Paths inside the container. The agent's own path is the one it updates in place.
const AGENT_PATH = "/usr/local/bin/cloudable-agent";
const DAEMON_PATH = "/usr/local/bin/cloudable-tunnel-daemon";
const OLD_AGENT_COPY = "/root/old-agent";
const OLD_DAEMON_COPY = "/root/old-tunnel-daemon";
const NEW_AGENT_COPY = "/root/new-agent";

/**
 * systemd, as far as the agent's daemon update uses it: the unit exists, and a restart
 * stops the running daemon and starts the binary at its path again. Same pid and log files
 * as `startInContainer`.
 */
const SYSTEMCTL_SHIM = `#!/bin/sh
case "$1" in
  show) echo loaded ;;
  restart)
    [ -f /run/tunnel-daemon.pid ] && kill "$(cat /run/tunnel-daemon.pid)" 2>/dev/null
    sleep 1
    sh -c 'echo $$ > /run/tunnel-daemon.pid; exec ${DAEMON_PATH} >> /var/log/tunnel-daemon.log 2>&1' </dev/null >/dev/null 2>&1 &
    ;;
  *) exit 1 ;;
esac
`;
const LOGS = [
  "agent",
  "tunnel-daemon",
  "new-agent-enroll",
  "old-agent-after-enroll",
  "old-daemon-after-enroll",
];

async function run(
  argv: readonly string[],
  cwd = process.cwd(),
  env: Record<string, string | undefined> = process.env,
) {
  const proc = Bun.spawn([...argv], { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) throw new Error(`${argv.join(" ")} exited ${exitCode}:\n${stderr}`);
  return stdout;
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
    await Bun.sleep(1000);
  }
}

/**
 * The old agent schedules an update at a delay of up to 15 minutes, spread by
 * `sha256("<deviceId>:<releaseId>")`. A release id with a delay under three seconds keeps
 * this check short without touching the agent.
 */
function quickReleaseId(deviceId: string): string {
  for (let n = 0; ; n++) {
    const releaseId = `compat-${n}`;
    const delay =
      createHash("sha256").update(`${deviceId}:${releaseId}`).digest().readUInt32BE(0) % 900_000;
    if (delay < 3_000) return releaseId;
  }
}

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

describe.skipIf(!ready)("agents built before the rename, against this control plane", () => {
  const container = `cloudable-agent-compat-${crypto.randomUUID().slice(0, 8)}`;
  const workDir = mkdtempSync(join(tmpdir(), "agent-compat-"));
  // Kept after the run when set, so CI can print them on failure.
  const logDir = process.env.AGENT_COMPAT_LOG_DIR ?? join(workDir, "logs");
  let isolated: IsolatedDb;
  let server: ReturnType<typeof Bun.spawn> | undefined;
  let serverRuns = 0;
  let port = 0;
  let arch: "x64" | "arm64" = "x64";
  let newAgentBinary = "";
  let newDaemonBinary = "";
  let orgId: string;
  let deviceId: string;
  let ownerToken: string;

  const serverLogPath = (n: number) => join(logDir, `control-plane-${n}.log`);
  const serverLog = async () => {
    let all = "";
    for (let n = 1; n <= serverRuns; n++) {
      all += await Bun.file(serverLogPath(n))
        .text()
        .catch(() => "");
    }
    return all;
  };
  const containerLog = (name: string) =>
    run([
      "docker",
      "exec",
      container,
      "sh",
      "-c",
      `cat /var/log/${name}.log 2>/dev/null || true`,
    ]).catch((error) => String(error));
  const diagnostics = async () => {
    let out = "";
    for (const name of LOGS) out += `--- ${name} ---\n${(await containerLog(name)).slice(-3000)}\n`;
    return `${out}--- control plane ---\n${(await serverLog()).slice(-4000)}`;
  };

  /** Starts a binary in the container as root, its pid in /run/<name>.pid, output in /var/log/<name>.log. */
  const startInContainer = (name: string, argv: string, env: Record<string, string> = {}) =>
    run([
      "docker",
      "exec",
      "-d",
      ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
      container,
      "sh",
      "-c",
      `echo $$ > /run/${name}.pid; exec ${argv} >> /var/log/${name}.log 2>&1`,
    ]);
  const stopInContainer = (name: string) =>
    run([
      "docker",
      "exec",
      container,
      "sh",
      "-c",
      `[ -f /run/${name}.pid ] && kill $(cat /run/${name}.pid) 2>/dev/null; rm -f /run/${name}.pid; sleep 1`,
    ]).catch(() => "");

  const eventsOfType = (type: string) =>
    isolated.db
      .select()
      .from(schema.events)
      .where(and(eq(schema.events.deviceId, deviceId), eq(schema.events.type, type)));
  const readDevice = async () => {
    const [row] = await isolated.db
      .select()
      .from(schema.devices)
      .where(eq(schema.devices.id, deviceId));
    if (!row) throw new Error("device row is gone");
    return row;
  };

  const startServer = async (extraEnv: Record<string, string> = {}) => {
    serverRuns += 1;
    server = Bun.spawn(["bun", "run", "src/server.ts"], {
      cwd: join(import.meta.dir, ".."),
      env: {
        ...process.env,
        DATABASE_URL: isolated.url,
        PORT: String(port),
        JOIN_TOKEN_SECRET,
        CLI_TOKEN_SECRET,
        DEFAULT_ADMIN_EMAIL: "",
        DEFAULT_ADMIN_PASSWORD: "",
        // No agent release unless a test asks for one: an old agent offered one updates.
        AGENT_BINARIES_DIR: join(workDir, "no-binaries"),
        ...extraEnv,
      },
      stdout: Bun.file(serverLogPath(serverRuns)),
      stderr: "inherit",
    });
    await waitFor(
      "the control plane to listen",
      60_000,
      () =>
        fetch(`http://localhost:${port}/api/v1/health`)
          .then((res) => res.ok || undefined)
          .catch(() => undefined),
      serverLog,
    );
  };
  const stopServer = async () => {
    server?.kill();
    await server?.exited;
    server = undefined;
  };

  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://localhost:${port}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${ownerToken}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : {}) as Record<string, unknown> };
  };

  /** Opens a terminal session to the device, as `cloudable connect` does, and runs a command. */
  const terminalRoundTrip = async () => {
    const minted = await api("POST", "/api/v1/access/sessions", {
      targetDeviceId: deviceId,
      method: "terminal",
    });
    expect(minted.status).toBeLessThan(300);
    const sessionId = minted.body.sessionId as string;

    // The browser's leg, as `cloudable connect` opens it. The old daemon checks the session
    // token's `targetMachineId` claim before it says `attached`, then runs a real shell.
    const output = await new Promise<string>((resolve, reject) => {
      const WebSocketWithHeaders = WebSocket as unknown as new (
        url: string,
        options: { headers: Record<string, string> },
      ) => WebSocket;
      const socket = new WebSocketWithHeaders(
        `ws://localhost:${port}/api/v1/access/sessions/${sessionId}/attach?cols=80&rows=24`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      );
      let seen = "";
      const timer = setTimeout(() => {
        socket.close();
        reject(new Error(`no shell output within 30s; saw: ${JSON.stringify(seen)}`));
      }, 30_000);
      socket.onmessage = (event) => {
        const frame = JSON.parse(String(event.data)) as {
          kind: string;
          reason?: string;
          dataBase64?: string;
        };
        if (frame.kind === "attach_rejected") {
          clearTimeout(timer);
          socket.close();
          reject(new Error(`the daemon refused the session: ${frame.reason}`));
        } else if (frame.kind === "attached") {
          socket.send(
            JSON.stringify({
              kind: "data",
              sessionId,
              dataBase64: Buffer.from("echo compat-$((6*7))\n").toString("base64"),
            }),
          );
        } else if (frame.kind === "data" && frame.dataBase64) {
          seen += Buffer.from(frame.dataBase64, "base64").toString("utf8");
          if (seen.includes("compat-42")) {
            clearTimeout(timer);
            socket.close();
            resolve(seen);
          }
        }
      };
      socket.onerror = () => {
        clearTimeout(timer);
        reject(new Error("attach websocket failed"));
      };
    }).catch(async (error) => {
      throw new Error(`${String(error)}\n${await diagnostics()}`);
    });
    expect(output).toContain("compat-42");
    await api("POST", "/api/v1/access/sessions/end", { sessionId });
  };

  beforeAll(async () => {
    mkdirSync(logDir, { recursive: true });
    const dockerArch = (await run(["docker", "info", "--format", "{{.Architecture}}"])).trim();
    arch = dockerArch === "aarch64" || dockerArch === "arm64" ? "arm64" : "x64";

    // This commit's agent: what the old one updates to, and what enrolls.
    newAgentBinary = join(workDir, `cloudable-agent-linux-${arch}`);
    newDaemonBinary = join(workDir, `cloudable-tunnel-daemon-linux-${arch}`);
    await Promise.all([
      run(
        [
          "bun",
          "build",
          "./src/index.ts",
          "--compile",
          `--target=bun-linux-${arch}`,
          "--outfile",
          newDaemonBinary,
        ],
        DAEMON_DIR,
      ).then(() => undefined),
      run(
        [
          "bun",
          "build",
          "./src/index.ts",
          "--compile",
          `--target=bun-linux-${arch}`,
          "--env",
          "AGENT_VERSION*",
          "--outfile",
          newAgentBinary,
        ],
        AGENT_DIR,
        { ...process.env, AGENT_VERSION: NEW_AGENT_VERSION },
      ).then(() => undefined),
      run(["docker", "image", "inspect", IMAGE]).catch(() =>
        run(["docker", "build", "-q", "-t", IMAGE, FIXTURE_DIR]),
      ),
    ]);

    isolated = await createIsolatedDb(config.databaseUrl);
    const [org] = await isolated.db
      .insert(schema.orgs)
      .values({ name: "agent-compat" })
      .returning();
    if (!org) throw new Error("no org");
    orgId = org.id;
    const [owner] = await isolated.db
      .insert(schema.people)
      .values({ orgId, email: "owner@example.com", role: "member" })
      .returning();
    if (!owner) throw new Error("no person");
    process.env.CLI_TOKEN_SECRET = CLI_TOKEN_SECRET;
    ownerToken = issueCliToken({ personId: owner.id });
    const [device] = await insertCloudDevices(isolated.db, {
      orgId,
      ownerPersonId: owner.id,
      name: "old-binaries",
      provider: "fake",
      sizeSku: "dev",
      image: "ubuntu-24.04",
      state: "provisioning",
    });
    if (!device) throw new Error("no device");
    deviceId = device.id;
    // An Ensure installed package: the control plane queues its install from the first
    // report, which gives the old agent a package action to run.
    await isolated.db.insert(schema.devicePackages).values({
      scopeType: "device",
      scopeId: deviceId,
      packageName: PACKAGE,
      versionPin: VERSION,
      source: "device",
      setting: "ensure_installed",
    });

    // The legacy join token, as deployed devices hold it.
    process.env.JOIN_TOKEN_SECRET = JOIN_TOKEN_SECRET;
    const joinToken = Effect.runSync(joinTokenAttestation.issueCredential({ orgId, deviceId }));

    const probe = Bun.serve({ port: 0, fetch: () => new Response() });
    port = probe.port ?? 0;
    probe.stop(true);
    await startServer();

    await run([
      "docker",
      "create",
      "--name",
      container,
      "--add-host=host.docker.internal:host-gateway",
      "-e",
      `CONTROL_PLANE_URL=http://host.docker.internal:${port}`,
      "-e",
      `MACHINE_TOKEN=${joinToken}`,
      IMAGE,
    ]);
    await run(["docker", "cp", OLD_AGENT_BINARY, `${container}:${AGENT_PATH}`]);
    await run(["docker", "cp", OLD_AGENT_BINARY, `${container}:${OLD_AGENT_COPY}`]);
    await run(["docker", "cp", OLD_TUNNEL_DAEMON_BINARY, `${container}:${DAEMON_PATH}`]);
    await run(["docker", "cp", OLD_TUNNEL_DAEMON_BINARY, `${container}:${OLD_DAEMON_COPY}`]);
    const shim = join(workDir, "systemctl");
    writeFileSync(shim, SYSTEMCTL_SHIM, { mode: 0o755 });
    await run(["docker", "cp", shim, `${container}:/usr/local/bin/systemctl`]);
    await run(["docker", "cp", newAgentBinary, `${container}:${NEW_AGENT_COPY}`]);
    await run(["docker", "start", container]);
    await run([
      "docker",
      "exec",
      container,
      "chmod",
      "755",
      AGENT_PATH,
      OLD_AGENT_COPY,
      DAEMON_PATH,
      OLD_DAEMON_COPY,
      NEW_AGENT_COPY,
      "/usr/local/bin/systemctl",
    ]);

    // Both as systemd runs them on a device: the agent under its own supervisor.
    await startInContainer("agent", AGENT_PATH);
    await startInContainer("tunnel-daemon", DAEMON_PATH);
  }, 300_000);

  afterAll(async () => {
    if (serverRuns > 0) {
      for (const name of LOGS) writeFileSync(join(logDir, `${name}.log`), await containerLog(name));
    }
    await run(["docker", "rm", "-f", container]).catch(() => {});
    await stopServer();
    await isolated?.drop();
    rmSync(workDir, { recursive: true, force: true });
  });

  test("the old agent attests with its join token, polls, reports, and the device goes running", async () => {
    const device = await waitFor(
      "the device to report and go running",
      120_000,
      async () => {
        const row = await readDevice();
        return row.state === "running" && row.lastVerifiedAt !== null ? row : undefined;
      },
      diagnostics,
    );

    const attested = await eventsOfType("agent.attested");
    expect(attested.length).toBeGreaterThan(0);
    for (const event of attested) expect(event.payload).toEqual({ method: "join_token" });
    expect(await eventsOfType("agent.attestation_failed")).toEqual([]);

    // The old report shape was accepted: the first report is what records first_seen.
    const [firstSeen] = await eventsOfType("device.first_seen");
    expect(firstSeen).toBeDefined();
    const reported = device.agentUpdate as { installedVersion?: string } | null;
    if (OLD_AGENT_VERSION) {
      expect((firstSeen?.payload as { agentVersion?: string }).agentVersion).toBe(
        OLD_AGENT_VERSION,
      );
      expect(reported?.installedVersion).toBe(OLD_AGENT_VERSION);
    }
  }, 180_000);

  test("the old agent runs a package action and its result is recorded", async () => {
    const action = await waitFor(
      "the Ensure install to succeed",
      180_000,
      async () => {
        const [row] = await isolated.db
          .select()
          .from(schema.devicePackageActions)
          .where(
            and(
              eq(schema.devicePackageActions.deviceId, deviceId),
              eq(schema.devicePackageActions.packageName, PACKAGE),
            ),
          );
        if (row?.status === "failed" || row?.status === "expired") {
          throw new Error(`install ${row.status}: ${row.failureReason}\n${await diagnostics()}`);
        }
        return row?.status === "succeeded" ? row : undefined;
      },
      diagnostics,
    );
    expect(action.trigger).toBe("ensure_installed");
    const completed = await eventsOfType("device.package_action_completed");
    expect(completed.map((e) => (e.payload as { actionId: string }).actionId)).toContain(action.id);
  }, 240_000);

  test("the old tunnel daemon connects its tunnel and carries a terminal session", async () => {
    await waitFor(
      "the tunnel daemon to connect",
      60_000,
      async () =>
        (await serverLog()).includes(`tunnel daemon connected: device ${deviceId}`) || undefined,
      diagnostics,
    );

    await terminalRoundTrip();
  }, 120_000);

  test("the old agent updates itself to this commit's agent and keeps its join token", async () => {
    // A release, as the control-plane image ships one. Only this architecture's binary is
    // real; the manifest needs both to exist.
    const binariesDir = join(workDir, "binaries");
    mkdirSync(binariesDir, { recursive: true });
    const other = arch === "x64" ? "arm64" : "x64";
    await run(["cp", newAgentBinary, join(binariesDir, `cloudable-agent-linux-${arch}`)]);
    writeFileSync(join(binariesDir, `cloudable-agent-linux-${other}`), "not used here\n");
    await run(["cp", newDaemonBinary, join(binariesDir, `cloudable-tunnel-daemon-linux-${arch}`)]);
    writeFileSync(join(binariesDir, `cloudable-tunnel-daemon-linux-${other}`), "not used here\n");
    const releaseId = quickReleaseId(deviceId);
    writeFileSync(
      join(binariesDir, "agent-manifest.json"),
      JSON.stringify({
        version: NEW_AGENT_VERSION,
        releaseId,
        artifacts: Object.fromEntries(
          ["x64", "arm64"].map((a) => {
            const file = `cloudable-agent-linux-${a}`;
            return [`linux-${a}`, { file, sha256: sha256(join(binariesDir, file)) }];
          }),
        ),
        // The tunnel daemon of the same release. The old agent ignores it; the new one
        // installs it (next test).
        tunnelDaemon: Object.fromEntries(
          ["x64", "arm64"].map((a) => {
            const file = `cloudable-tunnel-daemon-linux-${a}`;
            return [`linux-${a}`, { file, sha256: sha256(join(binariesDir, file)) }];
          }),
        ),
      }),
    );
    const attestedBefore = (await eventsOfType("agent.attested")).length;

    // A deploy: the control plane restarts on the new image.
    await stopServer();
    await startServer({ AGENT_BINARIES_DIR: binariesDir });

    await waitFor(
      "the agent update to succeed",
      300_000,
      async () => {
        const updates = await eventsOfType("device.agent_update");
        const failed = updates.find((e) =>
          ["failed", "rolled_back"].includes((e.payload as { status: string }).status),
        );
        if (failed) {
          throw new Error(`agent update ${JSON.stringify(failed.payload)}\n${await diagnostics()}`);
        }
        return (
          updates.find(
            (e) =>
              (e.payload as { status: string; newVersion: string }).status === "succeeded" &&
              (e.payload as { newVersion: string }).newVersion === NEW_AGENT_VERSION,
          ) ?? undefined
        );
      },
      diagnostics,
    );
    await waitFor(
      "a report from the updated agent",
      120_000,
      async () => {
        const row = await readDevice();
        const reported = row.agentUpdate as { installedVersion?: string } | null;
        return reported?.installedVersion === NEW_AGENT_VERSION || undefined;
      },
      diagnostics,
    );

    // The new agent attested with the same join token: nothing else is on the device.
    const attested = await eventsOfType("agent.attested");
    expect(attested.length).toBeGreaterThan(attestedBefore);
    for (const event of attested) expect(event.payload).toEqual({ method: "join_token" });
    expect(await eventsOfType("agent.attestation_failed")).toEqual([]);
  }, 480_000);

  test("the new agent installs this commit's tunnel daemon, which connects and carries a session", async () => {
    const daemonUpdates = async () =>
      (await eventsOfType("device.agent_update")).filter(
        (e) => (e.payload as { component?: string }).component === "tunnel_daemon",
      );

    const succeeded = await waitFor(
      "the tunnel daemon update to succeed",
      300_000,
      async () => {
        const updates = await daemonUpdates();
        const failed = updates.find((e) =>
          ["failed", "rolled_back"].includes((e.payload as { status: string }).status),
        );
        if (failed) {
          throw new Error(
            `tunnel daemon update ${JSON.stringify(failed.payload)}\n${await diagnostics()}`,
          );
        }
        return updates.find((e) => (e.payload as { status: string }).status === "succeeded");
      },
      diagnostics,
    );
    expect(succeeded.payload).toMatchObject({
      newVersion: NEW_AGENT_VERSION,
      oldVersion: sha256(OLD_TUNNEL_DAEMON_BINARY).slice(0, 12),
      component: "tunnel_daemon",
    });
    expect((await daemonUpdates()).map((e) => (e.payload as { status: string }).status)).toEqual([
      "attempted",
      "succeeded",
    ]);

    // The binary on the device is this commit's, the old one kept beside it.
    const onDevice = await run([
      "docker",
      "exec",
      container,
      "sha256sum",
      DAEMON_PATH,
      `${DAEMON_PATH}.previous`,
    ]);
    expect(onDevice).toContain(`${sha256(newDaemonBinary)}  ${DAEMON_PATH}\n`);
    expect(onDevice).toContain(`${sha256(OLD_TUNNEL_DAEMON_BINARY)}  ${DAEMON_PATH}.previous`);

    // The new daemon connected (only this commit's daemon logs that line) and carries a
    // real session.
    expect(await containerLog("tunnel-daemon")).toContain("tunnel connected to ");
    await terminalRoundTrip();
  }, 420_000);

  test("the join token works until the device enrolls, then it is refused as superseded", async () => {
    // Never enrolled so far, so every attest above used the join token and passed.
    const credentialsBefore = await isolated.db
      .select()
      .from(schema.deviceCredentials)
      .where(eq(schema.deviceCredentials.deviceId, deviceId));
    expect(credentialsBefore).toEqual([]);

    await stopInContainer("agent");
    await stopInContainer("tunnel-daemon");

    // Enroll: a person creates an enroll token, and this commit's agent spends it once.
    const created = await api("POST", `/api/v1/devices/${deviceId}/enroll-tokens`);
    expect(created.status).toBe(201);
    await startInContainer("new-agent-enroll", `${NEW_AGENT_COPY} --agent-worker`, {
      MACHINE_TOKEN: created.body.token as string,
    });
    await waitFor(
      "the device credential to be issued",
      60_000,
      async () => {
        const rows = await isolated.db
          .select()
          .from(schema.deviceCredentials)
          .where(eq(schema.deviceCredentials.deviceId, deviceId));
        return rows.length > 0 || undefined;
      },
      diagnostics,
    );
    await stopInContainer("new-agent-enroll");

    const superseded = async () =>
      (await eventsOfType("agent.attestation_failed")).filter(
        (e) =>
          JSON.stringify(e.payload) ===
          JSON.stringify({ method: "join_token", reason: "join_token_superseded" }),
      ).length;

    // The old agent, still holding only the join token.
    await startInContainer("old-agent-after-enroll", `${OLD_AGENT_COPY} --agent-worker`);
    await waitFor(
      "the old agent's join token to be refused",
      60_000,
      async () => ((await superseded()) >= 1 ? true : undefined),
      diagnostics,
    );
    await stopInContainer("old-agent-after-enroll");
    expect(await containerLog("old-agent-after-enroll")).toContain("join_token_superseded");

    // The old tunnel daemon the same way. It exits on a refused attest.
    // The old copy: the device's own daemon is this commit's now, and it would attest with
    // the stored device credential instead.
    await startInContainer("old-daemon-after-enroll", OLD_DAEMON_COPY);
    await waitFor(
      "the old tunnel daemon's join token to be refused",
      60_000,
      async () => ((await superseded()) >= 2 ? true : undefined),
      diagnostics,
    );
    await stopInContainer("old-daemon-after-enroll");
    expect(await containerLog("old-daemon-after-enroll")).toContain("join_token_superseded");
  }, 240_000);
});
