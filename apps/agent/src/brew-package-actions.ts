import { statSync } from "node:fs";
import { userInfo } from "node:os";
import { isValidDeclaredPackageName, parseDeclaredPackageName } from "@cloudable/contracts";
import type { PackageActionResult, PendingPackageAction } from "@cloudable/contracts";
import {
  type HomebrewRunAs,
  type MacInventory,
  findHomebrew,
  homebrewArgv,
  parseBrewNames,
  parseBrewVersions,
} from "./mac-inventory";
import { tail } from "./user-package-actions";
import {
  MIN_HOMEBREW_MAJOR,
  homebrewMajor,
  parseHomebrewVersion,
} from "./vulnerability-scan/brew-scan";
import { proxyEnvFrom } from "./vulnerability-scan/scan-manager";
import {
  type ProcessResult,
  type ScanProcessRunner,
  bunScanProcessRunner,
} from "./vulnerability-scan/scan-process";

/**
 * Installs, updates and removes Homebrew formulae and casks on a Mac: the only software
 * Cloudable changes on a Mac. The Mac counterpart of `apply-packages.ts`, with the same
 * boundaries: it performs actions the control plane handed it, each asked for by a person or
 * required by an approved *Ensure* setting, and decides nothing itself. It reports outcomes,
 * never events (invariant 12).
 *
 * - **As Homebrew's owner.** Homebrew refuses root, and the agent is root under launchd. So
 *   every command runs as the owner of the `brew` program (`sudo -n -H -u #<uid>`), the same
 *   way the inventory and the vulnerability scan run it. The result names that macOS user
 *   (`osUser`), so the record says whose Homebrew changed.
 * - **Not when someone else is at the Mac.** When a macOS user other than Homebrew's owner is
 *   signed in at the console, the action fails (`homebrew_owner_mismatch`). The device has one
 *   owner, a person; installing into another account's Homebrew is not what they asked for.
 * - **Formula or cask.** `brew info --json=v2` for both. What is installed decides; otherwise
 *   the formula when both exist (`docker` is both), else the cask.
 * - **Fresh formulae.** `brew update` before an install or upgrade, at most once an hour.
 *   Every other command runs with auto-update off. *Ensure latest version* reads
 *   `brew outdated` at most hourly, in the background, from Homebrew's lists as they are.
 * - **Never asks.** `NONINTERACTIVE=1`, no terminal, and `SUDO_ASKPASS=/usr/bin/false`. A cask
 *   that installs a `.pkg` or runs an installer needs an administrator's password. Unless the
 *   owner has passwordless sudo it fails at once with `needs_admin_password`, before anything
 *   is downloaded. A `sudo` prompt that still comes up fails the same way instead of waiting.
 * - **Only what was asked.** No cleanup of other versions, no upgrade of dependents, no
 *   autoremove of dependencies after an uninstall. Homebrew may still install or update what
 *   the package itself needs, as apt does.
 * - **No chosen versions.** Homebrew installs only the current version. A pinned action fails;
 *   the control plane refuses one before it gets here.
 * - **Homebrew is the owner's.** Missing, owned by root, or older than 7.0: the action fails
 *   with `homebrew_missing` or `homebrew_too_old`. Cloudable never installs Homebrew: that
 *   needs an administrator's password.
 *
 * Every failure detail starts with a short code (`needs_admin_password: ...`) where there is
 * one, then words. Never throws.
 */

/** One install or upgrade. Formulae without a bottle build from source. */
export const BREW_INSTALL_TIMEOUT_MS = 30 * 60 * 1000;
/** `brew update`: a fetch of Homebrew's formula lists. */
export const BREW_UPDATE_TIMEOUT_MS = 5 * 60 * 1000;
/** How often `brew update` runs at most, before installs and upgrades. */
export const BREW_UPDATE_INTERVAL_MS = 60 * 60 * 1000;
/** How often `brew outdated` is asked at most. */
export const BREW_OUTDATED_INTERVAL_MS = 60 * 60 * 1000;
const QUERY_TIMEOUT_MS = 2 * 60 * 1000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/** Added to `HOMEBREW_ENV` (`mac-inventory.ts`) for anything that changes the Mac. */
export const BREW_ACTION_ENV = [
  "NONINTERACTIVE=1",
  "HOMEBREW_NO_INSTALL_CLEANUP=1",
  "HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK=1",
  "HOMEBREW_NO_AUTOREMOVE=1",
  "SUDO_ASKPASS=/usr/bin/false",
] as const;

/** What `sudo` says when it would need a password and cannot ask for one. */
const NEEDS_PASSWORD =
  /sudo: (a terminal is required|a password is required|no askpass program|no password was provided)|sudo: \d+ incorrect password attempt/i;

/** A cask artifact that runs as root: an installer package or an installer script. */
const ROOT_ARTIFACTS = new Set(["pkg", "installer"]);

export interface BrewDeps {
  readonly findHomebrew: () => HomebrewRunAs | null;
  readonly runner: ScanProcessRunner;
  /** The uid signed in at the console (`/dev/console`'s owner). 0 or null when nobody is. */
  readonly consoleUid: () => number | null;
  readonly proxyEnv: Readonly<Record<string, string>>;
  readonly now: () => number;
}

function readConsoleUid(): number | null {
  try {
    return statSync("/dev/console").uid;
  } catch {
    return null;
  }
}

export const realBrewDeps = (): BrewDeps => ({
  findHomebrew: () => findHomebrew(),
  runner: bunScanProcessRunner,
  consoleUid: readConsoleUid,
  proxyEnv: proxyEnvFrom(process.env),
  now: Date.now,
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What `brew info --json=v2` says about one name. Null when it is not there. */
export interface BrewInfo {
  readonly kind: "formula" | "cask";
  readonly installed: boolean;
  /** Cask artifacts that run as root (`pkg`, `installer`). Empty for a formula. */
  readonly rootArtifacts: readonly string[];
}

/** Parses `brew info --json=v2 --formula|--cask <name>`. Null when it says nothing usable. */
export function parseBrewInfo(stdout: string, kind: "formula" | "cask"): BrewInfo | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const list = parsed[kind === "formula" ? "formulae" : "casks"];
  const entry = Array.isArray(list) ? list[0] : undefined;
  if (!isRecord(entry)) return null;
  if (kind === "formula") {
    return {
      kind,
      installed: Array.isArray(entry.installed) && entry.installed.length > 0,
      rootArtifacts: [],
    };
  }
  const artifacts = Array.isArray(entry.artifacts) ? entry.artifacts : [];
  const rootArtifacts = artifacts.flatMap((artifact) =>
    isRecord(artifact) ? Object.keys(artifact).filter((key) => ROOT_ARTIFACTS.has(key)) : [],
  );
  return {
    kind,
    installed: typeof entry.installed === "string" && entry.installed.length > 0,
    rootArtifacts: [...new Set(rootArtifacts)],
  };
}

/** Which one to act on: what is installed, else the formula, else the cask. */
export function chooseBrewInfo(formula: BrewInfo | null, cask: BrewInfo | null): BrewInfo | null {
  if (formula?.installed) return formula;
  if (cask?.installed) return cask;
  return formula ?? cask;
}

/**
 * `brew outdated --json=v2`: the current version of each outdated formula and cask, by
 * `brew:<name>`. A formula from a tap is printed with it, and loses it, like the inventory.
 */
export function parseBrewOutdated(stdout: string): Map<string, string> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const out = new Map<string, string>();
  for (const key of ["formulae", "casks"]) {
    const list = parsed[key];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!isRecord(entry) || typeof entry.name !== "string") continue;
      if (typeof entry.current_version !== "string") continue;
      const [name] = parseBrewNames(entry.name);
      const version = entry.current_version.trim();
      if (name && version.length > 0 && version.length <= 64 && /^[\x21-\x7e]+$/.test(version)) {
        out.set(name, version);
      }
    }
  }
  return out;
}

/** The classified reason for a failed Homebrew command, with Homebrew's own words. */
export function brewFailure(result: ProcessResult | null, what: string): string {
  if (result === null) return `homebrew_missing: could not run Homebrew to ${what}`;
  if (result.timedOut) return `timeout: Homebrew took too long to ${what} and was stopped`;
  const output = `${result.stderr}\n${result.stdout}`;
  if (NEEDS_PASSWORD.test(output)) {
    return `needs_admin_password: Homebrew needed an administrator's password to ${what}. ${tail(result.stderr)}`;
  }
  return tail(result.stderr) || tail(result.stdout) || `brew exited ${result.exitCode}`;
}

/**
 * Homebrew for package work on a Mac. One per agent: it remembers when `brew update` last ran,
 * and runs one Homebrew command that changes something at a time, so a background
 * `brew outdated` never races an install.
 */
export function createBrewPackages(deps: BrewDeps = realBrewDeps()) {
  const env = Object.entries(deps.proxyEnv).map(([name, value]) => `${name}=${value}`);
  let lastUpdateAt = Number.NEGATIVE_INFINITY;
  let queue: Promise<unknown> = Promise.resolve();
  /** Runs `fn` after everything queued before it. */
  const serially = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => undefined);
    return next;
  };

  const run = (
    homebrew: HomebrewRunAs,
    args: readonly string[],
    timeoutMs = QUERY_TIMEOUT_MS,
    extraEnv: readonly string[] = [],
  ) =>
    deps.runner
      .run(homebrewArgv(homebrew, args, [...extraEnv, ...env]), {
        timeoutMs,
        maxStdoutBytes: MAX_OUTPUT_BYTES,
        // `sudo` passes SIGTERM on to Homebrew; SIGKILL would stop sudo alone.
        killSignal: "SIGTERM",
      })
      .catch(() => null);

  /** `brew update`, unless it ran in the last hour. A failure is not fatal: the install says more. */
  const updateIfDue = async (homebrew: HomebrewRunAs) => {
    if (deps.now() - lastUpdateAt < BREW_UPDATE_INTERVAL_MS) return;
    lastUpdateAt = deps.now();
    await run(homebrew, ["update", "--quiet"], BREW_UPDATE_TIMEOUT_MS, BREW_ACTION_ENV);
  };

  /** The macOS user who owns Homebrew, by name. */
  const ownerName = async (homebrew: HomebrewRunAs): Promise<string | null> => {
    if (homebrew.as === "self") return userInfo().username;
    const result = await deps.runner
      .run(["/usr/bin/stat", "-f", "%Su", homebrew.brew], {
        timeoutMs: 10_000,
        maxStdoutBytes: 4096,
      })
      .catch(() => null);
    const name = result?.exitCode === 0 ? result.stdout.trim() : "";
    return /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/.test(name) ? name : null;
  };

  /** Why Homebrew cannot be used for this action, or null when it can. */
  const homebrewProblem = async (homebrew: HomebrewRunAs | null): Promise<string | null> => {
    if (!homebrew) {
      return "homebrew_missing: Homebrew is not installed, or root owns it. Cloudable does not install Homebrew; the Mac's owner does.";
    }
    if (homebrew.as === "owner") {
      const consoleUid = deps.consoleUid();
      if (consoleUid !== null && consoleUid !== 0 && consoleUid !== homebrew.uid) {
        return `homebrew_owner_mismatch: Homebrew on this Mac belongs to another macOS user (uid ${homebrew.uid}) than the one signed in (uid ${consoleUid}). Cloudable installs only into the Homebrew of the person using the Mac.`;
      }
    }
    const version = await run(homebrew, ["--version"]);
    const parsed = version?.exitCode === 0 ? parseHomebrewVersion(version.stdout) : null;
    if (!parsed) return "homebrew_missing: could not read Homebrew's version";
    const major = homebrewMajor(parsed);
    if (major !== null && major < MIN_HOMEBREW_MAJOR) {
      return `homebrew_too_old: Homebrew ${parsed} is older than ${MIN_HOMEBREW_MAJOR}.0. The Mac's owner updates it with brew update.`;
    }
    return null;
  };

  const info = async (homebrew: HomebrewRunAs, name: string, kind: "formula" | "cask") => {
    const result = await run(homebrew, ["info", "--json=v2", `--${kind}`, name]);
    return result?.exitCode === 0 ? parseBrewInfo(result.stdout, kind) : null;
  };

  const installedVersion = async (homebrew: HomebrewRunAs, name: string, kind: string) => {
    const result = await run(homebrew, ["list", "--versions", `--${kind}`, name]);
    return result?.exitCode === 0
      ? parseBrewVersions(result.stdout).get(`brew:${name}`)
      : undefined;
  };

  /** True when Homebrew's owner can run `sudo` without a password. */
  const ownerHasPasswordlessSudo = async (homebrew: HomebrewRunAs): Promise<boolean> => {
    const [sudoProgram, ...prefix] =
      homebrew.as === "owner" ? ["/usr/bin/sudo", "-n", "-H", "-u", `#${homebrew.uid}`] : [];
    const argv = sudoProgram
      ? [sudoProgram, ...prefix, "/usr/bin/sudo", "-n", "/usr/bin/true"]
      : ["/usr/bin/sudo", "-n", "/usr/bin/true"];
    const result = await deps.runner
      .run(argv, { timeoutMs: 10_000, maxStdoutBytes: 4096, killSignal: "SIGTERM" })
      .catch(() => null);
    return result?.exitCode === 0;
  };

  const applyOne = async (action: PendingPackageAction): Promise<PackageActionResult> => {
    const failed = (detail: string, osUser?: string | null): PackageActionResult => ({
      id: action.id,
      outcome: "failed",
      detail,
      ...(osUser ? { osUser } : {}),
    });
    const parsed = parseDeclaredPackageName(action.packageName);
    if (
      parsed?.manager !== "brew" ||
      !isValidDeclaredPackageName(action.packageName) ||
      parsed.name.startsWith("-")
    ) {
      return failed("rejected an invalid package name");
    }
    const name = parsed.name;
    if (action.op === "install" && action.versionPin !== null) {
      return failed(
        "version_pin_not_installable: Homebrew installs only the current version, not a chosen one",
      );
    }

    const homebrew = deps.findHomebrew();
    const problem = await homebrewProblem(homebrew);
    if (problem || !homebrew) return failed(problem ?? "homebrew_missing");
    const osUser = await ownerName(homebrew);

    if (action.op === "install") await updateIfDue(homebrew);
    const target = chooseBrewInfo(
      await info(homebrew, name, "formula"),
      await info(homebrew, name, "cask"),
    );

    if (action.op === "uninstall") {
      // Not there: nothing to remove, which is what was asked.
      if (!target?.installed) {
        return { id: action.id, outcome: "succeeded", ...(osUser ? { osUser } : {}) };
      }
      const removed = await run(
        homebrew,
        ["uninstall", `--${target.kind}`, name],
        BREW_INSTALL_TIMEOUT_MS,
        BREW_ACTION_ENV,
      );
      if (removed?.exitCode !== 0) return failed(brewFailure(removed, `remove ${name}`), osUser);
      return { id: action.id, outcome: "succeeded", ...(osUser ? { osUser } : {}) };
    }

    if (!target) {
      return failed(`not_found: Homebrew has no formula or cask named ${name}`, osUser);
    }
    if (
      target.rootArtifacts.length > 0 &&
      !target.installed &&
      !(await ownerHasPasswordlessSudo(homebrew))
    ) {
      return failed(
        `needs_admin_password: the ${name} cask runs a macOS installer (${target.rootArtifacts.join(", ")}), which needs an administrator's password. Cloudable does not type one. The Mac's owner installs it.`,
        osUser,
      );
    }
    // Installed already: an upgrade (an *Ensure latest version* update). `brew install` would
    // leave an installed cask as it is.
    const verb = target.installed ? "upgrade" : "install";
    const result = await run(
      homebrew,
      [verb, `--${target.kind}`, name],
      BREW_INSTALL_TIMEOUT_MS,
      BREW_ACTION_ENV,
    );
    if (result?.exitCode !== 0) return failed(brewFailure(result, `${verb} ${name}`), osUser);
    // Report what actually landed, as for apt.
    const version = await installedVersion(homebrew, name, target.kind);
    return {
      id: action.id,
      outcome: "succeeded",
      ...(target.kind === "cask" ? { detail: `installed the ${name} cask` } : {}),
      ...(version ? { installedVersion: version } : {}),
      ...(osUser ? { osUser } : {}),
    };
  };

  /** Performs one action. Never throws. */
  const apply = (action: PendingPackageAction): Promise<PackageActionResult> =>
    serially(() =>
      applyOne(action).catch(
        (error): PackageActionResult => ({
          id: action.id,
          outcome: "failed",
          detail: tail(error instanceof Error ? error.message : String(error)),
        }),
      ),
    );

  /** One poll's actions, in order, one at a time. */
  const applyAll = async (
    actions: readonly PendingPackageAction[],
  ): Promise<PackageActionResult[]> => {
    const results: PackageActionResult[] = [];
    for (const action of actions) results.push(await apply(action));
    return results;
  };

  // *Ensure latest version*: what Homebrew offers, asked in the background at most hourly.
  let outdated = new Map<string, string>();
  let outdatedAt = Number.NEGATIVE_INFINITY;
  let outdatedRun: Promise<void> | null = null;

  const refreshOutdated = () =>
    serially(async () => {
      const homebrew = deps.findHomebrew();
      if (!homebrew) return;
      // Read-only: Homebrew's own lists, as they are. No `brew update` here, as the Linux
      // agent never runs `apt-get update` to read what apt offers. Homebrew refreshes them
      // when its owner uses it, and Cloudable before each install or upgrade.
      const result = await run(homebrew, ["outdated", "--json=v2"]);
      const parsed = result?.exitCode === 0 ? parseBrewOutdated(result.stdout) : null;
      if (parsed) outdated = parsed;
    });

  /**
   * The version Homebrew offers for each allowed `brew:` package that is installed: the newer
   * one when `brew outdated` lists it, else the installed one (up to date). Never waits: it
   * starts a refresh when the last is an hour old, and returns what the last one found.
   */
  const availableVersions = (
    allowedPackages: readonly string[],
    inventory: MacInventory | null,
  ): Record<string, string> => {
    const names = allowedPackages.filter((name) => name.startsWith("brew:"));
    if (names.length === 0 || !inventory) return {};
    if (!outdatedRun && deps.now() - outdatedAt >= BREW_OUTDATED_INTERVAL_MS) {
      outdatedAt = deps.now();
      outdatedRun = refreshOutdated().finally(() => {
        outdatedRun = null;
      });
    }
    const versions: Record<string, string> = {};
    for (const name of names) {
      const installed = inventory.installed.get(name);
      if (!installed) continue;
      versions[name] = outdated.get(name) ?? installed;
    }
    return versions;
  };

  return {
    apply,
    applyAll,
    availableVersions,
    /** After actions ran: ask `brew outdated` again on the next report. */
    invalidateOutdated: () => {
      outdatedAt = Number.NEGATIVE_INFINITY;
      outdated = new Map();
    },
    /** For tests: resolves when queued Homebrew work is done. */
    settled: () => queue.then(() => outdatedRun ?? undefined),
  };
}

export type BrewPackages = ReturnType<typeof createBrewPackages>;

/** Whether an action is a Homebrew one, which a Mac runs. */
export const isBrewAction = (action: PendingPackageAction): boolean =>
  parseDeclaredPackageName(action.packageName)?.manager === "brew";
