// The daemon's real startup path, reached from `index.ts` when the binary is run
// normally (no `--fs-helper`). Split out of `index.ts` so that importing the
// entrypoint does not, by itself, attest and open a tunnel: the same binary
// re-execs itself as the unprivileged file helper (`files-session.ts`), and that
// process has no control-plane credentials at all — `su -` resets the environment,
// so `CONTROL_PLANE_URL` and `MACHINE_TOKEN` are simply gone. Were this module's
// top level still the entrypoint, every file session would spawn a child that
// immediately tried to attest, failed on a missing env var, and exited.
//
// Attest, then hand off to the persistent outbound tunnel connection
// (`connection.ts`) with a real per-session PTY multiplexer
// (`session-manager.ts`) behind it — mirroring `apps/agent/src/index.ts` +
// `poll-report-loop.ts`'s own attest-then-loop-forever structure. Both
// `connection.ts` and `session-manager.ts` were fully built, unit-tested,
// and live-verified independently, but nothing ever actually called
// `runConnectionLoop` from the daemon's real entrypoint before this — the
// compiled binary attested once and then did nothing else, never opening
// the reverse tunnel this daemon is meant to open, so no session could ever attach
// to a device running it.
import { AttestationRejectedError, attest, clearCachedSession } from "./attestation";
import { DEFAULT_BACKOFF, fullJitterBackoffMs } from "./backoff";
import { config } from "./config";
import { runConnectionLoop, tunnelConnectUrl } from "./connection";
import { TunnelHealth, startWatchdog } from "./health";
import { createDefaultSessionManagerDeps, createSessionManager } from "./session-manager";

console.log(`cloudable-tunnel-daemon starting, control plane: ${config.controlPlaneUrl}`);

/**
 * The first attest, retried with backoff on a transient failure. It used to exit on any
 * failure and leave the retry to systemd, five seconds later, every five seconds: through a
 * control plane outage that is every device hammering it in step. A refused credential still
 * exits, below: retrying the same credential cannot help.
 */
async function firstAttest(): ReturnType<typeof attest> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await attest();
    } catch (error) {
      if (error instanceof AttestationRejectedError) throw error;
      const delay = fullJitterBackoffMs(attempt, DEFAULT_BACKOFF);
      console.error(`attest failed: ${String(error)}; retrying in ${Math.round(delay)}ms`);
      await Bun.sleep(delay);
    }
  }
}

firstAttest()
  .then((session) => {
    console.log(`attested as device ${session.deviceId} (org ${session.orgId})`);

    const sessionManager = createSessionManager(
      createDefaultSessionManagerDeps({
        deviceId: session.deviceId,
        // `attest()`, not `currentBearerToken()`. Both read the same cache, but `attest()`
        // refills it when the session is within a minute of expiry, and `currentBearerToken()`
        // hands back whatever is there — expired or not.
        //
        // That difference was a real outage, repeatedly: the bearer lives 15 minutes and was
        // only ever refreshed when the tunnel RECONNECTED, so any connection that stayed up
        // longer than that was carrying a dead token. The first attach after the hour-long
        // public-key cache went cold then fetched the key with it, got a 401, and the
        // rejection took the whole daemon down — every session on the device, not just that
        // attach. A reconnect is not a refresh schedule; the credential has to be acquired
        // where it is used.
        getBearerToken: async () => (await attest()).bearerToken,
        invalidateBearerToken: clearCachedSession,
      }),
    );

    // Never resolves under normal operation (the tunnel stays open, reconnecting
    // with full-jitter backoff on drop — see `connection.ts`'s own doc comment) — this
    // `.then` exists only so a genuinely unexpected rejection (there is currently no
    // `signal` passed here to ever trigger the "aborted" rejection path) still reaches the
    // same `.catch` below instead of becoming an unhandled rejection.
    const health = new TunnelHealth(config.statusPath);
    startWatchdog(health, { onExpired: () => process.exit(1) });

    return runConnectionLoop({
      wsUrl: tunnelConnectUrl(config.controlPlaneUrl),
      sessionManager,
      health,
    });
  })
  .catch((error) => {
    if (error instanceof AttestationRejectedError) {
      console.error(`attestation rejected: ${error.reason} — check MACHINE_TOKEN`);
    } else {
      console.error(`tunnel-daemon startup failed: ${String(error)}`);
    }
    process.exit(1);
  });
