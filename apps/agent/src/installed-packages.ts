/**
 * Real inventory of installed OS packages — the observed half of drift
 * detection ("allowlist": anything installed outside the manifest is
 * detected on reconcile and surfaced; "the agent never submits audit
 * events... it reports observed state"). Before this, `installedPackages` was
 * always `[]` (see `poll-report-loop.ts`'s old comment) — the control
 * plane's own diffing (`computeUndeclaredPackages`, `runDiffAndPublish`) was
 * real from iteration 4 onward but had nothing to compare against.
 *
 * Every build target for this agent is `bun-linux-{x64,arm64}` (see
 * package.json) — no macOS/Windows path needed. Detects whichever package
 * manager is actually present rather than assuming one distro family:
 * `dpkg-query` (Debian/Ubuntu) is tried first, then `rpm` (RHEL/Fedora/Amazon
 * Linux). Neither present returns `[]` rather than throwing — a report with
 * no observed packages is an honest signal (nothing reads as undeclared
 * that wouldn't otherwise), not a fatal error that should trip the
 * poll/report loop's backoff (`backoff.ts`) over something orthogonal to
 * attestation.
 */

interface PackageManager {
  readonly binary: string;
  readonly args: readonly string[];
  readonly parse: (stdout: string) => string[];
}

// Bare package name per line, no version — matches `computeUndeclaredPackages`'s
// comparison against `ResolvedManifestEntry.packageName` (pinning is a manifest-side
// concern, not an observed-state one).
const DPKG: PackageManager = {
  binary: "dpkg-query",
  args: ["-W", "-f=${Package}\\n"],
  parse: linesOf,
};

const RPM: PackageManager = {
  binary: "rpm",
  args: ["-qa", "--qf", "%{NAME}\\n"],
  parse: linesOf,
};

const PACKAGE_MANAGERS: readonly PackageManager[] = [DPKG, RPM];

function linesOf(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export interface CommandResult {
  readonly stdout: string;
  readonly exitCode: number;
  /**
   * Captured so a failing command can explain itself. Package managers put the
   * useful part here — "E: Unable to locate package foo" is the answer a
   * person needs, and "install failed" is not.
   */
  readonly stderr?: string;
}

/** Abstracts the one primitive this module needs from the OS — runs a command,
 * returns its stdout and exit code, or `null` when the binary itself can't be
 * found/spawned. Injectable so `listInstalledPackages` can be unit-tested without
 * a real dpkg/rpm system present (this repo's own dev and CI computers have neither). */
export interface CommandRunner {
  run(binary: string, args: readonly string[]): Promise<CommandResult | null>;
}

export const bunCommandRunner: CommandRunner = {
  async run(binary, args) {
    try {
      const proc = Bun.spawn([binary, ...args], { stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { stdout, stderr, exitCode };
    } catch {
      // ENOENT (binary not on PATH) or any other spawn-level failure — treated the
      // same as "this package manager isn't present," not a report-blocking error.
      return null;
    }
  },
};

/** Tries each known package manager in order, returns the first whose binary is
 * present and exits cleanly. `runner` defaults to actually shelling out
 * (`bunCommandRunner`); tests inject a fake one instead. */
/**
 * The packages someone installed on purpose, as opposed to the ones apt pulled
 * in to satisfy them. `apt-mark showmanual` reads apt's own record of that
 * (`/var/lib/apt/extended_states`).
 *
 * Reported so the "no undeclared software" check can ask the question it means:
 * did someone install something nobody allowed? Without it, declaring
 * `build-essential` and installing it through Cloudable still reads as several
 * dozen undeclared packages, because gcc, make and binutils came with it.
 *
 * Returns `null` when the answer is not known: no apt (an rpm device), or the
 * command failed. `null` and `[]` mean different things, exactly as for the
 * installed list, and the control plane falls back to treating every installed
 * package as possibly intended.
 */
export async function listManuallyInstalledPackages(
  runner: CommandRunner = bunCommandRunner,
): Promise<string[] | null> {
  const result = await runner.run("apt-mark", ["showmanual"]);
  if (result === null || result.exitCode !== 0) return null;
  return [...new Set(linesOf(result.stdout))];
}

export async function listInstalledPackages(
  runner: CommandRunner = bunCommandRunner,
): Promise<string[]> {
  for (const pm of PACKAGE_MANAGERS) {
    const result = await runner.run(pm.binary, pm.args);
    if (result === null || result.exitCode !== 0) continue;
    return [...new Set(pm.parse(result.stdout))];
  }
  return [];
}
