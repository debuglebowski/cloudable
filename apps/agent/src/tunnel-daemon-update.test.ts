import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRelease, TunnelDaemonStatus } from "@cloudable/contracts";
import { type RunCommand, TunnelDaemonUpdater, findTunnelDaemon } from "./tunnel-daemon-update";
import type { Downloader } from "./vulnerability-scan/scanner-install";

const OLD = "old daemon build\n";
const NEW = "new daemon build\n";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

let dir: string;
let daemonPath: string;
let statusPath: string;
let commands: string[];
/** What a restart of the unit does: by default the new daemon starts and connects. */
let onRestart: () => void;
let unitLoaded: boolean;

const run: RunCommand = async (argv) => {
  commands.push(argv.join(" "));
  if (argv[1] === "show") return { code: 0, stdout: unitLoaded ? "loaded\n" : "not-found\n" };
  if (argv[1] === "restart") {
    onRestart();
    return { code: 0, stdout: "" };
  }
  return { code: 1, stdout: "" };
};

const writeStatus = (connected: boolean) => {
  const now = new Date().toISOString();
  const status: TunnelDaemonStatus = { pid: 4242, startedAt: now, connected, since: now };
  writeFileSync(statusPath, JSON.stringify(status));
};

const downloads: string[] = [];
const downloader =
  (content: string): Downloader =>
  async (downloadPath, destination) => {
    downloads.push(downloadPath);
    writeFileSync(destination, content);
    return { sha256: sha(content), bytes: content.length };
  };

const release = (overrides: Partial<AgentRelease> = {}): AgentRelease => ({
  releaseId: "release-1",
  version: "abc1234",
  artifacts: {
    "linux-x64": {
      sha256: "a".repeat(64),
      downloadPath: "/_internal/binaries/cloudable-agent-linux-x64",
    },
    "linux-arm64": {
      sha256: "b".repeat(64),
      downloadPath: "/_internal/binaries/cloudable-agent-linux-arm64",
    },
  },
  tunnelDaemon: {
    "linux-x64": {
      sha256: sha(NEW),
      downloadPath: "/_internal/binaries/cloudable-tunnel-daemon-linux-x64",
    },
    "linux-arm64": {
      sha256: sha(NEW),
      downloadPath: "/_internal/binaries/cloudable-tunnel-daemon-linux-arm64",
    },
  },
  ...overrides,
});

const updater = () =>
  new TunnelDaemonUpdater({
    daemonPath,
    statusPath,
    run,
    arch: "x64",
    confirmTimeoutMs: 200,
    pollMs: 10,
  });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "daemon-update-"));
  daemonPath = join(dir, "tunnel-daemon");
  statusPath = join(dir, "status.json");
  writeFileSync(daemonPath, OLD);
  commands = [];
  downloads.length = 0;
  unitLoaded = true;
  onRestart = () => writeStatus(true);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the agent installs the tunnel daemon of its own release", () => {
  test("replaces the daemon, restarts the unit and records success once it connects", async () => {
    const u = updater();
    await u.update(release(), "abc1234", downloader(NEW));

    expect(readFileSync(daemonPath, "utf8")).toBe(NEW);
    expect(readFileSync(`${daemonPath}.previous`, "utf8")).toBe(OLD);
    expect(existsSync(`${daemonPath}.download`)).toBe(false);
    expect(downloads).toEqual(["/_internal/binaries/cloudable-tunnel-daemon-linux-x64"]);
    expect(commands).toContain("systemctl restart cloudable-tunnel-daemon.service");
    const observed = u.observations();
    expect(observed.map((o) => o.status)).toEqual(["attempted", "succeeded"]);
    for (const o of observed) {
      expect(o.component).toBe("tunnel_daemon");
      expect(o.oldVersion).toBe(sha(OLD).slice(0, 12));
      expect(o.newVersion).toBe("abc1234");
      expect(o.releaseId).toBe("release-1");
    }

    // Done for this release: no second download.
    u.acknowledge(observed.map((o) => o.id));
    expect(u.observations()).toEqual([]);
    await u.update(release(), "abc1234", downloader(NEW));
    expect(downloads.length).toBe(1);
  });

  test("rolls back when the new daemon does not connect, and does not try that release again", async () => {
    onRestart = () => {};
    const u = updater();
    await u.update(release(), "abc1234", downloader(NEW));

    expect(readFileSync(daemonPath, "utf8")).toBe(OLD);
    expect(commands.filter((c) => c.includes("restart")).length).toBe(2);
    expect(u.observations().map((o) => o.status)).toEqual(["attempted", "failed", "rolled_back"]);
    expect(u.observations()[2]?.detail).toContain("did not connect");

    await u.update(release(), "abc1234", downloader(NEW));
    expect(downloads.length).toBe(1);
  });

  test("a status file from before the restart does not count as the new daemon connecting", async () => {
    writeStatus(true);
    await Bun.sleep(5);
    onRestart = () => {};
    const u = updater();
    await u.update(release(), "abc1234", downloader(NEW));
    expect(u.observations().map((o) => o.status)).toEqual(["attempted", "failed", "rolled_back"]);
  });

  test("a download that does not match is never installed, and not retried", async () => {
    const u = updater();
    await u.update(release(), "abc1234", downloader("tampered\n"));

    expect(readFileSync(daemonPath, "utf8")).toBe(OLD);
    expect(existsSync(`${daemonPath}.download`)).toBe(false);
    expect(commands.some((c) => c.includes("restart"))).toBe(false);
    expect(u.observations().map((o) => o.status)).toEqual(["attempted", "failed"]);
    await u.update(release(), "abc1234", downloader(NEW));
    expect(downloads.length).toBe(1);
  });

  test("waits for the agent itself to run the release", async () => {
    await updater().update(release(), "0ld0000", downloader(NEW));
    expect(downloads).toEqual([]);
    expect(readFileSync(daemonPath, "utf8")).toBe(OLD);
  });

  test("a daemon that already is the release's build is left alone, unrestarted", async () => {
    writeFileSync(daemonPath, NEW);
    const u = updater();
    await u.update(release(), "abc1234", downloader(NEW));
    expect(downloads).toEqual([]);
    expect(commands.some((c) => c.includes("restart"))).toBe(false);
    expect(u.observations()).toEqual([]);
  });

  test("no systemd unit (a local Docker device): nothing", async () => {
    unitLoaded = false;
    await updater().update(release(), "abc1234", downloader(NEW));
    expect(downloads).toEqual([]);
    expect(readFileSync(daemonPath, "utf8")).toBe(OLD);
  });

  test("a release without a daemon, or with a daemon path it does not expect: nothing", async () => {
    const { tunnelDaemon: _none, ...withoutDaemon } = release();
    await updater().update(withoutDaemon, "abc1234", downloader(NEW));
    const odd = release();
    const wrongPath = {
      ...odd,
      tunnelDaemon: {
        "linux-x64": {
          sha256: sha(NEW),
          downloadPath: "/_internal/binaries/cloudable-agent-linux-x64",
        },
        "linux-arm64": odd.tunnelDaemon?.["linux-arm64"] ?? { sha256: "", downloadPath: "" },
      },
    } as AgentRelease;
    await updater().update(wrongPath, "abc1234", downloader(NEW));
    expect(downloads).toEqual([]);
  });

  test("an agent restarted while the new daemon was starting confirms it on its next run", async () => {
    // The first agent restarts the unit, then dies before it sees the daemon connect.
    onRestart = () => {};
    const first = new TunnelDaemonUpdater({
      daemonPath,
      statusPath,
      run,
      arch: "x64",
      confirmTimeoutMs: 60_000,
      pollMs: 10,
      sleep: () => Promise.reject(new Error("agent stopped")),
    });
    await expect(first.update(release(), "abc1234", downloader(NEW))).rejects.toThrow(
      "agent stopped",
    );
    expect(first.read()?.phase).toBe("starting");

    writeStatus(true);
    const second = updater();
    await second.update(release(), "abc1234", downloader(NEW));
    expect(readFileSync(daemonPath, "utf8")).toBe(NEW);
    expect(second.observations().map((o) => o.status)).toEqual(["attempted", "succeeded"]);
  });

  test("finds the daemon next to the agent, under either name", () => {
    expect(findTunnelDaemon(join(dir, "agent"))).toBe(daemonPath);
    rmSync(daemonPath);
    writeFileSync(join(dir, "cloudable-tunnel-daemon"), OLD);
    expect(findTunnelDaemon(join(dir, "cloudable-agent"))).toBe(
      join(dir, "cloudable-tunnel-daemon"),
    );
    rmSync(join(dir, "cloudable-tunnel-daemon"));
    expect(findTunnelDaemon(join(dir, "agent"))).toBeUndefined();
  });
});
