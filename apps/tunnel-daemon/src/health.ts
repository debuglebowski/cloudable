// ---------------------------------------------------------------------------
// Whether the daemon is connected, said in three places:
// - the journal, one line on every connect and disconnect;
// - a status file (`TUNNEL_DAEMON_STATUS_PATH`), which the control agent reads to confirm a
//   daemon it just replaced came back (see `apps/agent/src/tunnel-daemon-update.ts`);
// - a watchdog, which gives up on the process when it has not been connected for too long.
//
// The watchdog exists because of a real incident. A daemon sat on a dead connection for 31
// hours: the control plane had dropped it, the daemon never heard, and it logged nothing.
// Every hang that caused has its own timeout now (`connection.ts`), and the watchdog is the
// backstop for one nobody has thought of yet. systemd restarts the daemon (`Restart=always`).
// ---------------------------------------------------------------------------
import { renameSync, writeFileSync } from "node:fs";
import type { TunnelDaemonStatus } from "@cloudable/contracts";

/** Not connected for this long: log it loudly and exit, so systemd starts a fresh process.
 * Longer than the reconnect backoff's 10-minute cap, so a loop that is merely backing off
 * through a control plane outage gets at least one more attempt first. */
export const DISCONNECTED_LIMIT_MS = 15 * 60_000;
const WATCHDOG_CHECK_MS = 30_000;

export class TunnelHealth {
  readonly startedAt: Date;
  private connected = false;
  private since: number;
  private lastFailure = "not connected yet";

  constructor(
    private readonly statusPath: string | undefined,
    private readonly now: () => number = Date.now,
  ) {
    this.startedAt = new Date(this.now());
    this.since = this.now();
    this.write();
  }

  markConnected(url: string): void {
    this.connected = true;
    this.since = this.now();
    console.log(`tunnel connected to ${url}`);
    this.write();
  }

  markDisconnected(reason: string): void {
    this.lastFailure = reason;
    if (!this.connected) return;
    this.connected = false;
    this.since = this.now();
    this.write();
  }

  /** How long the daemon has been without a connection; 0 while connected. */
  disconnectedForMs(): number {
    return this.connected ? 0 : this.now() - this.since;
  }

  describeFailure(): string {
    return this.lastFailure;
  }

  /** Best effort: a status file that cannot be written must not take the daemon down. */
  private write(): void {
    if (!this.statusPath) return;
    const status: TunnelDaemonStatus = {
      pid: process.pid,
      startedAt: this.startedAt.toISOString(),
      connected: this.connected,
      since: new Date(this.since).toISOString(),
    };
    try {
      writeFileSync(`${this.statusPath}.tmp`, JSON.stringify(status), { mode: 0o644 });
      renameSync(`${this.statusPath}.tmp`, this.statusPath);
    } catch {
      /* nothing reads it but the agent's update check */
    }
  }
}

/**
 * Checks every `checkEveryMs`. When the daemon has not been connected for `limitMs`, logs
 * why and calls `onExpired` (the real one exits non-zero). Returns a stop function.
 */
export function startWatchdog(
  health: TunnelHealth,
  options: {
    limitMs?: number;
    checkEveryMs?: number;
    onExpired: () => void;
  },
): () => void {
  const limitMs = options.limitMs ?? DISCONNECTED_LIMIT_MS;
  const timer = setInterval(() => {
    const down = health.disconnectedForMs();
    if (down < limitMs) return;
    console.error(
      `TUNNEL DAEMON NOT CONNECTED for ${Math.round(down / 1000)}s ` +
        `(last failure: ${health.describeFailure()}); exiting so systemd restarts it`,
    );
    clearInterval(timer);
    options.onExpired();
  }, options.checkEveryMs ?? WATCHDOG_CHECK_MS);
  return () => clearInterval(timer);
}
