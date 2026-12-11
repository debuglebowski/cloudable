// ---------------------------------------------------------------------------
// The agent installs the tunnel daemon of its own release (Linux only; a Mac has no daemon).
//
// Before this, the agent updated itself and nothing else, so a daemon got a fix only when
// its device was reimaged. That is how a daemon that waited forever on a dead connection
// stayed on every device after the fix shipped. The daemon is one of Cloudable's own
// components (invariant 4), so it installs without a package decision, and every attempt
// is recorded the same way an agent update is: `device.agent_update`, with
// `component: "tunnel_daemon"`.
//
// The rules, mirroring the agent's own update (`agent-update.ts`):
// - Only once the agent itself runs the release's version. The new agent brings the
//   daemon, so an old agent updating itself never touches it.
// - The download must match the poll's SHA-256, streamed and on disk, or it is never run.
// - The old binary is kept as `<daemon>.previous`. The new one replaces it by an atomic
//   rename, then systemd restarts the unit.
// - The update is confirmed only when the new daemon says it connected
//   (`TUNNEL_DAEMON_STATUS_PATH`). Otherwise the old binary goes back and the unit is
//   restarted again, and that release is not tried again on this device.
// - No systemd unit (a local Docker device), no daemon binary, or not Linux: nothing.
// ---------------------------------------------------------------------------
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  type AgentRelease,
  type AgentUpdateObservation,
  TUNNEL_DAEMON_STATUS_PATH,
  type TunnelDaemonStatus,
  type TunnelDaemonTarget,
} from "@cloudable/contracts";
import { type Downloader, sha256OfFile } from "./vulnerability-scan/scanner-install";

export const TUNNEL_DAEMON_UNIT = "cloudable-tunnel-daemon.service";
/** The new daemon must connect within this long of its restart, or it is rolled back. Its
 * own open timeout is 30 seconds and its first attest at most one more. */
export const DAEMON_CONFIRM_TIMEOUT_MS = 120_000;
const MAX_DAEMON_BYTES = 400 * 1024 * 1024;
const MAX_ATTEMPTS = 3;
const RETRY_AFTER_MS = 30 * 60_000;
const COMMAND_TIMEOUT_MS = 60_000;

type Phase =
  | "current"
  | "due"
  | "downloading"
  | "starting"
  | "succeeded"
  | "failed"
  | "rolled_back";

interface Journal {
  releaseId: string;
  version: string;
  /** The release's daemon build. */
  sha256: string;
  /** The daemon that was installed when this release was first seen: 12 hex of its SHA-256. */
  oldVersion: string;
  phase: Phase;
  attempts: number;
  notBefore: number;
  /** When the unit was restarted onto the new binary. The new daemon must start after it. */
  restartedAt?: number;
  observations: AgentUpdateObservation[];
}

export type RunCommand = (argv: readonly string[]) => Promise<{ code: number; stdout: string }>;

/** Runs a command with a timeout. A missing executable is exit code 127, not a throw. */
export const runCommand: RunCommand = async (argv) => {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([...argv], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch {
    return { code: 127, stdout: "" };
  }
  const timer = setTimeout(() => proc.kill("SIGKILL"), COMMAND_TIMEOUT_MS);
  const [stdout, code] = await Promise.all([
    new Response(proc.stdout as ReadableStream).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  return { code, stdout };
};

/** The daemon next to the agent: `/opt/cloudable/tunnel-daemon` on an Azure device. */
export function findTunnelDaemon(agentBinary: string): string | undefined {
  for (const name of ["tunnel-daemon", "cloudable-tunnel-daemon"]) {
    const path = join(dirname(agentBinary), name);
    if (existsSync(path)) return path;
  }
  return undefined;
}

const daemonTargetFor = (arch: string): TunnelDaemonTarget | undefined =>
  arch === "x64" ? "linux-x64" : arch === "arm64" ? "linux-arm64" : undefined;

const shortSha = (sha: string | null): string => (sha ? sha.slice(0, 12) : "unknown");

export interface TunnelDaemonUpdaterOptions {
  readonly daemonPath: string;
  readonly statusPath?: string;
  readonly run?: RunCommand;
  readonly confirmTimeoutMs?: number;
  readonly pollMs?: number;
  readonly arch?: string;
  readonly sleep?: (ms: number) => Promise<void>;
}

export class TunnelDaemonUpdater {
  readonly journal: string;
  readonly stage: string;
  readonly previous: string;
  private readonly statusPath: string;
  private readonly run: RunCommand;
  private readonly confirmTimeoutMs: number;
  private readonly pollMs: number;
  private readonly arch: string;
  private readonly sleep: (ms: number) => Promise<void>;
  private running: Promise<void> | undefined;

  constructor(private readonly options: TunnelDaemonUpdaterOptions) {
    const daemon = options.daemonPath;
    this.journal = `${daemon}.update.json`;
    this.stage = `${daemon}.download`;
    this.previous = `${daemon}.previous`;
    this.statusPath = options.statusPath ?? TUNNEL_DAEMON_STATUS_PATH;
    this.run = options.run ?? runCommand;
    this.confirmTimeoutMs = options.confirmTimeoutMs ?? DAEMON_CONFIRM_TIMEOUT_MS;
    this.pollMs = options.pollMs ?? 2_000;
    this.arch = options.arch ?? process.arch;
    this.sleep = options.sleep ?? Bun.sleep;
  }

  private get daemon(): string {
    return this.options.daemonPath;
  }

  read(): Journal | null {
    if (!existsSync(this.journal)) return null;
    // Corrupt fails closed, like the agent's own journal: never guess during a rollout.
    return JSON.parse(readFileSync(this.journal, "utf8")) as Journal;
  }

  private fsync(path: string): void {
    const fd = openSync(path, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  private save(j: Journal): void {
    writeFileSync(`${this.journal}.tmp`, JSON.stringify(j), { mode: 0o600 });
    this.fsync(`${this.journal}.tmp`);
    renameSync(`${this.journal}.tmp`, this.journal);
    this.fsync(dirname(this.daemon));
  }

  private observe(
    j: Journal,
    status: AgentUpdateObservation["status"],
    phase: Phase,
    detail?: string,
  ): void {
    j.observations.push({
      id: randomUUID(),
      observedAt: new Date().toISOString(),
      releaseId: j.releaseId,
      oldVersion: j.oldVersion,
      newVersion: j.version,
      status,
      component: "tunnel_daemon",
      ...(detail ? { detail: detail.slice(0, 512) } : {}),
    });
    j.phase = phase;
    this.save(j);
  }

  /** Evidence not yet acknowledged by the control plane. Sent with every report. */
  observations(): AgentUpdateObservation[] {
    try {
      return this.read()?.observations.slice(0, 8) ?? [];
    } catch {
      return [];
    }
  }

  acknowledge(ids: readonly string[]): void {
    const j = this.read();
    if (!j || !j.observations.some((o) => ids.includes(o.id))) return;
    j.observations = j.observations.filter((o) => !ids.includes(o.id));
    this.save(j);
  }

  /** Runs `update` in the background, one at a time. Never throws. */
  kick(release: AgentRelease | undefined, agentVersion: string, download: Downloader): void {
    if (this.running) return;
    this.running = this.update(release, agentVersion, download)
      .catch((error) => console.error(`tunnel daemon update failed: ${String(error)}`))
      .finally(() => {
        this.running = undefined;
      });
  }

  /** Awaited by tests; the agent uses `kick`. */
  async update(
    release: AgentRelease | undefined,
    agentVersion: string,
    download: Downloader,
  ): Promise<void> {
    let j = this.read();
    // A restart this agent never saw confirmed (it was itself restarted meanwhile).
    if (j?.phase === "starting") {
      await this.confirm(j);
      return;
    }

    const target = daemonTargetFor(this.arch);
    const artifact = target ? release?.tunnelDaemon?.[target] : undefined;
    if (
      !release ||
      !target ||
      !artifact ||
      artifact.downloadPath !== `/_internal/binaries/cloudable-tunnel-daemon-${target}` ||
      !/^[a-f0-9]{64}$/.test(artifact.sha256) ||
      !/^[a-zA-Z0-9._-]{1,128}$/.test(release.releaseId) ||
      !/^[a-zA-Z0-9._-]{1,64}$/.test(release.version)
    )
      return;
    // The daemon follows the agent: an agent still to update itself leaves it alone.
    if (agentVersion !== release.version) return;
    if (!existsSync(this.daemon)) return;

    if (j?.releaseId !== release.releaseId) {
      // Do not drop evidence of an earlier release before the control plane has it.
      if (j?.observations.length) return;
      if (!(await this.unitLoaded())) return;
      const installed = await sha256OfFile(this.daemon);
      j = {
        releaseId: release.releaseId,
        version: release.version,
        sha256: artifact.sha256,
        oldVersion: shortSha(installed),
        phase: installed === artifact.sha256 ? "current" : "due",
        attempts: 0,
        notBefore: 0,
        observations: [],
      };
      this.save(j);
    }
    if (j.phase === "downloading") j.phase = "due"; // interrupted
    if (j.phase !== "due" || Date.now() < j.notBefore) return;
    if (!(await this.unitLoaded())) return;

    j.attempts += 1;
    this.observe(j, "attempted", "downloading");
    let retryable = true;
    try {
      const result = await download(artifact.downloadPath, this.stage, MAX_DAEMON_BYTES);
      if (result.sha256 !== j.sha256 || (await sha256OfFile(this.stage)) !== j.sha256) {
        retryable = false;
        throw new Error("SHA-256 mismatch");
      }
      chmodSync(this.stage, 0o755);
      this.fsync(this.stage);
    } catch (error) {
      rmSync(this.stage, { force: true });
      const retry = retryable && j.attempts < MAX_ATTEMPTS;
      j.notBefore = Date.now() + RETRY_AFTER_MS;
      this.observe(j, "failed", retry ? "due" : "failed", `download: ${String(error)}`);
      return;
    }

    // The backup first, durably, then the swap. Copy then rename: an interruption never
    // leaves a half-written backup in place.
    copyFileSync(this.daemon, `${this.previous}.tmp`);
    this.fsync(`${this.previous}.tmp`);
    renameSync(`${this.previous}.tmp`, this.previous);
    j.phase = "starting";
    j.restartedAt = Date.now();
    this.save(j);
    renameSync(this.stage, this.daemon);
    this.fsync(dirname(this.daemon));

    const restarted = await this.run(["systemctl", "restart", TUNNEL_DAEMON_UNIT]);
    if (restarted.code !== 0) {
      await this.rollback(j, `systemctl restart exited ${restarted.code}`);
      return;
    }
    await this.confirm(j);
  }

  /** Waits for the new daemon to say it connected; rolls back when it does not in time. */
  private async confirm(j: Journal): Promise<void> {
    const restartedAt = j.restartedAt ?? 0;
    const deadline = restartedAt + this.confirmTimeoutMs;
    for (;;) {
      const status = this.readStatus();
      if (status?.connected && Date.parse(status.startedAt) >= restartedAt) {
        this.observe(j, "succeeded", "succeeded");
        console.log(`tunnel daemon updated to release ${j.version}; it connected`);
        return;
      }
      if (Date.now() >= deadline) {
        await this.rollback(
          j,
          `the new tunnel daemon did not connect within ${Math.round(this.confirmTimeoutMs / 1000)}s`,
        );
        return;
      }
      await this.sleep(this.pollMs);
    }
  }

  private async rollback(j: Journal, reason: string): Promise<void> {
    console.error(`tunnel daemon update rolled back: ${reason}`);
    this.observe(j, "failed", "starting", reason);
    // Keep the backup. Copy then rename so an interruption cannot destroy it.
    copyFileSync(this.previous, this.stage);
    this.fsync(this.stage);
    renameSync(this.stage, this.daemon);
    this.fsync(dirname(this.daemon));
    const restarted = await this.run(["systemctl", "restart", TUNNEL_DAEMON_UNIT]);
    this.observe(
      j,
      "rolled_back",
      "rolled_back",
      restarted.code === 0 ? reason : `${reason}; restarting the old one exited ${restarted.code}`,
    );
  }

  private readStatus(): TunnelDaemonStatus | null {
    try {
      return JSON.parse(readFileSync(this.statusPath, "utf8")) as TunnelDaemonStatus;
    } catch {
      return null;
    }
  }

  /** systemd runs the daemon here. False without systemd (a local Docker device). */
  private async unitLoaded(): Promise<boolean> {
    const result = await this.run([
      "systemctl",
      "show",
      "--property=LoadState",
      "--value",
      TUNNEL_DAEMON_UNIT,
    ]);
    return result.code === 0 && result.stdout.trim() === "loaded";
  }
}
