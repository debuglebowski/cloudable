import type { AgentRelease, PendingPackageAction } from "@cloudable/contracts";
import type { AptRepositoryConfig, PackageActionResult } from "@cloudable/contracts";
import { listRunningAccessMethods } from "./access-methods";
import { AgentUpdater, UPDATE_EXIT } from "./agent-update";
import {
  applyPackageActions,
  availablePackageVersions,
  cachedAvailableUserVersions,
  declaredPackageVersions,
  hasApt,
  userPackageVersions,
} from "./apply-packages";
import {
  applyAptRepositories,
  aptRepositoriesFrom,
  readAptRepositoryIds,
  readAptSources,
} from "./apt-repositories";
import { AttestationRejectedError, attest, clearCachedSession } from "./attestation";
import { DEFAULT_BACKOFF, fullJitterBackoffMs } from "./backoff";
import { type BrewPackages, createBrewPackages, isBrewAction } from "./brew-package-actions";
import { config } from "./config";
import { cachedUserPackages } from "./global-tools";
import { readHardeningBaseline } from "./hardening-baseline";
import { ApiError } from "./http-client";
import { listInstalledPackages, listManuallyInstalledPackages } from "./installed-packages";
import { type CachedMacInventory, cachedMacInventory, macPackageVersions } from "./mac-inventory";

/** npm/pipx/cargo/Nix packages and versions, asked for at most every five minutes. See `global-tools.ts`. */
const listUserPackagesCached = cachedUserPackages();
/** What a read-only OS reports for npm/pipx/cargo/Nix: nothing. See `platform.ts`. */
const NO_USER_PACKAGES = new Map<string, string | undefined>();
/** What the npm/pipx/cargo/Nix registries offer, asked for at most hourly, in the background. */
const availableUserVersions = cachedAvailableUserVersions();

/** The org's nixpkgs snapshot from the poll's `settings.nix`, when one is set. */
export function nixSnapshotFrom(
  settings: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  const nix = settings?.nix;
  if (!nix || typeof nix !== "object") return undefined;
  const snapshot = (nix as { snapshot?: unknown }).snapshot;
  return typeof snapshot === "string" ? snapshot : undefined;
}
import { listOpenPorts } from "./open-ports";
import { type AgentPlatform, agentPlatformFor } from "./platform";
import { type CachedPosture, cachedPosture, postureCollectorFor } from "./posture/collector";
import { TunnelDaemonUpdater, findTunnelDaemon } from "./tunnel-daemon-update";
import { readAllVolumeUsage } from "./volume-usage";
import { createBrewScanManager } from "./vulnerability-scan/brew-scan-manager";
import { type ScanManager, createScanManager } from "./vulnerability-scan/scan-manager";
import { httpDownloader } from "./vulnerability-scan/scanner-install";
import { connectWake } from "./wake";
import type { AgentReportRequest, AgentReportResponse, DesiredStateResponse } from "./wire-types";

/**
 * The agent's own build version, reported as part of observed state.
 * `bun build`'s `--env 'AGENT_VERSION*'` flag (see package.json's
 * `build`/`build:arm64` scripts) inlines `process.env.AGENT_VERSION` — the
 * short commit the binary was built from (`GIT_COMMIT` from CI, else
 * `git rev-parse`; `package.json`'s version was never bumped, so every build
 * reported `0.0.0`) — as a literal into the compiled binary, so a released
 * binary reports which commit it is with nothing alongside it to read at
 * runtime. `bun run dev` never sets that env var, so the fallback
 * below is also the honest answer for local development.
 */
export const AGENT_VERSION = process.env.AGENT_VERSION ?? "0.0.0-dev";

const POLL_INTERVAL_MS = 30_000;

/**
 * Resolves after `ms`, or immediately if `pullNow()` is called first — the
 * mechanism the wake fast path (`wake.ts`) short-circuits onto instead of
 * this loop waiting out the rest of its interval or backoff. Only one wait
 * is ever pending at a time in this loop, so a single pending slot is
 * enough — a `pullNow()` with nothing pending (no sleep in progress, e.g.
 * mid-poll) is simply a no-op: there's nothing to cut short yet, and the
 * next sleep call will run to completion normally, which is fine since the
 * loop was already about to poll anyway.
 *
 * `signal`, when given, is also wired into *every* `wait()` call (not a
 * single listener attached once outside): each call checks `signal.aborted`
 * up front and attaches its own listener, so an abort that lands mid-cycle
 * (during `attest`/`poll`/`report`, with nothing pending yet) still resolves
 * the very next `wait()` immediately instead of only cutting short a wait
 * that happened to already be in progress.
 */
function makeWaker(signal?: AbortSignal): {
  wait: (ms: number) => Promise<void>;
  pullNow: () => void;
} {
  let pending: (() => void) | undefined;
  return {
    wait(ms: number): Promise<void> {
      if (signal?.aborted) return Promise.resolve();
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pending = undefined;
          resolve();
        }, ms);
        const onAbort = (): void => pending?.();
        signal?.addEventListener("abort", onAbort, { once: true });
        pending = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          pending = undefined;
          resolve();
        };
      });
    },
    pullNow(): void {
      pending?.();
    },
  };
}

interface PollResult {
  readonly changed: boolean;
  readonly etag: string | null;
  readonly desiredState?: DesiredStateResponse;
}

/**
 * `GET /poll` with `If-None-Match`, handled directly with `fetch` rather
 * than `apiRequest` — a 304 is not JSON, and `apiRequest` always tries to
 * parse a body. `res.ok` is false for 304 too, so it's special-cased before
 * falling into the generic error path.
 */
async function pollDesiredState(
  bearerToken: string,
  previousEtag: string | null,
): Promise<PollResult> {
  const headers: Record<string, string> = { authorization: `Bearer ${bearerToken}` };
  if (previousEtag) headers["if-none-match"] = previousEtag;

  const res = await fetch(`${config.controlPlaneUrl}/api/v1/agent/poll`, { headers });
  if (res.status === 304) {
    return { changed: false, etag: previousEtag };
  }
  if (!res.ok) {
    throw new ApiError(res.status, await res.json().catch(() => undefined));
  }
  const desiredState = (await res.json()) as DesiredStateResponse;
  return { changed: true, etag: res.headers.get("etag"), desiredState };
}

async function reportObservedState(
  bearerToken: string,
  report: AgentReportRequest,
): Promise<AgentReportResponse> {
  const res = await fetch(`${config.controlPlaneUrl}/api/v1/agent/report`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${bearerToken}` },
    body: JSON.stringify(report),
  });
  if (!res.ok) {
    throw new ApiError(res.status, await res.json().catch(() => undefined));
  }
  const response = (await res.json()) as AgentReportResponse;
  if (response.acknowledged !== true) throw new Error("report was not acknowledged");
  return response;
}

/**
 * The control agent's main loop: attest, poll desired state, reconcile
 * locally, report observed state, sleep ~30s, repeat. On
 * any failure it backs off with full jitter (see `backoff.ts`) instead of
 * retrying immediately or on a fixed schedule — that's the invariant that
 * keeps a fleet-wide control-plane outage from ending in a synchronised
 * thundering herd.
 *
 * Runs forever; `signal` is the only way out (used by tests).
 */
export async function runAgentLoop(
  options: {
    signal?: AbortSignal;
    /** Replaced by tests. The real one downloads from the control plane and runs the scanner. */
    scanManager?: ScanManager;
    updater?: AgentUpdater;
    /** Replaced by tests. Null: never touch the tunnel daemon. */
    daemonUpdater?: TunnelDaemonUpdater | null;
    /**
     * Security posture, read at most every few minutes; pending updates every few hours, in the
     * background. Replaced by tests, so a loop test never runs the OS's real commands.
     */
    readPosture?: CachedPosture;
    /** What runs on this OS. Defaults to the real one. See `platform.ts`. */
    platform?: AgentPlatform;
    /** A Mac's apps and Homebrew, read at most hourly. Replaced by tests. */
    readMacInventory?: CachedMacInventory;
    /** Homebrew package actions on a Mac. Replaced by tests, so none touch real Homebrew. */
    brewPackages?: BrewPackages;
  } = {},
): Promise<never> {
  const platform = options.platform ?? agentPlatformFor(process.platform);
  const readPosture = options.readPosture ?? cachedPosture(postureCollectorFor(process.platform));
  const readMacInventory: CachedMacInventory =
    options.readMacInventory ?? (platform.macInventory ? cachedMacInventory() : async () => null);
  const brewPackages =
    options.brewPackages ?? (platform.brewPackages ? createBrewPackages() : undefined);
  // Vulnerability scanning. It remembers the org's scan settings from the last poll that sent
  // them, so a 304 (no body) does not make it forget them, and it does its slow work in the
  // background so a scan never holds up this loop. See `vulnerability-scan/scan-manager.ts`.
  // A Mac scans with the owner's own `brew vulns` and installs nothing: see `platform.ts`.
  const scanManager =
    options.scanManager ??
    (platform.vulnerabilityScan === "trivy"
      ? createScanManager({ download: httpDownloader(config.controlPlaneUrl) })
      : createBrewScanManager());
  const updater =
    options.updater ??
    (process.argv.includes("--agent-worker") ? new AgentUpdater(process.execPath) : undefined);
  // The tunnel daemon of this agent's release, installed by this agent once it runs that
  // release (`tunnel-daemon-update.ts`). Only under the supervisor, like the agent's own
  // update, and only where there is a daemon: Linux, with the binary next to the agent.
  const daemonPath =
    updater && platform.tunnelSignal ? findTunnelDaemon(process.execPath) : undefined;
  const daemonUpdater =
    options.daemonUpdater !== undefined
      ? options.daemonUpdater
      : daemonPath
        ? new TunnelDaemonUpdater({ daemonPath })
        : null;
  let agentRelease: AgentRelease | undefined;
  let attempt = 0;
  let lastEtag: string | null = null;
  // Held across iterations because a 304 carries no body: the allowed list is
  // only resent when it changes, and the report needs it every time.
  let allowedPackages: readonly string[] = [];
  let nixSnapshot: string | undefined;
  // The org's approved apt repositories, applied on every fresh poll and, while there are
  // any, every cycle: another program can add the same source later (Defender's installer
  // does), and the agent must then drop its own copy before apt stops working. Writing only
  // what differs makes a cycle with no change cost a few file reads. A failed
  // `apt-get update` is run again on the next fresh poll, even if no file changes.
  let aptRepositories: AptRepositoryConfig[] = [];
  let aptRepositoriesDue = false;
  let aptUpdateFailed = false;
  let pendingActions: PendingPackageAction[] = [];
  const waker = makeWaker(options.signal);

  // Optional fast path: wakes this loop's sleep the instant the control plane has
  // fresh desired state, instead of it always waiting out the full interval/backoff. Purely an
  // optimization — `getBearerToken` re-attesting on every (re)connect, and this loop polling on
  // a plain timer regardless, means a wake that never connects (or never arrives) changes
  // nothing but latency.
  //
  // Built via `URL`, not a `.replace(/^http/, "ws")` string hack — that regex is an unanchored,
  // case-sensitive 4-char prefix match, so it silently mangles a scheme-less host (matches
  // "http" inside a hostname, not just the protocol) or leaves a differently-cased scheme
  // untouched, either of which hands `connectWake` an invalid URL.
  const wakeUrl = new URL("/api/v1/agent/wake", config.controlPlaneUrl);
  wakeUrl.protocol = wakeUrl.protocol === "https:" ? "wss:" : "ws:";

  const wake = connectWake(
    wakeUrl.toString(),
    () => attest().then((session) => session.bearerToken),
    () => waker.pullNow(),
  );

  try {
    for (;;) {
      if (options.signal?.aborted) {
        throw new Error("agent loop aborted");
      }

      try {
        const session = await attest();

        const poll = await pollDesiredState(session.bearerToken, lastEtag);
        let actionResults: PackageActionResult[] = [];
        if (poll.changed) {
          lastEtag = poll.etag;
          agentRelease = poll.desiredState?.agentRelease;
          console.log(
            `poll: desired state changed (version=${poll.desiredState?.version ?? "unknown"})`,
          );

          pendingActions.push(...(poll.desiredState?.pendingActions ?? []));
          allowedPackages = poll.desiredState?.packages ?? allowedPackages;
          // Only a 200 carries settings, and a 200 always carries all of them: a missing
          // vulnerabilityScan key means scanning is off, not "unchanged".
          scanManager.setSettings(poll.desiredState?.settings);
          // A person's "scan now". Absent means none pending.
          scanManager.setScanRequest(poll.desiredState?.scanRequest);
          nixSnapshot = nixSnapshotFrom(poll.desiredState?.settings);
          // Absent means none: every cloudable-* apt file is removed.
          aptRepositories = aptRepositoriesFrom(poll.desiredState?.settings);
          aptRepositoriesDue = true;
        }

        // No apt, no package work where the OS is read-only (macOS). See `platform.ts`.
        const aptPresent = platform.packages && (await hasApt());
        // Before the package actions, so a package from a just-approved repository
        // can install in the same cycle.
        if (aptRepositoriesDue || aptRepositories.length > 0) {
          const fresh = aptRepositoriesDue;
          aptRepositoriesDue = false;
          if (aptPresent) {
            try {
              const applied = await applyAptRepositories(aptRepositories, {
                forceUpdate: aptUpdateFailed && fresh,
              });
              // A cycle that changed nothing ran no update, so it says nothing about the last one.
              if (fresh || applied.changed > 0) aptUpdateFailed = applied.updateFailed;
              if (applied.changed > 0) {
                console.log(`poll: apt repositories changed ${applied.changed} file(s)`);
              }
            } catch (error) {
              // Not fatal: the report still goes out, and the next fresh poll tries again.
              console.error(`poll: applying apt repositories failed: ${String(error)}`);
              aptUpdateFailed = true;
            }
          }
        }

        // A candidate must confirm its check-in before starting a potentially long package
        // operation. Otherwise the startup watchdog could interrupt dpkg mid-install.
        if (brewPackages && pendingActions.length > 0) {
          if (updater?.read()?.phase !== "starting") {
            // A Mac runs Homebrew actions, as Homebrew's owner, and nothing else. The control
            // plane sends a Mac no other kind. If one arrives, it is closed as failed rather
            // than left hanging, and nothing changes.
            const brew = pendingActions.filter(isBrewAction);
            const other = pendingActions.filter((action) => !isBrewAction(action));
            pendingActions = [];
            if (brew.length > 0) console.log(`poll: applying ${brew.length} Homebrew action(s)`);
            actionResults = [
              ...other.map((action) => ({
                id: action.id,
                outcome: "failed" as const,
                detail: "this Mac runs only Homebrew (brew:) package actions",
              })),
              ...(await brewPackages.applyAll(brew)),
            ];
            if (brew.length > 0) {
              // The report below should show what the actions just did.
              readMacInventory.invalidate?.();
              brewPackages.invalidateOutdated();
            }
          }
        } else if (!platform.packages && pendingActions.length > 0) {
          // The control plane sends a device without package managers no package work. If
          // some arrives, it is closed as failed rather than left hanging.
          actionResults = pendingActions.map((action) => ({
            id: action.id,
            outcome: "failed" as const,
            detail: "this device is read-only: the agent runs no package actions on it",
          }));
          pendingActions = [];
        } else if (pendingActions.length > 0 && updater?.read()?.phase !== "starting") {
          console.log(`poll: applying ${pendingActions.length} package action(s)`);
          // cargo-auditable before a cargo build, so the tool it installs can be scanned.
          if (
            pendingActions.some((a) => a.op === "install" && a.packageName.startsWith("cargo:"))
          ) {
            await scanManager.prepareCargoInstall();
          }
          actionResults = await applyPackageActions(pendingActions);
          pendingActions = [];
          // The inventory below should show what the actions just did, not a cached
          // answer from before them.
          listUserPackagesCached.invalidate();
          // A package action can install a pending update, so count them again.
          readPosture.invalidateUpdates();
        }

        // Starts a scan or a scanner install in the background if one is due. Returns at once.
        scanManager.tick();

        // Real observed state: `installedPackages`, `openPorts`, and `configState`
        // are all real scans now — `installed-packages.ts`/`open-ports.ts`/
        // `access-methods.ts` — not hardcoded placeholders. The three scans have
        // no data dependency on each other, so they run concurrently rather than
        // one after another.
        const [
          aptPackages,
          userPackages,
          manuallyInstalledPackages,
          openPorts,
          runningAccessMethods,
          packageVersions,
          repoVersions,
          posture,
          macInventory,
        ] = await Promise.all([
          platform.packages ? listInstalledPackages() : Promise.resolve([]),
          platform.packages ? listUserPackagesCached() : Promise.resolve(NO_USER_PACKAGES),
          platform.packages ? listManuallyInstalledPackages() : Promise.resolve(null),
          platform.procScans ? listOpenPorts() : Promise.resolve([]),
          platform.procScans ? listRunningAccessMethods() : Promise.resolve([]),
          // Only the allowed set — versions exist to check pins, and only
          // declared entries carry pins.
          platform.packages ? declaredPackageVersions(allowedPackages) : Promise.resolve({}),
          // What the repository offers for the same set, so the control plane can
          // update an *Ensure latest version* package. Read from existing lists.
          platform.packages ? availablePackageVersions(allowedPackages) : Promise.resolve({}),
          // Never throws; undefined where this OS has no collector.
          readPosture(),
          // Never throws; null off a Mac, or when /Applications could not be read.
          platform.macInventory ? readMacInventory() : Promise.resolve(null),
        ]);
        // One inventory: apt names bare, other managers' packages as `<manager>:<name>`.
        // On a Mac, its apps and Homebrew packages (`mac:`, `brew:`).
        const installedPackages = macInventory
          ? [...macInventory.installed.keys()]
          : [...aptPackages, ...[...userPackages.keys()].sort()];
        const allPackageVersions = {
          ...packageVersions,
          ...userPackageVersions(allowedPackages, userPackages),
          ...(macInventory ? macPackageVersions(allowedPackages, macInventory) : {}),
        };
        const manualPackages = macInventory ? macInventory.manual : manuallyInstalledPackages;
        const allRepoVersions = {
          ...repoVersions,
          ...(platform.packages ? availableUserVersions(allowedPackages, nixSnapshot) : {}),
          // On a Mac: what Homebrew offers, for *Ensure latest version*. Never waits.
          ...(brewPackages ? brewPackages.availableVersions(allowedPackages, macInventory) : {}),
        };
        // Synchronous and cheap (two statfs calls), so it stays out of the Promise.all.
        const volumeUsage = platform.volumeUsage ? readAllVolumeUsage() : {};
        const hardeningBaseline = platform.hardeningBaseline ? readHardeningBaseline() : undefined;
        const installedScanner = scanManager.installedScanner();
        const scanTools = scanManager.installedScanTools();
        const vulnerabilityScan = scanManager.pendingReport();
        // Synchronous file reads. Absent where there is no apt.
        const aptSources = aptPresent ? readAptSources() : undefined;
        const aptRepositoryIds = aptPresent ? readAptRepositoryIds() : undefined;
        const ownUpdate = updater?.report(AGENT_VERSION);
        const daemonObservations = daemonUpdater?.observations() ?? [];
        // One list for both: the control plane records each as `device.agent_update`, the
        // daemon's with `component: "tunnel_daemon"`.
        const agentUpdate =
          ownUpdate && daemonObservations.length > 0
            ? {
                ...ownUpdate,
                observations: [...ownUpdate.observations, ...daemonObservations].slice(0, 16),
              }
            : ownUpdate;
        await reportObservedState(session.bearerToken, {
          ...(agentUpdate ? { agentUpdate } : {}),
          agentVersion: AGENT_VERSION,
          observedAt: new Date().toISOString(),
          installedPackages,
          // A Mac's list is a reading only when this is set. See `AgentReportRequest`.
          ...(macInventory ? { inventoryReported: true } : {}),
          // Omitted when unknown, so the control plane keeps treating every
          // installed package as possibly intended rather than none of them.
          ...(manualPackages ? { manuallyInstalledPackages: manualPackages } : {}),
          ...(Object.keys(allPackageVersions).length > 0
            ? { declaredPackageVersions: allPackageVersions }
            : {}),
          ...(Object.keys(allRepoVersions).length > 0
            ? { availablePackageVersions: allRepoVersions }
            : {}),
          openPorts,
          configState: { runningAccessMethods },
          // Omitted when there is no stamp. The control plane records that as "no baseline".
          ...(hardeningBaseline ? { hardeningBaseline } : {}),
          // Facts only. Which of them fail a check, and what to record, is the control plane's call.
          // On a Mac, the apps found at more than one path ride along with the posture.
          ...(posture
            ? {
                posture:
                  macInventory?.appCopies && posture.platform === "darwin"
                    ? { ...posture, appCopies: macInventory.appCopies }
                    : posture,
              }
            : {}),
          // Every apt source found, and the approved repositories in place. Which sources
          // are allowed is the control plane's call.
          ...(aptSources ? { aptSources } : {}),
          ...(aptRepositoryIds ? { aptRepositories: aptRepositoryIds } : {}),
          // Reported as observed state. What these outcomes mean, and what
          // gets written about them, is the control plane's call (invariant 12).
          ...(actionResults.length > 0 ? { actionResults } : {}),
          // Omitted entirely when unmeasurable rather than sent as zeroes: "we did not
          // look" and "there is nothing there" are different answers, and a snapshot
          // sized from the second one would be a new way of lying about the same thing.
          ...(Object.keys(volumeUsage).length > 0 ? { volumeUsage } : {}),
          // The scanner as it sits on this device, so the control plane can notice when it
          // changes. The agent never says "I installed it": that is the control plane's call.
          ...(installedScanner ? { scanner: installedScanner } : {}),
          // cargo-auditable and vulnix, the same way.
          ...(scanTools.length > 0 ? { scanTools } : {}),
          // A finished scan nobody has acknowledged yet. Sent again next cycle if this report
          // fails, which is safe: the control plane ignores a scan id it has already stored.
          ...(vulnerabilityScan ? { vulnerabilityScan } : {}),
        });
        // Reached only when the report went through. A failed report throws above.
        if (vulnerabilityScan) scanManager.acknowledge(vulnerabilityScan.scanId);

        const reportedIds = agentUpdate?.observations.map((o) => o.id) ?? [];
        updater?.acknowledge(reportedIds, AGENT_VERSION);
        daemonUpdater?.acknowledge(reportedIds);
        if (
          updater &&
          (await updater.prepare(
            agentRelease,
            AGENT_VERSION,
            session.deviceId,
            httpDownloader(config.controlPlaneUrl),
          ))
        )
          process.exit(UPDATE_EXIT);
        // In the background: confirming the new daemon takes up to two minutes, and reports
        // go on meanwhile. Does nothing unless this agent already runs the release.
        daemonUpdater?.kick(agentRelease, AGENT_VERSION, httpDownloader(config.controlPlaneUrl));

        attempt = 0;
        await waker.wait(POLL_INTERVAL_MS);
      } catch (error) {
        if (error instanceof AttestationRejectedError) {
          // Not transient — a bad join token doesn't become good on retry. Still backs off
          // rather than crash-looping, but logs loudly: this needs a human, not a retry.
          console.error(`attestation rejected: ${error.reason} — check MACHINE_TOKEN`);
        } else if (error instanceof ApiError && error.status === 401) {
          console.error("bearer session rejected by control plane — re-attesting next cycle");
          clearCachedSession();
        } else {
          console.error(`poll/report cycle failed: ${String(error)}`);
        }

        const delay = fullJitterBackoffMs(attempt, DEFAULT_BACKOFF);
        attempt += 1;
        console.log(`backing off ${Math.round(delay)}ms before retrying (attempt ${attempt})`);
        await waker.wait(delay);
      }
    }
  } finally {
    wake.close();
  }
}
