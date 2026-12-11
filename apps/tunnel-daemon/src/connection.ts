// ---------------------------------------------------------------------------
// The daemon's persistent outbound connection ("reverse tunnel
// over an outbound connection") — one websocket to the control plane's
// `GET /api/v1/tunnel/connect` (control-plane side built and live-verified
// separately), multiplexing every session on this device over it via
// `session-manager.ts`. Never accepts inbound traffic: this
// file only ever opens connections outward.
//
// `attest()`/`fullJitterBackoffMs` are the same primitives `apps/agent`'s
// `poll-report-loop.ts` uses — same full-jitter-with-cap reconnect
// reasoning ("the failure mode is a synchronised fleet-wide
// poll after a control plane outage" applies just as much to a fleet of
// tunnel daemons all trying to reconnect at once).
// ---------------------------------------------------------------------------
import type { TunnelFrame } from "@cloudable/contracts";
import { attest } from "./attestation";
import { DEFAULT_BACKOFF, fullJitterBackoffMs } from "./backoff";
import { config } from "./config";
import type { TunnelHealth } from "./health";
import type { SessionManager } from "./session-manager";

/** A connection that stayed open at least this long resets the reconnect backoff to zero —
 * without this floor, a server that accepts the upgrade and then immediately drops the
 * connection would look like "success" every time and never actually back off, defeating
 * the whole point of the backoff (a persistently-failing endpoint would be hammered at
 * full speed instead of slowing down). */
const MIN_STABLE_CONNECTION_MS = 5_000;

type CreateWebSocket = (url: string, options: { headers: Record<string, string> }) => WebSocket;

/**
 * Every step of a connection attempt is bounded, so the loop always gets back to reconnecting.
 *
 * Before these existed a connection could wait forever. On golden-comet the control plane
 * dropped the daemon's socket and the close never reached the device: the daemon waited 31
 * hours for an `onclose` that never came, logging nothing, while every terminal session to
 * that device failed. Nothing the daemon did would have noticed, because an idle daemon
 * sends nothing. It now pings, and gives up on a connection that stops answering.
 */
export interface ConnectionTimeouts {
  /** The whole of `attest()`, on top of its own request timeout. */
  readonly attestMs: number;
  /** From creating the websocket to its `open` event: TCP, TLS and the upgrade. */
  readonly openMs: number;
  /** How often the daemon pings the control plane once connected. A WebSocket protocol
   * ping, which every Bun server answers by itself: no new frame kind on the wire. */
  readonly heartbeatIntervalMs: number;
  /** No frame, ping or pong from the control plane for this long: the connection is dead. */
  readonly heartbeatTimeoutMs: number;
}

export const DEFAULT_TIMEOUTS: ConnectionTimeouts = {
  attestMs: 60_000,
  openMs: 30_000,
  heartbeatIntervalMs: 30_000,
  heartbeatTimeoutMs: 90_000,
};

export interface ConnectionDeps {
  /** e.g. `ws://localhost:4780/api/v1/tunnel/connect` — the caller builds this from
   * `config.controlPlaneUrl` so tests can point it anywhere without touching `config`. */
  wsUrl: string;
  sessionManager: SessionManager;
  /** Defaults to `attest()` from `attestation.ts` — injectable so tests don't need a real
   * control-plane round trip just to get a bearer token. */
  attest?: () => Promise<{ bearerToken: string }>;
  /** Defaults to the real global `WebSocket` — injectable for tests. */
  createWebSocket?: CreateWebSocket;
  /** Defaults to a real `setTimeout`-based sleep — injectable so tests don't have to wait
   * through real backoff delays. */
  sleep?: (ms: number) => Promise<void>;
  /** Short ones in tests. */
  timeouts?: Partial<ConnectionTimeouts>;
  /** Told about every connect and disconnect. Optional for tests. */
  health?: TunnelHealth;
}

const isTunnelFrame = (value: unknown): value is TunnelFrame =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { kind?: unknown }).kind === "string" &&
  typeof (value as { sessionId?: unknown }).sessionId === "string";

async function handleInboundFrame(
  sessionManager: SessionManager,
  send: (frame: TunnelFrame) => void,
  raw: string | Uint8Array,
): Promise<void> {
  let parsed: unknown;
  try {
    const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    parsed = JSON.parse(text);
  } catch {
    return; // Malformed frame from the control plane — ignore rather than crash the
    // whole connection over one bad message.
  }
  if (!isTunnelFrame(parsed)) return;
  const frame = parsed;

  switch (frame.kind) {
    case "attach": {
      const outcome = await sessionManager.attach(
        {
          sessionId: frame.sessionId,
          sessionToken: frame.sessionToken,
          cols: frame.cols,
          rows: frame.rows,
        },
        {
          onData: (bytes) =>
            send({
              kind: "data",
              sessionId: frame.sessionId,
              dataBase64: Buffer.from(bytes).toString("base64"),
            }),
          // The session's own child process exited on its own (the shell was closed, the
          // program ran to completion, the file helper died) — this is a real, valid way
          // for a session to end, distinct from either side deliberately closing it.
          onExit: () =>
            send({ kind: "close", sessionId: frame.sessionId, reason: "process_exited" }),
          onFsResult: (requestId, result) =>
            send({ kind: "fs_response", sessionId: frame.sessionId, requestId, result }),
          onFsChunk: (requestId, chunk) =>
            send({
              kind: "fs_chunk",
              sessionId: frame.sessionId,
              requestId,
              seq: chunk.seq,
              dataBase64: chunk.dataBase64,
              final: chunk.final,
            }),
        },
      );
      send(
        outcome.ok
          ? { kind: "attached", sessionId: frame.sessionId }
          : { kind: "attach_rejected", sessionId: frame.sessionId, reason: outcome.reason },
      );
      break;
    }
    case "data":
      sessionManager.data(frame.sessionId, Buffer.from(frame.dataBase64, "base64"));
      break;
    case "resize":
      sessionManager.resize(frame.sessionId, frame.cols, frame.rows);
      break;
    case "close":
      sessionManager.close(frame.sessionId);
      break;
    // Both are no-ops unless `sessionId` names a live FILE session — a terminal session
    // is in a different map and these never reach it (`session-manager.ts`).
    case "fs_request":
      sessionManager.fsRequest(frame.sessionId, frame.requestId, frame.op);
      break;
    case "fs_chunk":
      sessionManager.fsChunk(frame.sessionId, frame.requestId, {
        seq: frame.seq,
        dataBase64: frame.dataBase64,
        final: frame.final,
      });
      break;
    // "attached"/"attach_rejected"/"fs_response" are frames THIS daemon sends, not
    // receives — the control plane never sends them back. Nothing to do if one somehow
    // arrives here.
    case "attached":
    case "attach_rejected":
    case "fs_response":
      break;
  }
}

type ConnectionCloseReason = "closed" | "error" | "open_timeout" | "heartbeat_timeout";

/** Rejects after `ms`. The underlying work is not cancelled; its late result is ignored. */
function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * One connection attempt: opens the websocket, dispatches inbound frames until it closes,
 * errors or goes quiet, then resolves (never rejects) with why.
 *
 * `signal` matters here specifically because a live connection has no other natural end —
 * unlike `apps/agent`'s poll/report loop (each cycle is one short-lived `fetch` that always
 * eventually settles on its own), this promise would otherwise never resolve until the
 * *remote* end drops it. Without wiring the abort into an actual `ws.close()`, "the only way
 * out" (this function's own doc comment on `runConnectionLoop`) would be a documented lie
 * for as long as a connection stays up — confirmed the hard way running this live against a
 * real control plane during development, where an aborted loop kept the process alive
 * indefinitely until the connection was killed some other way.
 *
 * The timeouts settle it without the remote end's help. A socket that never opens, or opens
 * and then hears nothing (not even a pong to its own pings), is torn down here and the
 * attempt resolves at once: waiting for `onclose` on a dead TCP connection is exactly the
 * wait that never ends.
 */
function runOneConnection(
  deps: {
    wsUrl: string;
    bearerToken: string;
    sessionManager: SessionManager;
    createWebSocket: CreateWebSocket;
    timeouts: ConnectionTimeouts;
    health?: TunnelHealth | undefined;
  },
  signal?: AbortSignal,
): Promise<ConnectionCloseReason> {
  return new Promise((resolve) => {
    const { timeouts } = deps;
    const ws = deps.createWebSocket(deps.wsUrl, {
      headers: { authorization: `Bearer ${deps.bearerToken}` },
    });

    let settled = false;
    let lastHeardAt = Date.now();
    let heartbeat: ReturnType<typeof setInterval> | undefined;

    const teardown = () => {
      // `terminate` drops the TCP connection without a close handshake, which a dead peer
      // would never complete. Not on every WebSocket (nor on the tests' fakes).
      try {
        const terminate = (ws as { terminate?: () => void }).terminate;
        if (typeof terminate === "function") terminate.call(ws);
        else ws.close();
      } catch {
        // Already closing/closed.
      }
    };

    const finish = (reason: ConnectionCloseReason) => {
      if (settled) return;
      settled = true;
      clearTimeout(openTimer);
      clearInterval(heartbeat);
      signal?.removeEventListener("abort", onAbort);
      deps.health?.markDisconnected(reason);
      if (reason === "open_timeout" || reason === "heartbeat_timeout") teardown();
      resolve(reason);
    };

    const onAbort = () => {
      try {
        ws.close();
      } catch {
        // Already closing/closed — `onclose` below will still fire and settle this.
      }
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort);

    const openTimer = setTimeout(() => {
      console.error(`tunnel websocket did not open within ${timeouts.openMs}ms`);
      finish("open_timeout");
    }, timeouts.openMs);

    const heard = () => {
      lastHeardAt = Date.now();
    };

    ws.onopen = () => {
      if (settled) return;
      clearTimeout(openTimer);
      heard();
      deps.health?.markConnected(deps.wsUrl);
      heartbeat = setInterval(() => {
        const quietMs = Date.now() - lastHeardAt;
        if (quietMs >= timeouts.heartbeatTimeoutMs) {
          console.error(
            `no frame or pong from the control plane in ${quietMs}ms; dropping the connection`,
          );
          finish("heartbeat_timeout");
          return;
        }
        try {
          (ws as { ping?: () => void }).ping?.();
        } catch {
          // Closing; the close handler settles this.
        }
      }, timeouts.heartbeatIntervalMs);
    };
    // Bun's client emits both: `pong` answers our ping, `ping` is the server's own heartbeat
    // (Bun's server sends one when a socket idles). Either proves the path is alive.
    ws.addEventListener?.("pong", heard);
    ws.addEventListener?.("ping", heard);

    const send = (frame: TunnelFrame): void => {
      try {
        ws.send(JSON.stringify(frame));
      } catch {
        // The socket is already closing/closed — the `onclose`/`onerror` handler below
        // will settle this connection attempt; nothing further to do here.
      }
    };

    ws.onmessage = (event) => {
      heard();
      // NOTHING ARRIVING ON THIS SOCKET MAY KILL THE DAEMON.
      //
      // `handleInboundFrame` is async and nobody awaits it, so any rejection it produces is
      // an unhandled rejection — which Bun treats as fatal. The daemon exits, systemd
      // restarts it five seconds later, and the control plane closes every session on this
      // device because its daemon connection dropped. That is the blast radius of one bad
      // frame, so the individual handlers fail closed on their own AND this catches whatever
      // still gets through. A frame that cannot be handled is logged and dropped; the
      // connection, and every session on it, survives.
      void handleInboundFrame(deps.sessionManager, send, event.data as string | Uint8Array).catch(
        (error) => {
          console.error(`inbound frame handler failed: ${String(error)}`);
        },
      );
    };
    ws.onerror = () => finish("error");
    ws.onclose = () => finish("closed");
  });
}

/**
 * The daemon's main loop: attest, connect, relay until the connection ends, back off with
 * full jitter, repeat. Runs forever; `signal` is the only way out (used by tests).
 */
export async function runConnectionLoop(
  deps: ConnectionDeps,
  options: { signal?: AbortSignal } = {},
): Promise<never> {
  const attestFn = deps.attest ?? attest;
  const createWebSocket: CreateWebSocket =
    deps.createWebSocket ?? ((url, wsOptions) => new WebSocket(url, wsOptions));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const timeouts: ConnectionTimeouts = { ...DEFAULT_TIMEOUTS, ...deps.timeouts };

  let attempt = 0;

  for (;;) {
    if (options.signal?.aborted) {
      throw new Error("connection loop aborted");
    }

    const startedAt = Date.now();
    try {
      const session = await withTimeout(attestFn(), timeouts.attestMs, "attest");
      const reason = await runOneConnection(
        {
          wsUrl: deps.wsUrl,
          bearerToken: session.bearerToken,
          sessionManager: deps.sessionManager,
          createWebSocket,
          timeouts,
          health: deps.health,
        },
        options.signal,
      );
      console.log(`tunnel connection ended (${reason}) after ${Date.now() - startedAt}ms`);
    } catch (error) {
      deps.health?.markDisconnected(String(error));
      console.error(`tunnel connection attempt failed: ${String(error)}`);
    }

    // Check again immediately, before backing off — an abort that just closed a live
    // connection (see `runOneConnection`'s own doc comment) shouldn't cost an extra,
    // pointless backoff sleep before this loop notices it's supposed to be stopping;
    // confirmed live during development, where this cost a real ~800ms of shutdown lag.
    if (options.signal?.aborted) {
      throw new Error("connection loop aborted");
    }

    if (Date.now() - startedAt >= MIN_STABLE_CONNECTION_MS) {
      attempt = 0;
    }
    const delay = fullJitterBackoffMs(attempt, DEFAULT_BACKOFF);
    attempt += 1;
    console.log(`backing off ${Math.round(delay)}ms before reconnecting (attempt ${attempt})`);
    await sleep(delay);
  }
}

/** Builds the real `wss?://…/api/v1/tunnel/connect` URL from `config.controlPlaneUrl` — a
 * plain `http(s)://` control-plane URL, same convention `apps/agent` uses for its own
 * `fetch` calls (the daemon's outbound websocket is the one place this daemon needs a
 * `ws(s)://` scheme instead). */
export function tunnelConnectUrl(controlPlaneUrl: string = config.controlPlaneUrl): string {
  const url = new URL("/api/v1/tunnel/connect", controlPlaneUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}
