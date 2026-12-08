/**
 * Posture on macOS. The agent runs as root under launchd. Read-only: nothing here changes the
 * Mac, installs anything or starts a download. Every command is an argv array with an absolute
 * path (launchd's PATH is minimal), runs with `LC_ALL=C`, and has a time limit (`command.ts`).
 *
 * - OS: `sw_vers`.
 * - Disk encryption: `fdesetup status`. On only when FileVault is on and nothing is in progress.
 * - Firewall: `socketfilterfw --getglobalstate`. State 1 (on) and 2 (block all) count as on.
 * - SIP: `csrutil status`. A custom configuration turns some protections off, so it is not on.
 * - Gatekeeper: `spctl --status`.
 * - Serial and model: `system_profiler SPHardwareDataType -json`.
 * - Auto updates: the SoftwareUpdate preferences. See `autoUpdatesFrom`.
 * - Pending updates: `softwareupdate --list`, at most once a day. `--list` only lists: it
 *   never downloads or installs. See `countMacUpdates` for what counts as a security update.
 * - Screen lock: `sysadminctl -screenLock status`, as the person at the console. See
 *   `screenLockFrom`. Null when nobody is logged in or it cannot be read (decision D10).
 */
import { existsSync, statSync } from "node:fs";
import type { CommandResult, CommandRunner } from "../installed-packages";
import type { PendingUpdates, PostureCollector, PostureFacts } from "./collector";
import { cLocaleRunner, cLocaleRunnerWithTimeout } from "./command";

/** `softwareupdate --list` contacts Apple's catalog. Usually a minute, sometimes more. */
const SOFTWAREUPDATE_TIMEOUT_MS = 10 * 60 * 1000;
/** Once a day: the read is slow, and macOS itself checks about that often. */
export const DARWIN_PENDING_UPDATES_INTERVAL_MS = 24 * 60 * 60 * 1000;

export const SOFTWARE_UPDATE_PLIST = "/Library/Preferences/com.apple.SoftwareUpdate.plist";
/** Where a configuration profile's settings land. They win over the local ones. */
export const MANAGED_SOFTWARE_UPDATE_PLIST =
  "/Library/Managed Preferences/com.apple.SoftwareUpdate.plist";

const succeeded = (result: CommandResult | null): result is CommandResult =>
  result !== null && result.exitCode === 0;

const output = (result: CommandResult): string => `${result.stdout}\n${result.stderr ?? ""}`;

/** `sw_vers`: `ProductName:\tmacOS` and `ProductVersion:\t15.1.1`. */
export function parseSwVers(stdout: string): { osName: string | null; osVersion: string | null } {
  const value = (key: string) => {
    const match = new RegExp(`^${key}:\\s*(.+)$`, "m").exec(stdout);
    return match?.[1]?.trim() || null;
  };
  return { osName: value("ProductName"), osVersion: value("ProductVersion") };
}

/**
 * `fdesetup status`. True for "FileVault is On." with nothing in progress. Encrypting or
 * decrypting means the disk is not fully protected yet, so false.
 */
export function parseFdesetupStatus(stdout: string): boolean | null {
  if (/in progress/i.test(stdout)) return false;
  if (/FileVault is On\./.test(stdout)) return true;
  if (/FileVault is Off\./.test(stdout)) return false;
  return null;
}

/** `socketfilterfw --getglobalstate`: `Firewall is enabled. (State = 1)`. */
export function parseFirewallState(stdout: string): boolean | null {
  const state = /\(State = (\d+)\)/.exec(stdout);
  if (state?.[1] !== undefined) return state[1] !== "0";
  if (/Firewall is enabled/i.test(stdout)) return true;
  if (/Firewall is disabled/i.test(stdout)) return false;
  return null;
}

/**
 * `csrutil status`: `System Integrity Protection status: enabled.` A custom configuration
 * (`enabled (Custom Configuration).`, `unknown (Custom Configuration).`) has some protections
 * off, so it is not on.
 */
export function parseCsrutilStatus(stdout: string): boolean | null {
  const match = /System Integrity Protection status:\s*(.+)$/m.exec(stdout);
  if (!match?.[1]) return null;
  const status = match[1].trim();
  if (/custom configuration/i.test(status)) return false;
  if (/^enabled\.?$/i.test(status)) return true;
  if (/^disabled\.?$/i.test(status)) return false;
  return null;
}

/** `spctl --status`: `assessments enabled` or `assessments disabled`. */
export function parseSpctlStatus(stdout: string): boolean | null {
  if (/assessments enabled/i.test(stdout)) return true;
  if (/assessments disabled/i.test(stdout)) return false;
  return null;
}

/**
 * `system_profiler SPHardwareDataType -json`. The model reads like "MacBook Pro
 * (MacBookPro18,2)": the name people know and the exact hardware identifier.
 */
export function parseHardware(json: string): {
  serialNumber: string | null;
  model: string | null;
} {
  try {
    const parsed = JSON.parse(json) as { SPHardwareDataType?: Array<Record<string, unknown>> };
    const hw = parsed.SPHardwareDataType?.[0];
    if (!hw) return { serialNumber: null, model: null };
    const text = (key: string) => {
      const value = hw[key];
      return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
    };
    const name = text("machine_name");
    const identifier = text("machine_model");
    const model = name && identifier ? `${name} (${identifier})` : (name ?? identifier);
    return { serialNumber: text("serial_number"), model };
  } catch {
    return { serialNumber: null, model: null };
  }
}

/** The SoftwareUpdate keys the auto-updates rule reads. Undefined means not set. */
export interface SoftwareUpdatePrefs {
  AutomaticCheckEnabled?: boolean;
  AutomaticDownload?: boolean;
  AutomaticallyInstallMacOSUpdates?: boolean;
  CriticalUpdateInstall?: boolean;
  ConfigDataInstall?: boolean;
}

export const SOFTWARE_UPDATE_KEYS = [
  "AutomaticCheckEnabled",
  "AutomaticDownload",
  "AutomaticallyInstallMacOSUpdates",
  "CriticalUpdateInstall",
  "ConfigDataInstall",
] as const satisfies ReadonlyArray<keyof SoftwareUpdatePrefs>;

/**
 * The Mac installs security updates by itself. All of these, as System Settings shows them:
 *
 * - "Check for updates" (`AutomaticCheckEnabled`), on unless set off.
 * - "Download new updates when available" (`AutomaticDownload`), on unless set off.
 * - "Install Security Responses and system files" (`CriticalUpdateInstall` and
 *   `ConfigDataInstall`), on unless set off.
 * - "Install macOS updates" (`AutomaticallyInstallMacOSUpdates`), off unless set on.
 *
 * The last one is what makes this strict. macOS ships most of its security fixes in point
 * releases, so a Mac that only installs Security Responses is not patched by itself. This is
 * the Mac's counterpart of unattended-upgrades on Linux.
 */
export function autoUpdatesFrom(prefs: SoftwareUpdatePrefs): boolean {
  return (
    prefs.AutomaticCheckEnabled !== false &&
    prefs.AutomaticDownload !== false &&
    prefs.CriticalUpdateInstall !== false &&
    prefs.ConfigDataInstall !== false &&
    prefs.AutomaticallyInstallMacOSUpdates === true
  );
}

/** `plutil -extract <key> raw` output: `true`, `false`, `1` or `0`. Anything else is unknown. */
export function parsePlistBoolean(stdout: string): boolean | undefined {
  const value = stdout.trim().toLowerCase();
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  return undefined;
}

export interface MacUpdate {
  readonly label: string;
  readonly title: string | null;
  readonly version: string | null;
}

/**
 * `softwareupdate --list` output. Each update is a `* Label:` line (`-` for one that is not
 * recommended) and a `Title: ..., Version: ...,` line. "No new software available." means none.
 * Null when the output says neither.
 */
export function parseSoftwareUpdateList(output: string): MacUpdate[] | null {
  const updates: MacUpdate[] = [];
  let current: { label: string; title: string | null; version: string | null } | null = null;
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    const label = /^[*-]\s*Label:\s*(.+)$/.exec(line);
    if (label?.[1]) {
      if (current) updates.push(current);
      current = { label: label[1].trim(), title: null, version: null };
      continue;
    }
    if (current && line.startsWith("Title:")) {
      current.title = /^Title:\s*(.*?),\s*Version:/.exec(line)?.[1]?.trim() || null;
      current.version = /Version:\s*([^,]+)/.exec(line)?.[1]?.trim() || null;
    }
  }
  if (current) updates.push(current);
  if (updates.length > 0) return updates;
  return /No new software available/i.test(output) ? [] : null;
}

const majorOf = (version: string | null): string | null =>
  version ? (/^(\d+)/.exec(version.trim())?.[1] ?? null) : null;

/**
 * Apple does not label updates as security updates. These carry Apple's security fixes:
 *
 * - A macOS update within the major version the Mac runs (15.1 to 15.2). An upgrade to the next
 *   major version (15 to 26) is a choice, not a missing patch: Apple keeps patching the older
 *   one, so it counts as pending but not as a security update.
 * - A Rapid Security Response or Background Security Improvement.
 * - Safari.
 *
 * Command Line Tools, Xcode and the like count as pending, not as security updates.
 */
export function countMacUpdates(
  updates: readonly MacUpdate[],
  currentOsVersion: string | null,
): PendingUpdates {
  const currentMajor = majorOf(currentOsVersion);
  let pendingSecurityUpdates = 0;
  for (const update of updates) {
    const name = update.title ?? update.label;
    if (/security (response|improvement)/i.test(name) || /^Safari\b/i.test(name)) {
      pendingSecurityUpdates += 1;
      continue;
    }
    if (/^macOS\b/i.test(name)) {
      const major = majorOf(update.version) ?? majorOf(/(\d+(\.\d+)*)/.exec(name)?.[1] ?? null);
      // Unknown either way: count it. Better a finding to look at than a missed patch.
      if (major === null || currentMajor === null || major === currentMajor) {
        pendingSecurityUpdates += 1;
      }
    }
  }
  return { pendingUpdates: updates.length, pendingSecurityUpdates };
}

/**
 * `sysadminctl -screenLock status` (it logs to stderr):
 * - `screenLock delay is immediate` or `screenLock delay is 60 seconds`: a password is asked
 *   for after sleep or the screen saver, so true. The delay itself is not judged here.
 * - `screenLock is off`: false.
 */
export function screenLockFrom(output: string): boolean | null {
  if (/screenLock is off/i.test(output)) return false;
  if (/screenLock delay is (immediate|\d+ seconds?)/i.test(output)) return true;
  return null;
}

export interface DarwinPostureDeps {
  runner?: CommandRunner;
  /** For `softwareupdate --list`, which needs a longer limit. */
  updatesRunner?: CommandRunner;
  fileExists?: (path: string) => boolean;
  /** The uid of the person at the console, or null when there is none. */
  consoleUid?: () => number | null;
  /** This process's uid. */
  currentUid?: () => number;
}

/** Owner of `/dev/console`. Root means the login window: nobody is logged in. */
function readConsoleUid(): number | null {
  try {
    const uid = statSync("/dev/console").uid;
    return uid > 0 ? uid : null;
  } catch {
    return null;
  }
}

export function darwinPostureCollector(deps: DarwinPostureDeps = {}): PostureCollector {
  const runner = deps.runner ?? cLocaleRunner;
  const updatesRunner =
    deps.updatesRunner ?? deps.runner ?? cLocaleRunnerWithTimeout(SOFTWAREUPDATE_TIMEOUT_MS);
  const fileExists = deps.fileExists ?? existsSync;
  const consoleUid = deps.consoleUid ?? readConsoleUid;
  const currentUid = deps.currentUid ?? (() => process.getuid?.() ?? -1);

  const readWith = async <T>(
    binary: string,
    args: readonly string[],
    parse: (output: string) => T | null,
  ): Promise<T | null> => {
    const result = await runner.run(binary, args).catch(() => null);
    return succeeded(result) ? parse(output(result)) : null;
  };

  const readOs = () =>
    runner
      .run("/usr/bin/sw_vers", [])
      .catch(() => null)
      .then((result) =>
        succeeded(result) ? parseSwVers(result.stdout) : { osName: null, osVersion: null },
      );

  /** One preferences file. Null when it exists and cannot be read. */
  const readPrefsFile = async (path: string): Promise<SoftwareUpdatePrefs | null> => {
    if (!fileExists(path)) return {};
    const prefs: SoftwareUpdatePrefs = {};
    for (const key of SOFTWARE_UPDATE_KEYS) {
      const result = await runner.run("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", path]);
      if (result === null) return null;
      if (result.exitCode === 0) {
        const value = parsePlistBoolean(result.stdout);
        if (value !== undefined) prefs[key] = value;
      } else if (!/No value at that key path/i.test(output(result))) {
        return null;
      }
    }
    return prefs;
  };

  const readAutoUpdates = async (): Promise<boolean | null> => {
    const local = await readPrefsFile(SOFTWARE_UPDATE_PLIST);
    const managed = await readPrefsFile(MANAGED_SOFTWARE_UPDATE_PLIST);
    if (local === null || managed === null) return null;
    return autoUpdatesFrom({ ...local, ...managed });
  };

  /**
   * The screen-lock setting is per person, so it is read as the person at the console. As root
   * that takes `launchctl asuser` (their login session) and `sudo -u` (their preferences).
   * Not as root, only the console user's own agent can read it.
   */
  const readScreenLock = async (): Promise<boolean | null> => {
    const uid = consoleUid();
    if (uid === null) return null;
    const self = currentUid();
    if (self === 0) {
      return readWith(
        "/bin/launchctl",
        [
          "asuser",
          String(uid),
          "/usr/bin/sudo",
          "-n",
          "-u",
          `#${uid}`,
          "/usr/sbin/sysadminctl",
          "-screenLock",
          "status",
        ],
        screenLockFrom,
      );
    }
    if (self === uid) {
      return readWith("/usr/sbin/sysadminctl", ["-screenLock", "status"], screenLockFrom);
    }
    return null;
  };

  return {
    platform: "darwin",
    pendingUpdatesIntervalMs: DARWIN_PENDING_UPDATES_INTERVAL_MS,

    async readFacts(): Promise<PostureFacts> {
      const [os, diskEncrypted, firewallEnabled, sipEnabled, gatekeeperEnabled, hardware] =
        await Promise.all([
          readOs(),
          readWith("/usr/bin/fdesetup", ["status"], parseFdesetupStatus),
          readWith(
            "/usr/libexec/ApplicationFirewall/socketfilterfw",
            ["--getglobalstate"],
            parseFirewallState,
          ),
          readWith("/usr/bin/csrutil", ["status"], parseCsrutilStatus),
          readWith("/usr/sbin/spctl", ["--status"], parseSpctlStatus),
          runner
            .run("/usr/sbin/system_profiler", ["SPHardwareDataType", "-json"])
            .catch(() => null)
            .then((result) =>
              succeeded(result)
                ? parseHardware(result.stdout)
                : { serialNumber: null, model: null },
            ),
        ]);
      const [autoUpdatesEnabled, screenLockEnabled] = await Promise.all([
        readAutoUpdates().catch(() => null),
        readScreenLock().catch(() => null),
      ]);
      return {
        ...os,
        diskEncrypted,
        firewallEnabled,
        autoUpdatesEnabled,
        sipEnabled,
        gatekeeperEnabled,
        screenLockEnabled,
        ...hardware,
      };
    },

    async readPendingUpdates(): Promise<PendingUpdates> {
      const [os, result] = await Promise.all([
        readOs(),
        updatesRunner.run("/usr/sbin/softwareupdate", ["--list"]).catch(() => null),
      ]);
      if (result === null) return { pendingUpdates: null, pendingSecurityUpdates: null };
      const updates = parseSoftwareUpdateList(output(result));
      if (updates === null) return { pendingUpdates: null, pendingSecurityUpdates: null };
      return countMacUpdates(updates, os.osVersion);
    },
  };
}
