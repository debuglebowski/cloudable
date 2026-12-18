import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentUpdater } from "./agent-update";
import { agentPlatformFor } from "./platform";
import type { CachedPosture } from "./posture/collector";

/**
 * Every loop test runs the Linux agent's parts and never the OS's real posture commands. A
 * real posture read runs `apt-get -s dist-upgrade` on a Linux runner and `softwareupdate` on a
 * Mac, which made a cycle slow enough to fail timing-sensitive tests.
 */
const noPosture: CachedPosture = Object.assign(async () => undefined, {
  invalidateUpdates() {},
});
const loopDeps = { readPosture: noPosture, platform: agentPlatformFor("linux") };

/**
 * For tests that need no OS work. With the Linux parts on, a CI runner's
 * real apt and /proc reads made one cycle take seconds and the wake test flaky.
 */
const timingDeps = {
  readPosture: noPosture,
  platform: {
    ...agentPlatformFor("linux"),
    packages: false,
    brewPackages: false,
    macInventory: false,
    vulnerabilityScan: "trivy" as const,
    tunnelSignal: false,
    hardeningBaseline: false,
    volumeUsage: false,
    procScans: false,
  },
};

// See wake.test.ts's comment on the same pattern: `config.ts` reads `CONTROL_PLANE_URL` (and
// `MACHINE_TOKEN`) once, at the first import of anything that pulls it in — so there's
// exactly one dynamic import here, in `beforeAll`, after fixing the env vars and reserving a
// port every test below reuses for its own mock control plane.
let loop: typeof import("./poll-report-loop");
let attestation: typeof import("./attestation");
let port: number;

beforeAll(async () => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response("ok") });
  if (probe.port === undefined) throw new Error("Bun.serve did not assign a TCP port");
  port = probe.port;
  probe.stop(true);
  process.env.CONTROL_PLANE_URL = `http://localhost:${port}`;
  process.env.MACHINE_TOKEN = "fake-device-token";
  loop = await import("./poll-report-loop");
  attestation = await import("./attestation");
});

/** A minimal, real mock of all four agent-protocol operations (attest/poll/report/wake). */
function startMockControlPlane(onPoll: () => void) {
  let wakeSocket: import("bun").ServerWebSocket<unknown> | undefined;

  const server = Bun.serve({
    port,
    fetch(req, srv) {
      const url = new URL(req.url);

      if (url.pathname === "/api/v1/agent/wake") {
        if (srv.upgrade(req, { data: undefined })) return;
        return new Response("expected a websocket upgrade", { status: 400 });
      }
      if (url.pathname === "/api/v1/agent/attest" && req.method === "POST") {
        return Response.json({
          bearerToken: "fake-bearer-token",
          expiresAt: new Date(Date.now() + 900_000).toISOString(),
          orgId: "org-1",
          deviceId: "device-1",
        });
      }
      if (url.pathname === "/api/v1/agent/poll" && req.method === "GET") {
        onPoll();
        return Response.json(
          { version: "v1", packages: [], settings: {} },
          { headers: { etag: '"v1"' } },
        );
      }
      if (url.pathname === "/api/v1/agent/report" && req.method === "POST") {
        return Response.json({ acknowledged: true });
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        wakeSocket = ws;
      },
      message() {},
      close() {
        wakeSocket = undefined;
      },
    },
  });

  return {
    server,
    sendWake(): void {
      wakeSocket?.send(JSON.stringify({ type: "pull_now" }));
    },
    hasWakeSocket(): boolean {
      return wakeSocket !== undefined;
    },
  };
}

describe("runAgentLoop", () => {
  let mock: ReturnType<typeof startMockControlPlane> | undefined;

  afterEach(() => {
    mock?.server.stop(true);
    mock = undefined;
    // `attest()` caches its session at module scope for the life of the process (see
    // attestation.ts) — cleared between tests so each one actually re-attests against its own
    // mock server's `/attest` handler instead of silently reusing a still-fresh session minted
    // by the previous test's server.
    attestation.clearCachedSession();
  });

  test("a wake message short-circuits the sleep between cycles instead of waiting out the full interval", async () => {
    const pollTimestamps: number[] = [];
    mock = startMockControlPlane(() => pollTimestamps.push(Date.now()));

    const controller = new AbortController();
    const loopPromise = loop.runAgentLoop({ ...timingDeps, signal: controller.signal });

    try {
      // The loop's very first cycle.
      for (let i = 0; i < 300 && pollTimestamps.length < 1; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(pollTimestamps.length).toBeGreaterThanOrEqual(1);

      // Let the wake connection finish opening before waking it.
      for (let i = 0; i < 300 && !mock.hasWakeSocket(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(mock.hasWakeSocket()).toBe(true);

      const beforeWake = Date.now();

      // `makeWaker`'s own doc comment (poll-report-loop.ts): a `pullNow()` that lands between
      // cycles — nothing pending yet, e.g. the loop is still mid-report — is a documented no-op;
      // only a wake landing *during* an in-progress `wait()` cuts it short. A single `sendWake()`
      // can race that narrow window, so this resends every 100ms rather than asserting a single
      // shot always lands — that's testing the fast path exists and works, not asserting away an
      // acknowledged, acceptable race in the implementation.
      //
      // The loop's normal poll interval is 30 seconds (`POLL_INTERVAL_MS`) — a second poll
      // landing within a couple of seconds of the wake is exactly "didn't wait out the
      // interval," not merely "eventually polled again."
      for (let i = 0; i < 40 && pollTimestamps.length < 2; i++) {
        mock.sendWake();
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(pollTimestamps.length).toBeGreaterThanOrEqual(2);

      const secondPollAt = pollTimestamps.at(1);
      if (secondPollAt === undefined) throw new Error("expected a second poll timestamp");
      expect(secondPollAt - beforeWake).toBeLessThan(5_000);
    } finally {
      controller.abort();
      await expect(loopPromise).rejects.toThrow("agent loop aborted");
    }
  }, 15_000);

  test("without a wake, the loop still polls again on its own — the fast path only changes latency", async () => {
    const pollTimestamps: number[] = [];
    mock = startMockControlPlane(() => pollTimestamps.push(Date.now()));

    const controller = new AbortController();
    const loopPromise = loop.runAgentLoop({ ...timingDeps, signal: controller.signal });

    try {
      for (let i = 0; i < 300 && pollTimestamps.length < 1; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(pollTimestamps.length).toBeGreaterThanOrEqual(1);
    } finally {
      controller.abort();
      await expect(loopPromise).rejects.toThrow("agent loop aborted");
    }
  }, 15_000);

  test("abort lands mid-cycle (not during a sleep) still exits promptly, not after a full wait", async () => {
    let reportInFlight = false;
    const server = Bun.serve({
      port,
      async fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === "/api/v1/agent/wake") {
          if (srv.upgrade(req, { data: undefined })) return;
          return new Response("expected a websocket upgrade", { status: 400 });
        }
        if (url.pathname === "/api/v1/agent/attest" && req.method === "POST") {
          return Response.json({
            bearerToken: "fake-bearer-token",
            expiresAt: new Date(Date.now() + 900_000).toISOString(),
            orgId: "org-1",
            deviceId: "device-1",
          });
        }
        if (url.pathname === "/api/v1/agent/poll" && req.method === "GET") {
          return Response.json(
            { version: "v1", packages: [], settings: {} },
            { headers: { etag: '"v1"' } },
          );
        }
        if (url.pathname === "/api/v1/agent/report" && req.method === "POST") {
          reportInFlight = true;
          // Holds this cycle open well past when the test below calls `abort()`, so the
          // abort unambiguously lands mid-cycle rather than during `waker.wait()`.
          await new Promise((resolve) => setTimeout(resolve, 500));
          return Response.json({ acknowledged: true });
        }
        return new Response("not found", { status: 404 });
      },
      websocket: { open() {}, message() {}, close() {} },
    });

    const controller = new AbortController();
    const loopPromise = loop.runAgentLoop({ ...timingDeps, signal: controller.signal });

    try {
      for (let i = 0; i < 300 && !reportInFlight; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(reportInFlight).toBe(true);

      controller.abort();
      const start = Date.now();
      await expect(loopPromise).rejects.toThrow("agent loop aborted");
      const elapsed = Date.now() - start;
      // Bounded well under `POLL_INTERVAL_MS` (30s) and light-years under the ~10min backoff
      // cap — proves the loop exited right after the in-flight report finished rather than
      // going on to wait out a full interval with nothing left to short-circuit it.
      expect(elapsed).toBeLessThan(2_000);
    } finally {
      server.stop(true);
    }
  }, 15_000);
});

/** A stand-in for the vulnerability scan manager that records what the loop does with it. */
function fakeScanManager(init: {
  scanner?: { name: "trivy"; version: string };
  pending?: import("@cloudable/contracts").VulnerabilityScanReport;
}) {
  let pending = init.pending;
  const calls = {
    setSettings: [] as unknown[],
    setScanRequest: [] as unknown[],
    ticks: 0,
    acknowledged: [] as string[],
    cargoPrepared: 0,
  };
  const manager: import("./vulnerability-scan/scan-manager").ScanManager = {
    setSettings: (settings) => {
      calls.setSettings.push(settings);
    },
    setScanRequest: (request) => {
      calls.setScanRequest.push(request);
    },
    tick: () => {
      calls.ticks += 1;
    },
    installedScanner: () => init.scanner,
    installedScanTools: () => [],
    prepareCargoInstall: async () => {
      calls.cargoPrepared += 1;
    },
    pendingReport: () => pending,
    acknowledge: (scanId) => {
      calls.acknowledged.push(scanId);
      if (pending?.scanId === scanId) pending = undefined;
    },
    idle: () => Promise.resolve(),
  };
  return { manager, calls };
}

const SCAN_REQUEST = { id: "req-1", requestedAt: "2026-12-10T12:00:00.000Z" };

const SCAN_SETTINGS = {
  vulnerabilityScan: {
    scanner: "trivy",
    scope: "os",
    scanDays: ["sun"],
    scanTimeUtc: "02:00",
    dbRepository: null,
    release: null,
  },
};

const FINISHED_SCAN: import("@cloudable/contracts").VulnerabilityScanReport = {
  scanId: "scan-1",
  scanner: "trivy",
  scannerVersion: "0.75.0",
  scope: "os",
  startedAt: "2026-10-11T02:05:00.000Z",
  finishedAt: "2026-10-11T02:06:00.000Z",
  outcome: "completed",
  truncated: false,
  findings: [
    {
      vulnerabilityId: "CVE-2026-0001",
      ecosystem: "os",
      packageName: "openssl",
      installedVersion: "3.0.2-0ubuntu1",
      fixedVersion: "3.0.2-0ubuntu1.18",
      severity: "high",
    },
  ],
};

/**
 * A mock control plane for the scanning tests: scripted polls and reports, the report bodies
 * recorded, and a wake socket so a test can start the next cycle without waiting 30 seconds.
 */
function startScanMock(script: {
  poll: (call: number, ifNoneMatch: string | null) => Response;
  report: (call: number) => Response;
}) {
  const reports: Record<string, unknown>[] = [];
  const polls: { ifNoneMatch: string | null }[] = [];
  let wakeSocket: import("bun").ServerWebSocket<unknown> | undefined;
  const server = Bun.serve({
    port,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/api/v1/agent/wake") {
        if (srv.upgrade(req, { data: undefined })) return;
        return new Response("expected a websocket upgrade", { status: 400 });
      }
      if (url.pathname === "/api/v1/agent/attest" && req.method === "POST") {
        return Response.json({
          bearerToken: "fake-bearer-token",
          expiresAt: new Date(Date.now() + 900_000).toISOString(),
          orgId: "org-1",
          deviceId: "device-1",
        });
      }
      if (url.pathname === "/api/v1/agent/poll" && req.method === "GET") {
        const ifNoneMatch = req.headers.get("if-none-match");
        polls.push({ ifNoneMatch });
        return script.poll(polls.length, ifNoneMatch);
      }
      if (url.pathname === "/api/v1/agent/report" && req.method === "POST") {
        reports.push((await req.json()) as Record<string, unknown>);
        return script.report(reports.length);
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        wakeSocket = ws;
      },
      message() {},
      close() {
        wakeSocket = undefined;
      },
    },
  });
  return {
    server,
    reports,
    polls,
    wake: () => wakeSocket?.send(JSON.stringify({ type: "pull_now" })),
  };
}

async function waitFor(condition: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (!condition()) throw new Error("timed out waiting for the loop");
}

describe("runAgentLoop: vulnerability scanning", () => {
  let mock: ReturnType<typeof startScanMock> | undefined;

  afterEach(() => {
    mock?.server.stop(true);
    mock = undefined;
    attestation.clearCachedSession();
  });

  // No OS reads unless a test needs package work: a CI runner's cold apt reads made the first
  // cycle here take over 5 seconds, the same flake `timingDeps` fixed for the wake tests.
  const run = async (
    manager: import("./vulnerability-scan/scan-manager").ScanManager,
    until: () => boolean,
    deps: typeof loopDeps | typeof timingDeps = timingDeps,
  ) => {
    const controller = new AbortController();
    const loopPromise = loop.runAgentLoop({
      ...deps,
      signal: controller.signal,
      scanManager: manager,
    });
    try {
      await waitFor(until);
    } finally {
      controller.abort();
      await expect(loopPromise).rejects.toThrow("agent loop aborted");
    }
  };

  test("reports the installed scanner and an unacknowledged scan, then acknowledges it", async () => {
    const { manager, calls } = fakeScanManager({
      scanner: { name: "trivy", version: "0.75.0" },
      pending: FINISHED_SCAN,
    });
    mock = startScanMock({
      poll: () =>
        Response.json({ version: "v1", packages: [], settings: {} }, { headers: { etag: '"v1"' } }),
      report: () => Response.json({ acknowledged: true }),
    });

    await run(manager, () => calls.acknowledged.length > 0);

    expect(mock.reports[0]?.scanner).toEqual({ name: "trivy", version: "0.75.0" });
    expect(mock.reports[0]?.vulnerabilityScan).toEqual(FINISHED_SCAN);
    expect(calls.acknowledged).toEqual(["scan-1"]);
  }, 15_000);

  test("a report the control plane rejects is not acknowledged, and the scan goes out again", async () => {
    const { manager, calls } = fakeScanManager({ pending: FINISHED_SCAN });
    mock = startScanMock({
      poll: () =>
        Response.json({ version: "v1", packages: [], settings: {} }, { headers: { etag: '"v1"' } }),
      report: (call) =>
        call === 1 ? new Response("boom", { status: 500 }) : Response.json({ acknowledged: true }),
    });

    await run(manager, () => calls.acknowledged.length > 0);

    expect(mock.reports.length).toBeGreaterThanOrEqual(2);
    // The same result, with the same id, on the retry. The control plane drops a repeat.
    expect(mock.reports[0]?.vulnerabilityScan).toEqual(FINISHED_SCAN);
    expect(mock.reports[1]?.vulnerabilityScan).toEqual(FINISHED_SCAN);
    expect(calls.acknowledged).toEqual(["scan-1"]);
  }, 15_000);

  for (const [label, packageName, expected] of [
    ["prepares cargo-auditable before a cargo install", "cargo:ripgrep", 1],
    ["leaves cargo-auditable alone for any other install", "npm:prettier", 0],
  ] as const) {
    test(label, async () => {
      const { manager, calls } = fakeScanManager({});
      mock = startScanMock({
        poll: (call) =>
          Response.json(
            {
              version: "v1",
              packages: [],
              settings: {},
              pendingActions:
                call === 1 ? [{ id: "a1", op: "install", packageName, versionPin: null }] : [],
            },
            { headers: { etag: `"${call}"` } },
          ),
        report: () => Response.json({ acknowledged: true }),
      });

      // Package work needs the Linux parts on.
      await run(manager, () => (mock?.reports.length ?? 0) > 0, loopDeps);

      expect(calls.cargoPrepared).toBe(expected);
      // The action ran and was reported either way. Here it fails: no runuser on this device.
      const results = mock.reports[0]?.actionResults as Array<{ id: string }> | undefined;
      expect(results?.[0]?.id).toBe("a1");
    }, 15_000);
  }

  test("leaves both fields out when there is no scanner and no result", async () => {
    const { manager, calls } = fakeScanManager({});
    mock = startScanMock({
      poll: () =>
        Response.json({ version: "v1", packages: [], settings: {} }, { headers: { etag: '"v1"' } }),
      report: () => Response.json({ acknowledged: true }),
    });

    await run(manager, () => (mock?.reports.length ?? 0) > 0 && calls.ticks > 0);

    expect(mock.reports[0]).not.toHaveProperty("scanner");
    expect(mock.reports[0]).not.toHaveProperty("vulnerabilityScan");
    expect(calls.acknowledged).toEqual([]);
  }, 15_000);

  test("keeps the last 200's settings across a 304, and a new 200 replaces them", async () => {
    const { manager, calls } = fakeScanManager({});
    mock = startScanMock({
      poll: (call, ifNoneMatch) => {
        // 1: first poll, a 200 carrying the scan settings.
        if (call === 1) {
          return Response.json(
            { version: "v1", packages: [], settings: SCAN_SETTINGS, scanRequest: SCAN_REQUEST },
            { headers: { etag: '"a"' } },
          );
        }
        // 2: nothing changed, a 304 with no body.
        if (call === 2) {
          return ifNoneMatch === '"a"'
            ? new Response(null, { status: 304, headers: { etag: '"a"' } })
            : new Response("the agent did not send the ETag back", { status: 500 });
        }
        // 3: changed, and the key is gone: scanning is off.
        return Response.json(
          { version: "v2", packages: [], settings: {} },
          { headers: { etag: '"b"' } },
        );
      },
      report: () => Response.json({ acknowledged: true }),
    });

    const controller = new AbortController();
    const loopPromise = loop.runAgentLoop({
      ...timingDeps,
      signal: controller.signal,
      scanManager: manager,
    });
    try {
      await waitFor(() => (mock?.polls.length ?? 0) >= 1 && (mock?.reports.length ?? 0) >= 1);
      for (const target of [2, 3]) {
        // Cut the 30 second sleep short, as the wake fast path does.
        for (let i = 0; i < 100 && (mock?.polls.length ?? 0) < target; i += 1) {
          mock?.wake();
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        await waitFor(() => (mock?.reports.length ?? 0) >= target);
      }
    } finally {
      controller.abort();
      await expect(loopPromise).rejects.toThrow("agent loop aborted");
    }

    // Handed over on the two 200s only, never on the 304.
    expect(calls.setSettings).toEqual([SCAN_SETTINGS, {}]);
    // The same for a person's scan request: kept across the 304, gone when a 200 drops it.
    expect(calls.setScanRequest).toEqual([SCAN_REQUEST, undefined]);
    // But evaluated every cycle, 304 or not, so a scan due between polls still starts.
    expect(calls.ticks).toBeGreaterThanOrEqual(3);
    expect(mock.polls.map((p) => p.ifNoneMatch).slice(0, 3)).toEqual([null, '"a"', '"a"']);
  }, 20_000);
});

// `AGENT_VERSION` is read from `process.env.AGENT_VERSION` at module-evaluation time (see
// poll-report-loop.ts's doc comment), so each case needs its own fresh dynamic import *after*
// setting the env var — same pattern as config.test.ts. Distinct `?case=` cache-busters force
// a fresh module instance per test rather than reusing the plain `./poll-report-loop` instance
// the shared `beforeAll` above already cached for the `runAgentLoop` tests — those two never
// interact, since mutating `process.env` here doesn't retroactively change an already-evaluated
// module's already-frozen constants.
describe("AGENT_VERSION", () => {
  test("falls back to a dev placeholder when --env didn't inline a real one", async () => {
    process.env.CONTROL_PLANE_URL = "https://control-plane.example.test";
    process.env.AGENT_VERSION = undefined;
    // @ts-expect-error — the `?case=` query string is a cache-buster (forces a fresh
    // module instance instead of Bun's cached first import); not a resolvable specifier.
    const { AGENT_VERSION } = await import("./poll-report-loop?case=fallback");
    expect(AGENT_VERSION).toBe("0.0.0-dev");
  });

  test("reports the real value once AGENT_VERSION is set (simulating a bun build --env-inlined binary)", async () => {
    process.env.CONTROL_PLANE_URL = "https://control-plane.example.test";
    process.env.AGENT_VERSION = "1.4.2";
    try {
      // @ts-expect-error — see the fallback-case test above for why this isn't a typo.
      const { AGENT_VERSION } = await import("./poll-report-loop?case=injected");
      expect(AGENT_VERSION).toBe("1.4.2");
    } finally {
      process.env.AGENT_VERSION = undefined;
    }
  });
});

for (const acknowledged of [true, false]) {
  test(`updated worker confirms startup only after successful authenticated report (${acknowledged})`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-checkin-"));
    const updater = new AgentUpdater(join(dir, "agent"));
    writeFileSync(
      updater.journal,
      JSON.stringify({
        release: { version: loop.AGENT_VERSION, releaseId: "test-release", artifacts: {} },
        oldVersion: "old",
        phase: "starting",
        notBefore: 0,
        observations: [],
      }),
    );
    const controller = new AbortController();
    let reported: import("@cloudable/contracts").AgentReportRequest | undefined;
    let authorization: string | null = null;
    const server = Bun.serve({
      port,
      async fetch(req, srv) {
        const path = new URL(req.url).pathname;
        if (path.endsWith("/wake")) {
          if (srv.upgrade(req)) return;
          return new Response(null, { status: 400 });
        }
        if (path.endsWith("/attest"))
          return Response.json({
            bearerToken: "checkin-token",
            expiresAt: new Date(Date.now() + 900000).toISOString(),
            orgId: "org",
            deviceId: "device",
          });
        if (path.endsWith("/poll"))
          return Response.json({ version: "v1", packages: [], settings: {}, pendingActions: [] });
        if (path.endsWith("/report")) {
          reported = (await req.json()) as import("@cloudable/contracts").AgentReportRequest;
          authorization = req.headers.get("authorization");
          controller.abort();
          return Response.json(acknowledged ? { acknowledged: true } : { error: "unavailable" }, {
            status: acknowledged ? 200 : 503,
          });
        }
        return new Response(null, { status: 404 });
      },
      websocket: { message() {} },
    });
    attestation.clearCachedSession();
    try {
      await expect(
        loop.runAgentLoop({
          ...loopDeps,
          signal: controller.signal,
          updater,
          scanManager: fakeScanManager({}).manager,
        }),
      ).rejects.toThrow("agent loop aborted");
      expect(authorization as string | null).toBe("Bearer checkin-token");
      expect(reported?.agentVersion).toBe(loop.AGENT_VERSION);
      expect(reported?.agentUpdate?.status).toBe("starting");
      expect(updater.report(loop.AGENT_VERSION).status).toBe(
        acknowledged ? "succeeded" : "starting",
      );
    } finally {
      controller.abort();
      server.stop(true);
      attestation.clearCachedSession();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("on a Mac: posture and inventory go out, Homebrew actions run, nothing else does", async () => {
  const controller = new AbortController();
  let reported: import("@cloudable/contracts").AgentReportRequest | undefined;
  const brewRan: string[] = [];
  const server = Bun.serve({
    port,
    async fetch(req, srv) {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/wake")) {
        if (srv.upgrade(req)) return;
        return new Response(null, { status: 400 });
      }
      if (path.endsWith("/attest"))
        return Response.json({
          bearerToken: "mac-token",
          expiresAt: new Date(Date.now() + 900000).toISOString(),
          orgId: "org",
          deviceId: "device",
        });
      if (path.endsWith("/poll"))
        return Response.json({
          version: "v1",
          packages: ["jq", "mac:com.google.Chrome", "brew:jq"],
          settings: { vulnerabilityScan: { enabled: true } },
          // A Mac is sent only brew: actions. Any other is closed, not run.
          pendingActions: [
            { id: "a1", op: "install", packageName: "jq", versionPin: null },
            { id: "a2", op: "install", packageName: "brew:hello", versionPin: null },
          ],
        });
      if (path.endsWith("/report")) {
        reported = (await req.json()) as import("@cloudable/contracts").AgentReportRequest;
        controller.abort();
        return Response.json({ acknowledged: true });
      }
      return new Response(null, { status: 404 });
    },
    websocket: { message() {} },
  });
  attestation.clearCachedSession();
  const posture = {
    collectedAt: "2026-12-08T00:00:00.000Z",
    platform: "darwin" as const,
    osName: "macOS",
    osVersion: "27.2.1",
    diskEncrypted: true,
    firewallEnabled: true,
    pendingUpdates: 0,
    pendingSecurityUpdates: 0,
    autoUpdatesEnabled: true,
    sipEnabled: true,
    gatekeeperEnabled: true,
    screenLockEnabled: null,
    serialNumber: "S",
    model: "M",
  };
  try {
    await expect(
      loop.runAgentLoop({
        signal: controller.signal,
        platform: agentPlatformFor("darwin"),
        readPosture: Object.assign(async () => posture, { invalidateUpdates() {} }),
        // A fake Homebrew: no test touches the real one.
        brewPackages: {
          apply: async () => {
            throw new Error("not used");
          },
          applyAll: async (actions) => {
            brewRan.push(...actions.map((action) => action.packageName));
            return actions.map((action) => ({
              id: action.id,
              outcome: "succeeded" as const,
              installedVersion: "2.12.2",
              osUser: "runner",
            }));
          },
          availableVersions: (allowed) =>
            allowed.includes("brew:jq") ? { "brew:jq": "1.8.1" } : {},
          invalidateOutdated: () => {},
          settled: async () => undefined,
        },
        readMacInventory: async () => ({
          installed: new Map<string, string | undefined>([
            ["brew:jq", "1.7.1"],
            ["brew:oniguruma", "6.9.10"],
            ["mac:com.apple.Safari", "27.2"],
            ["mac:com.google.Chrome", "138.0.7204.101"],
          ]),
          manual: ["brew:jq", "mac:com.apple.Safari", "mac:com.google.Chrome"],
          appCopies: [
            {
              bundleId: "com.google.Chrome",
              copies: [
                { path: "/Applications/Google Chrome 2.app", version: "120.0" },
                { path: "/Applications/Google Chrome.app", version: "138.0.7204.101" },
              ],
            },
          ],
        }),
      }),
    ).rejects.toThrow("agent loop aborted");
    // The inventory's app copies ride along with the posture.
    expect(reported?.posture).toEqual({
      ...posture,
      appCopies: [
        {
          bundleId: "com.google.Chrome",
          copies: [
            { path: "/Applications/Google Chrome 2.app", version: "120.0" },
            { path: "/Applications/Google Chrome.app", version: "138.0.7204.101" },
          ],
        },
      ],
    });
    expect(reported?.installedPackages).toEqual([
      "brew:jq",
      "brew:oniguruma",
      "mac:com.apple.Safari",
      "mac:com.google.Chrome",
    ]);
    expect(reported?.inventoryReported).toBe(true);
    expect(reported?.manuallyInstalledPackages).toEqual([
      "brew:jq",
      "mac:com.apple.Safari",
      "mac:com.google.Chrome",
    ]);
    // Versions for the allowed names only.
    expect(reported?.declaredPackageVersions).toEqual({
      "brew:jq": "1.7.1",
      "mac:com.google.Chrome": "138.0.7204.101",
    });
    expect(reported?.openPorts).toEqual([]);
    expect(brewRan).toEqual(["brew:hello"]);
    expect(reported?.actionResults).toEqual([
      {
        id: "a1",
        outcome: "failed",
        detail: "this Mac runs only Homebrew (brew:) package actions",
      },
      { id: "a2", outcome: "succeeded", installedVersion: "2.12.2", osUser: "runner" },
    ]);
    // What Homebrew offers, for Ensure latest version.
    expect(reported?.availablePackageVersions).toEqual({ "brew:jq": "1.8.1" });
    expect(reported?.volumeUsage).toBeUndefined();
    expect(reported?.hardeningBaseline).toBeUndefined();
    expect(reported?.scanner).toBeUndefined();
    expect(reported?.aptSources).toBeUndefined();
  } finally {
    controller.abort();
    server.stop(true);
    attestation.clearCachedSession();
  }
});
