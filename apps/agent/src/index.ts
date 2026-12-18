import { agentPlatformFor } from "./platform";

// `cloudable-agent version`: print the build's version (its short commit) and exit.
if (process.argv[2] === "version") {
  console.log(process.env.AGENT_VERSION ?? "0.0.0-dev");
  process.exit(0);
}

// `cloudable-agent enroll --url <control plane> --token <cet_…>`: on a Mac installed from the
// package, write the agent's env file and start it. Run as root. See `enroll.ts`.
if (process.argv[2] === "enroll") {
  const { runEnrollCommand } = await import("./enroll");
  process.exit(await runEnrollCommand(process.argv.slice(3)));
}

// `cloudable-agent posture`: read this device's posture once, print it as JSON, exit. Read-only,
// needs no control plane and no env file, and changes nothing. For checking what the agent sees
// on a device, e.g. a Mac before enrolling it.
if (process.argv.slice(2).includes("posture")) {
  const { cachedPosture, postureCollectorFor } = await import("./posture/collector");
  const posture = await cachedPosture(postureCollectorFor(process.platform), {
    // Wait for the slow pending-updates read too: this runs once, by hand.
    updatesWaitMs: 15 * 60 * 1000,
  })();
  console.log(JSON.stringify(posture ?? null, null, 2));
  process.exit(0);
}

// `cloudable-agent inventory`: on a Mac, read its apps and Homebrew packages once, print them as
// JSON, exit. Read-only, like `posture`. As a normal user, Homebrew is read only when that user
// owns it.
if (process.argv.slice(2).includes("inventory")) {
  const { macInventoryReader } = await import("./mac-inventory");
  const inventory = process.platform === "darwin" ? await macInventoryReader()() : null;
  console.log(
    JSON.stringify(
      inventory
        ? {
            installed: Object.fromEntries(inventory.installed),
            manual: inventory.manual,
            appCopies: inventory.appCopies ?? [],
          }
        : null,
      null,
      2,
    ),
  );
  process.exit(0);
}

// `cloudable-agent vulnerabilities`: on a Mac, run the vulnerability scan once (`brew vulns`, as
// Homebrew's owner), print the result as JSON, exit. Read-only, like `posture`: it installs,
// updates and upgrades nothing. Needs network to OSV.dev and takes a minute or two.
if (process.argv.slice(2).includes("vulnerabilities")) {
  const { runBrewVulnsScan } = await import("./vulnerability-scan/brew-scan");
  const { findHomebrew } = await import("./mac-inventory");
  const { bunScanProcessRunner } = await import("./vulnerability-scan/scan-process");
  const { proxyEnvFrom } = await import("./vulnerability-scan/scan-manager");
  const { SCAN_TIMEOUT_MINUTES } = await import("@cloudable/contracts");
  const result =
    process.platform === "darwin"
      ? await runBrewVulnsScan({
          homebrew: findHomebrew(),
          runner: bunScanProcessRunner,
          timeoutMs: SCAN_TIMEOUT_MINUTES * 60_000,
          proxyEnv: proxyEnvFrom(process.env),
          log: { warn: (message) => console.error(message) },
        })
      : null;
  console.log(JSON.stringify(result, null, 2));
  process.exit(result?.ok === false ? 1 : 0);
}

if (process.argv.includes("--agent-worker") || process.execPath.endsWith("bun")) {
  await startWorker();
} else {
  // A Mac installed from the package and not enrolled yet waits here, idle. See `enroll.ts`.
  const { waitForEnrollment } = await import("./enroll");
  await waitForEnrollment();
  const { supervise } = await import("./agent-supervisor");
  await supervise();
}

async function startWorker(): Promise<void> {
  // Imported here, not at the top: `config.ts` needs `CONTROL_PLANE_URL`, and the `posture`
  // command above runs without one.
  const { config } = await import("./config");
  const { runAgentLoop } = await import("./poll-report-loop");
  console.log(`cloudable-agent starting, control plane: ${config.controlPlaneUrl}`);

  runAgentLoop().catch((error) => {
    console.error(`agent loop exited unexpectedly: ${String(error)}`);
    process.exit(1);
  });

  // No tunnel daemon on a Mac, so nothing to signal. See `platform.ts`.
  if (!agentPlatformFor(process.platform).tunnelSignal) return;

  // The tunnel-signal listener runs as its own independent long-poll loop, concurrently with
  // the ~30s poll/report cycle above — see tunnel/signal-listener.ts's header comment for why
  // this is a separate channel from `wake`. Still logs rather than acting on a signal: the real
  // reverse-tunnel implementation is the separate `apps/tunnel-daemon` binary (its own
  // persistent outbound connection + PTY session manager, not this process) — this loop's job
  // is just to prove the signal itself reaches the agent — see test/agent-connectivity/.
  const { runTunnelSignalLoop } = await import("./tunnel/signal-listener");
  runTunnelSignalLoop({
    onSessionWaiting: (sessionId) =>
      console.log(`tunnel-signal: session ${sessionId} waiting — connect now`),
    onSessionTerminate: (sessionId) => console.log(`tunnel-signal: session ${sessionId} terminate`),
  }).catch((error) => {
    console.error(`tunnel signal loop exited unexpectedly: ${String(error)}`);
    process.exit(1);
  });
}
