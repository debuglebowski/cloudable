// Every way a connection attempt used to wait forever, against real sockets, with short
// timeouts. Each test proves the loop gives up and dials again within a bounded time.
// Background: a daemon sat 31 hours on a connection the control plane had already dropped
// (see `ConnectionTimeouts` in connection.ts).
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TunnelDaemonStatus } from "@cloudable/contracts";
import { acquireManagedIdentityCredential } from "./attestation/managed-identity";
import { type ConnectionTimeouts, runConnectionLoop } from "./connection";
import { TunnelHealth, startWatchdog } from "./health";
import { fetchWithTimeout } from "./http-client";
import type { SessionManager } from "./session-manager";

const SHORT: ConnectionTimeouts = {
  attestMs: 150,
  openMs: 150,
  heartbeatIntervalMs: 40,
  heartbeatTimeoutMs: 150,
};

const idleSessionManager: SessionManager = {
  attach: async () => ({ ok: true }),
  data: () => {},
  fsRequest: () => {},
  fsChunk: () => {},
  resize: () => {},
  close: () => {},
  has: () => false,
};

class RecordingHealth extends TunnelHealth {
  readonly reasons: string[] = [];
  connects = 0;
  override markConnected(url: string): void {
    this.connects += 1;
    super.markConnected(url);
  }
  override markDisconnected(reason: string): void {
    this.reasons.push(reason);
    super.markDisconnected(reason);
  }
}

async function until(what: string, timeoutMs: number, check: () => boolean): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** Runs the real loop with Bun's real WebSocket against `wsUrl`, until the test ends. */
function startLoop(
  wsUrl: string,
  health: TunnelHealth,
  attest = async () => ({ bearerToken: "t" }),
) {
  const abort = new AbortController();
  const loop = runConnectionLoop(
    {
      wsUrl,
      sessionManager: idleSessionManager,
      attest,
      sleep: async () => {},
      timeouts: SHORT,
      health,
    },
    { signal: abort.signal },
  ).catch(() => {});
  cleanups.push(() => abort.abort());
  return loop;
}

/** A TCP server that accepts and then does whatever `onData` says (nothing, by default). */
function tcpServer(onData: (socket: { write(data: string): number }, data: Buffer) => void) {
  let accepted = 0;
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open() {
        accepted += 1;
      },
      data(socket, data) {
        onData(socket, data);
      },
    },
  });
  cleanups.push(() => server.stop(true));
  return { port: server.port, accepted: () => accepted };
}

describe("a connection attempt never waits forever", () => {
  test("a server that accepts TCP and never answers: open times out, the loop dials again", async () => {
    const server = tcpServer(() => {});
    const health = new RecordingHealth(undefined);
    startLoop(`ws://127.0.0.1:${server.port}/api/v1/tunnel/connect`, health);

    await until("a third connection attempt", 2_000, () => server.accepted() >= 3);
    expect(health.reasons).toContain("open_timeout");
    expect(health.connects).toBe(0);
  });

  test("a server that upgrades and then goes silent: the heartbeat gives up, the loop dials again", async () => {
    const server = tcpServer((socket, data) => {
      const key = /sec-websocket-key: *(\S+)/i.exec(data.toString())?.[1];
      if (!key) return; // After the upgrade: swallow everything, pings included.
      const accept = createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
    });
    const health = new RecordingHealth(undefined);
    startLoop(`ws://127.0.0.1:${server.port}/api/v1/tunnel/connect`, health);

    await until("a second connection after a silent one", 2_000, () => health.connects >= 2);
    expect(health.reasons).toContain("heartbeat_timeout");
  });

  test("an HTTP server that never answers the upgrade: open times out, the loop dials again", async () => {
    let requests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: () => {
        requests += 1;
        return new Promise<Response>(() => {});
      },
    });
    cleanups.push(() => server.stop(true));
    const health = new RecordingHealth(undefined);
    startLoop(`ws://127.0.0.1:${server.port}/api/v1/tunnel/connect`, health);

    await until("a third upgrade request", 2_000, () => requests >= 3);
    expect(health.reasons).toContain("open_timeout");
  });

  test("an attest that never settles times out, and the loop attests again", async () => {
    let attests = 0;
    const health = new RecordingHealth(undefined);
    startLoop("ws://127.0.0.1:1/unused", health, () => {
      attests += 1;
      return new Promise(() => {});
    });

    await until("a third attest", 2_000, () => attests >= 3);
    expect(health.reasons.some((r) => r.includes("attest timed out"))).toBe(true);
  });

  test("a healthy Bun server answers the pings: one connection stays up through many heartbeats", async () => {
    // Bun's websocket defaults, which are what the control plane runs with
    // (@effect/platform-bun passes no websocket options): pongs are automatic.
    let opened = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })),
      websocket: {
        open() {
          opened += 1;
        },
        message() {},
      },
    });
    cleanups.push(() => server.stop(true));
    const dir = mkdtempSync(join(tmpdir(), "tunnel-health-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const statusPath = join(dir, "status.json");
    const health = new RecordingHealth(statusPath);
    startLoop(`ws://127.0.0.1:${server.port}/api/v1/tunnel/connect`, health);

    await until("the connection", 2_000, () => health.connects === 1);
    // Ten times the heartbeat timeout.
    await Bun.sleep(SHORT.heartbeatTimeoutMs * 10);
    expect(opened).toBe(1);
    expect(health.connects).toBe(1);
    expect(health.reasons).toEqual([]);
    const status = JSON.parse(readFileSync(statusPath, "utf8")) as TunnelDaemonStatus;
    expect(status.connected).toBe(true);
    expect(status.pid).toBe(process.pid);
  });
});

describe("every request the daemon makes is bounded", () => {
  test("fetchWithTimeout gives up on a server that never answers", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: () => new Promise<Response>(() => {}),
    });
    cleanups.push(() => server.stop(true));
    const startedAt = Date.now();
    await expect(fetchWithTimeout(`http://127.0.0.1:${server.port}/`, {}, 100)).rejects.toThrow();
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  test("the IMDS token request gives up on an endpoint that never answers", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: () => new Promise<Response>(() => {}),
    });
    cleanups.push(() => server.stop(true));
    const previous = process.env.IMDS_ENDPOINT;
    process.env.IMDS_ENDPOINT = `http://127.0.0.1:${server.port}/token`;
    cleanups.push(() => {
      if (previous === undefined) Reflect.deleteProperty(process.env, "IMDS_ENDPOINT");
      else process.env.IMDS_ENDPOINT = previous;
    });
    await expect(acquireManagedIdentityCredential({ timeoutMs: 100 })).rejects.toThrow();
  });
});

describe("the watchdog", () => {
  test("gives up on a daemon that has not been connected for the limit", async () => {
    const health = new TunnelHealth(undefined);
    let expired = 0;
    cleanups.push(
      startWatchdog(health, {
        limitMs: 50,
        checkEveryMs: 10,
        onExpired: () => {
          expired += 1;
        },
      }),
    );
    await until("the watchdog to fire", 1_000, () => expired === 1);
    await Bun.sleep(50);
    expect(expired).toBe(1);
  });

  test("leaves a connected daemon alone, however long it has been up", async () => {
    const health = new TunnelHealth(undefined);
    health.markConnected("ws://test");
    let expired = 0;
    cleanups.push(
      startWatchdog(health, {
        limitMs: 50,
        checkEveryMs: 10,
        onExpired: () => {
          expired += 1;
        },
      }),
    );
    await Bun.sleep(200);
    expect(expired).toBe(0);
  });
});
