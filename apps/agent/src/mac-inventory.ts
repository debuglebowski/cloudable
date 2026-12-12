/**
 * The software on a Mac: apps in `/Applications` and Homebrew formulae and casks. Inventory
 * only. Nothing here installs, updates or removes anything, and nothing is written. Homebrew
 * installs, which Cloudable runs only as recorded actions, are `brew-package-actions.ts`.
 *
 * - Apps: every `*.app` directly in `/Applications`, and one folder down
 *   (`/Applications/Utilities`, a vendor's folder). Named `mac:<bundle id>`, with
 *   `CFBundleShortVersionString` as the version. Read with `plutil -extract ... raw`, which
 *   reads XML and binary plists alike. An app without a bundle id is skipped.
 * - Homebrew: `brew list --versions --formula` and `--cask`, named `brew:<name>`. Homebrew
 *   refuses to run as root, so the agent (root, under launchd) runs it as the owner of the
 *   `brew` program with `sudo -u`. Not installed: nothing reported, no error.
 * - On purpose or as a dependency: apps and casks count as installed on purpose. A formula
 *   only when it was installed on request and nothing else installed needs it
 *   (`brew leaves --installed-on-request`). Homebrew's on-request flag alone is not enough:
 *   it is set on many libraries that came in for something else. Every other formula is a
 *   dependency, judged through what pulled it in, like apt's. Trade-off: a formula someone
 *   asked for that another formula also needs is judged through that other one. Older
 *   Homebrew without the flag: plain `brew leaves`. When neither answers, every formula
 *   counts.
 *
 * Read at most once an hour (`MAC_INVENTORY_INTERVAL_MS`) and cached between reports.
 * Listing the apps is quick; Homebrew takes a few seconds.
 */
import { readdirSync, statSync } from "node:fs";
import { isValidDeclaredPackageName } from "@cloudable/contracts";
import type { CommandResult, CommandRunner } from "./installed-packages";
import { cLocaleRunnerWithTimeout } from "./posture/command";

export const MAC_INVENTORY_INTERVAL_MS = 60 * 60 * 1000;
export const APPLICATIONS_DIR = "/Applications";
/** Apple Silicon first. `/usr/local` is where an Intel Mac, or Rosetta, keeps it. */
export const BREW_PATHS = ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"] as const;
/** One `plutil` or `brew` command. `brew list` answers in about a second. */
const COMMAND_TIMEOUT_MS = 2 * 60 * 1000;
/** Apps read at the same time. */
const PLUTIL_PARALLEL = 8;
const VERSION_MAX = 64;

export interface MacInventory {
  /** `mac:` and `brew:` names, each with its version when known. */
  readonly installed: ReadonlyMap<string, string | undefined>;
  /** The names installed on purpose. Every other name came in as a Homebrew dependency. */
  readonly manual: readonly string[];
}

export interface MacInventoryDeps {
  runner?: CommandRunner;
  /** `/Applications`, unless a test says otherwise. */
  applicationsDir?: string;
  /** Names in a directory. Throws when it cannot be read. */
  listDir?: (path: string) => string[];
  isDirectory?: (path: string) => boolean;
  /** Owner uid of a file, following symlinks. Null when it is not there. */
  ownerUid?: (path: string) => number | null;
  /** This process's uid. */
  currentUid?: () => number;
}

const succeeded = (result: CommandResult | null): result is CommandResult =>
  result !== null && result.exitCode === 0;

/** A version as reported: one line, trimmed, bounded. Undefined when empty. */
export function cleanVersion(value: string | undefined): string | undefined {
  const line = value?.split("\n")[0]?.trim() ?? "";
  if (line.length === 0 || line.length > VERSION_MAX) return undefined;
  // Printable ASCII only: it lands in the console and the audit export.
  return /^[\x21-\x7e][\x20-\x7e]*$/.test(line) ? line : undefined;
}

/**
 * `brew list --versions`: `jq 1.7.1`, `node 22.1.0 23.0.0` when two versions are kept. The
 * last one listed is taken.
 */
export function parseBrewVersions(stdout: string): Map<string, string | undefined> {
  const out = new Map<string, string | undefined>();
  for (const line of stdout.split("\n")) {
    const [name, ...versions] = line.trim().split(/\s+/);
    if (!name) continue;
    const packageName = `brew:${name}`;
    if (!isValidDeclaredPackageName(packageName)) continue;
    out.set(packageName, cleanVersion(versions.at(-1)));
  }
  return out;
}

/**
 * `brew leaves`: one formula name per line. A formula from a tap other than Homebrew's own is
 * printed with it (`azure/kubelogin/kubelogin`), and `brew list` prints the bare name, so the
 * tap is dropped.
 */
export function parseBrewNames(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((line) => line.trim().split("/").at(-1) ?? "")
    .filter((name) => name.length > 0)
    .map((name) => `brew:${name}`)
    .filter(isValidDeclaredPackageName);
}

function readOwnerUid(path: string): number | null {
  try {
    return statSync(path).uid;
  } catch {
    return null;
  }
}

function readIsDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Homebrew, and who runs it: this process, or the owner of `brew` through `sudo -u`. */
export type HomebrewRunAs =
  | { readonly as: "self"; readonly brew: string }
  | { readonly as: "owner"; readonly brew: string; readonly uid: number };

/** Set on every Homebrew command: no update, no analytics, no hints. Reads only. */
export const HOMEBREW_ENV = [
  "HOMEBREW_NO_AUTO_UPDATE=1",
  "HOMEBREW_NO_ANALYTICS=1",
  "HOMEBREW_NO_ENV_HINTS=1",
] as const;

/**
 * Finds Homebrew and how to run it. Null when there is none, or it cannot be run as its owner:
 * root-owned (Homebrew refuses root), or this process is neither root nor the owner.
 */
export function findHomebrew(
  deps: Pick<MacInventoryDeps, "ownerUid" | "currentUid"> = {},
): HomebrewRunAs | null {
  const ownerUid = deps.ownerUid ?? readOwnerUid;
  const currentUid = deps.currentUid ?? (() => process.getuid?.() ?? -1);
  for (const brew of BREW_PATHS) {
    const owner = ownerUid(brew);
    if (owner === null) continue;
    if (owner === 0) return null;
    const self = currentUid();
    if (self === 0) return { as: "owner", brew, uid: owner };
    if (self === owner) return { as: "self", brew };
    return null;
  }
  return null;
}

/**
 * The argv that runs `brew <args>` as Homebrew's owner. `env` adds variables (proxy settings)
 * after `HOMEBREW_ENV`. As root: `sudo -n -H -u #<uid>`, which sets HOME to the owner's and
 * never asks for a password.
 */
export function homebrewArgv(
  found: HomebrewRunAs,
  args: readonly string[],
  env: readonly string[] = [],
): string[] {
  const command = ["/usr/bin/env", ...HOMEBREW_ENV, ...env, found.brew, ...args];
  return found.as === "owner"
    ? ["/usr/bin/sudo", "-n", "-H", "-u", `#${found.uid}`, ...command]
    : command;
}

/** Runs `fn` over `items`, at most `limit` at a time, keeping order. */
async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export function macInventoryReader(
  deps: MacInventoryDeps = {},
): () => Promise<MacInventory | null> {
  const runner = deps.runner ?? cLocaleRunnerWithTimeout(COMMAND_TIMEOUT_MS);
  const applicationsDir = deps.applicationsDir ?? APPLICATIONS_DIR;
  const listDir = deps.listDir ?? ((path: string) => readdirSync(path));
  const isDirectory = deps.isDirectory ?? readIsDirectory;
  const ownerUid = deps.ownerUid ?? readOwnerUid;
  const currentUid = deps.currentUid ?? (() => process.getuid?.() ?? -1);

  /** App bundles in `/Applications` and one folder down, sorted, so a duplicate keeps the first. */
  const appPaths = (): string[] => {
    const paths: string[] = [];
    for (const name of listDir(applicationsDir).sort()) {
      const path = `${applicationsDir}/${name}`;
      if (!isDirectory(path)) continue;
      if (name.endsWith(".app")) {
        paths.push(path);
        continue;
      }
      let inner: string[];
      try {
        inner = listDir(path).sort();
      } catch {
        continue;
      }
      for (const child of inner) {
        const childPath = `${path}/${child}`;
        if (child.endsWith(".app") && isDirectory(childPath)) paths.push(childPath);
      }
    }
    return paths;
  };

  const plistValue = async (plist: string, key: string): Promise<string | undefined> => {
    const result = await runner
      .run("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", plist])
      .catch(() => null);
    return succeeded(result) ? result.stdout.trim() : undefined;
  };

  const readApps = async (): Promise<Map<string, string | undefined>> => {
    const apps = new Map<string, string | undefined>();
    const read = await mapLimited(appPaths(), PLUTIL_PARALLEL, async (path) => {
      const plist = `${path}/Contents/Info.plist`;
      const bundleId = await plistValue(plist, "CFBundleIdentifier");
      if (!bundleId) return null;
      const name = `mac:${bundleId}`;
      if (!isValidDeclaredPackageName(name)) return null;
      return { name, version: cleanVersion(await plistValue(plist, "CFBundleShortVersionString")) };
    });
    for (const app of read) {
      if (app && !apps.has(app.name)) apps.set(app.name, app.version);
    }
    return apps;
  };

  /** Homebrew, as the owner of its `brew` program. Null when it cannot be run (`findHomebrew`). */
  const brewCommand = (): ((args: readonly string[]) => Promise<CommandResult | null>) | null => {
    const found = findHomebrew({ ownerUid, currentUid });
    if (!found) return null;
    return (args) => {
      const [program, ...rest] = homebrewArgv(found, args);
      return runner.run(program as string, rest).catch(() => null);
    };
  };

  const readBrew = async (): Promise<{
    installed: Map<string, string | undefined>;
    manual: string[];
  }> => {
    const brew = brewCommand();
    if (!brew) return { installed: new Map(), manual: [] };
    const [formulae, casks] = await Promise.all([
      brew(["list", "--versions", "--formula"]),
      brew(["list", "--versions", "--cask"]),
    ]);
    const formulaVersions = succeeded(formulae) ? parseBrewVersions(formulae.stdout) : new Map();
    const caskVersions = succeeded(casks) ? parseBrewVersions(casks.stdout) : new Map();
    let onRequest: string[] | null = null;
    if (formulaVersions.size > 0) {
      // On request and needed by nothing else. `brew list --installed-on-request` is not used:
      // Homebrew sets that flag on many dependencies too.
      const leaves = await brew(["leaves", "--installed-on-request"]);
      if (succeeded(leaves)) {
        onRequest = parseBrewNames(leaves.stdout);
      } else {
        // Older Homebrew, without the flag: every leaf.
        const allLeaves = await brew(["leaves"]);
        if (succeeded(allLeaves)) onRequest = parseBrewNames(allLeaves.stdout);
      }
    }
    const onRequestSet = onRequest === null ? null : new Set(onRequest);
    const manual = [
      ...[...formulaVersions.keys()].filter((name) => !onRequestSet || onRequestSet.has(name)),
      ...caskVersions.keys(),
    ];
    // A formula and a cask can share a name (`docker`). One entry covers both.
    return { installed: new Map([...formulaVersions, ...caskVersions]), manual };
  };

  return async () => {
    let apps: Map<string, string | undefined>;
    try {
      apps = await readApps();
    } catch {
      // `/Applications` could not be listed. Say nothing rather than "nothing installed".
      return null;
    }
    const brew = await readBrew().catch(() => ({ installed: new Map(), manual: [] as string[] }));
    const installed = new Map(
      [...apps, ...brew.installed].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
    const manual = [...new Set([...apps.keys(), ...brew.manual])].sort();
    return { installed, manual };
  };
}

/** Versions for the allowed names only, like every other manager's (`declaredPackageVersions`). */
export function macPackageVersions(
  allowedPackages: readonly string[],
  inventory: MacInventory,
): Record<string, string> {
  const versions: Record<string, string> = {};
  for (const name of allowedPackages) {
    const version = inventory.installed.get(name);
    if (version) versions[name] = version;
  }
  return versions;
}

/** `invalidate` makes the next call read again: after a Homebrew action, the report shows it. */
export type CachedMacInventory = (() => Promise<MacInventory | null>) & {
  invalidate?: () => void;
};

/**
 * The last inventory, read again when it is older than `intervalMs`. A failed read is not
 * cached: the next report tries again.
 */
export function cachedMacInventory(
  read: () => Promise<MacInventory | null> = macInventoryReader(),
  intervalMs = MAC_INVENTORY_INTERVAL_MS,
  now: () => number = Date.now,
): CachedMacInventory {
  let last: { at: number; value: MacInventory } | null = null;
  let inFlight: Promise<MacInventory | null> | null = null;
  const cached = async () => {
    if (last && now() - last.at < intervalMs) return last.value;
    inFlight ??= read()
      .catch(() => null)
      .then((value) => {
        if (value) last = { at: now(), value };
        return value ?? last?.value ?? null;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };
  return Object.assign(cached, {
    invalidate: () => {
      last = null;
    },
  });
}
