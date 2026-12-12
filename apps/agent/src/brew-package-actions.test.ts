import { describe, expect, test } from "bun:test";
import type { PendingPackageAction } from "@cloudable/contracts";
import {
  BREW_UPDATE_INTERVAL_MS,
  type BrewDeps,
  brewFailure,
  chooseBrewInfo,
  createBrewPackages,
  parseBrewInfo,
  parseBrewOutdated,
} from "./brew-package-actions";
import type { HomebrewRunAs } from "./mac-inventory";
import type { ProcessLimits, ProcessResult } from "./vulnerability-scan/scan-process";

/**
 * Every test here uses a fake runner. Nothing runs Homebrew, and nothing is installed on the
 * Mac that runs the tests.
 */

const BREW = "/opt/homebrew/bin/brew";
const OWNER: HomebrewRunAs = { as: "owner", brew: BREW, uid: 501 };

const ok = (stdout = ""): ProcessResult => ({
  exitCode: 0,
  stdout,
  stderr: "",
  timedOut: false,
  outputTooLarge: false,
});
const fail = (stderr: string, exitCode = 1): ProcessResult => ({
  exitCode,
  stdout: "",
  stderr,
  timedOut: false,
  outputTooLarge: false,
});

const formulaInfo = (installed: boolean) =>
  JSON.stringify({
    formulae: [{ name: "hello", installed: installed ? [{ version: "2.12.2" }] : [] }],
    casks: [],
  });
const caskInfo = (installed: string | null, artifacts: unknown[] = [{ app: ["Foo.app"] }]) =>
  JSON.stringify({ formulae: [], casks: [{ token: "foo", installed, artifacts }] });

interface Call {
  argv: readonly string[];
  /** The Homebrew arguments, after the `brew` program. */
  args: readonly string[];
  limits: ProcessLimits;
}

/** A fake runner: answers by the Homebrew arguments, records every call. */
function fakeDeps(
  answer: (args: readonly string[], argv: readonly string[]) => ProcessResult | null,
  overrides: Partial<BrewDeps> = {},
) {
  const calls: Call[] = [];
  let now = 1_000_000;
  const deps: BrewDeps = {
    findHomebrew: () => OWNER,
    consoleUid: () => 501,
    proxyEnv: {},
    now: () => now,
    runner: {
      async run(argv, limits) {
        const at = argv.indexOf(BREW);
        const args = at >= 0 ? argv.slice(at + 1) : [];
        calls.push({ argv, args, limits });
        return answer(args, argv);
      },
    },
    ...overrides,
  };
  const advance = (ms: number) => {
    now += ms;
  };
  return { deps, calls, advance };
}

/** Answers for an ordinary Mac: Homebrew 7, owned by `kalle`. */
function base(args: readonly string[], argv: readonly string[]): ProcessResult | null {
  if (argv[0] === "/usr/bin/stat") return ok("kalle\n");
  if (args[0] === "--version") return ok("Homebrew 7.0.17\n");
  if (args[0] === "update") return ok();
  return null;
}

const action = (overrides: Partial<PendingPackageAction> = {}): PendingPackageAction => ({
  id: "act-1",
  op: "install",
  packageName: "brew:hello",
  versionPin: null,
  ...overrides,
});

const has = (calls: Call[], ...args: string[]) =>
  calls.some((call) => args.every((arg, i) => call.args[i] === arg));

describe("brew package actions", () => {
  test("installs a formula as Homebrew's owner, after brew update, and reports what landed", async () => {
    const { deps, calls } = fakeDeps((args, argv) => {
      if (args[0] === "info" && args[2] === "--formula") return ok(formulaInfo(false));
      if (args[0] === "info" && args[2] === "--cask") return fail("Error: No available cask");
      if (args[0] === "install") return ok();
      if (args[0] === "list") return ok("hello 2.12.2\n");
      return base(args, argv);
    });
    const result = await createBrewPackages(deps).apply(action());
    expect(result).toEqual({
      id: "act-1",
      outcome: "succeeded",
      installedVersion: "2.12.2",
      osUser: "kalle",
    });
    const install = calls.find((call) => call.args[0] === "install");
    expect(install?.args).toEqual(["install", "--formula", "hello"]);
    // As the owner, never asking for a password, never interactive.
    expect(install?.argv.slice(0, 5)).toEqual(["/usr/bin/sudo", "-n", "-H", "-u", "#501"]);
    for (const variable of [
      "HOMEBREW_NO_AUTO_UPDATE=1",
      "NONINTERACTIVE=1",
      "HOMEBREW_NO_INSTALL_CLEANUP=1",
      "SUDO_ASKPASS=/usr/bin/false",
    ]) {
      expect(install?.argv).toContain(variable);
    }
    expect(install?.limits.killSignal).toBe("SIGTERM");
    expect(install?.limits.timeoutMs).toBe(30 * 60 * 1000);
    // brew update ran before the install.
    const updateAt = calls.findIndex((call) => call.args[0] === "update");
    expect(updateAt).toBeGreaterThanOrEqual(0);
    expect(updateAt).toBeLessThan(calls.indexOf(install as Call));
  });

  test("brew update runs at most once an hour", async () => {
    const { deps, calls, advance } = fakeDeps((args, argv) => {
      if (args[0] === "info" && args[2] === "--formula") return ok(formulaInfo(false));
      if (args[0] === "info") return fail("no cask");
      if (args[0] === "install" || args[0] === "list") return ok();
      return base(args, argv);
    });
    const brew = createBrewPackages(deps);
    await brew.apply(action({ id: "1" }));
    await brew.apply(action({ id: "2" }));
    expect(calls.filter((call) => call.args[0] === "update")).toHaveLength(1);
    advance(BREW_UPDATE_INTERVAL_MS);
    await brew.apply(action({ id: "3" }));
    expect(calls.filter((call) => call.args[0] === "update")).toHaveLength(2);
  });

  test("installs a cask when there is no formula by that name", async () => {
    const { deps, calls } = fakeDeps((args, argv) => {
      if (args[0] === "info" && args[2] === "--formula") return fail("No available formula");
      if (args[0] === "info" && args[2] === "--cask") return ok(caskInfo(null));
      if (args[0] === "install") return ok();
      if (args[0] === "list") return ok("foo 1.95.3,ddc367ed\n");
      return base(args, argv);
    });
    const result = await createBrewPackages(deps).apply(action({ packageName: "brew:foo" }));
    expect(result).toEqual({
      id: "act-1",
      outcome: "succeeded",
      detail: "installed the foo cask",
      installedVersion: "1.95.3,ddc367ed",
      osUser: "kalle",
    });
    expect(has(calls, "install", "--cask", "foo")).toBe(true);
  });

  test("prefers the formula when a formula and a cask share a name", () => {
    const formula = parseBrewInfo(formulaInfo(false), "formula");
    const cask = parseBrewInfo(caskInfo(null), "cask");
    expect(chooseBrewInfo(formula, cask)?.kind).toBe("formula");
    // But what is installed wins: removing or updating acts on that one.
    expect(chooseBrewInfo(formula, parseBrewInfo(caskInfo("1.0"), "cask"))?.kind).toBe("cask");
    expect(chooseBrewInfo(null, cask)?.kind).toBe("cask");
    expect(chooseBrewInfo(null, null)).toBeNull();
  });

  test("a cask that runs a macOS installer fails with needs_admin_password, before downloading", async () => {
    const { deps, calls } = fakeDeps((args, argv) => {
      if (argv.includes("/usr/bin/true")) return fail("sudo: a password is required");
      if (args[0] === "info" && args[2] === "--formula") return fail("No available formula");
      if (args[0] === "info" && args[2] === "--cask")
        return ok(caskInfo(null, [{ pkg: ["Foo.pkg"] }, { uninstall: [] }]));
      return base(args, argv);
    });
    const result = await createBrewPackages(deps).apply(action({ packageName: "brew:foo" }));
    expect(result.outcome).toBe("failed");
    expect(result.detail).toStartWith("needs_admin_password:");
    expect(result.detail).toContain("(pkg)");
    expect(result.osUser).toBe("kalle");
    expect(calls.some((call) => call.args[0] === "install")).toBe(false);
  });

  test("a sudo prompt during an install fails with needs_admin_password instead of waiting", async () => {
    const { deps } = fakeDeps((args, argv) => {
      if (args[0] === "info" && args[2] === "--formula") return fail("No available formula");
      if (args[0] === "info" && args[2] === "--cask") return ok(caskInfo(null));
      if (args[0] === "install")
        return fail("==> Running installer\nsudo: a terminal is required to read the password");
      return base(args, argv);
    });
    const result = await createBrewPackages(deps).apply(action({ packageName: "brew:foo" }));
    expect(result.outcome).toBe("failed");
    expect(result.detail).toStartWith("needs_admin_password:");
  });

  test("an install that runs too long is stopped and reported as a timeout", async () => {
    const { deps } = fakeDeps((args, argv) => {
      if (args[0] === "info" && args[2] === "--formula") return ok(formulaInfo(false));
      if (args[0] === "info") return fail("no cask");
      if (args[0] === "install") return { ...fail(""), exitCode: null, timedOut: true };
      return base(args, argv);
    });
    const result = await createBrewPackages(deps).apply(action());
    expect(result.outcome).toBe("failed");
    expect(result.detail).toStartWith("timeout:");
  });

  test("Homebrew missing, or older than 7.0: a clear failure, nothing run", async () => {
    const missing = fakeDeps(() => null, { findHomebrew: () => null });
    const noBrew = await createBrewPackages(missing.deps).apply(action());
    expect(noBrew.detail).toStartWith("homebrew_missing:");
    expect(missing.calls).toHaveLength(0);

    const old = fakeDeps((args, argv) =>
      args[0] === "--version" ? ok("Homebrew 4.6.3\n") : base(args, argv),
    );
    const tooOld = await createBrewPackages(old.deps).apply(action());
    expect(tooOld.detail).toStartWith("homebrew_too_old:");
    expect(old.calls.some((call) => call.args[0] === "install")).toBe(false);
  });

  test("Homebrew owned by another macOS user than the one at the console: refused", async () => {
    const { deps, calls } = fakeDeps(base, { consoleUid: () => 502 });
    const result = await createBrewPackages(deps).apply(action());
    expect(result.outcome).toBe("failed");
    expect(result.detail).toStartWith("homebrew_owner_mismatch:");
    expect(calls).toHaveLength(0);
  });

  test("nobody at the console (the login window): Homebrew's owner is used", async () => {
    const { deps } = fakeDeps(
      (args, argv) => {
        if (args[0] === "info" && args[2] === "--formula") return ok(formulaInfo(false));
        if (args[0] === "info") return fail("no cask");
        if (args[0] === "install" || args[0] === "list") return ok();
        return base(args, argv);
      },
      { consoleUid: () => 0 },
    );
    expect((await createBrewPackages(deps).apply(action())).outcome).toBe("succeeded");
  });

  test("an installed package is upgraded (Ensure latest version)", async () => {
    const { deps, calls } = fakeDeps((args, argv) => {
      if (args[0] === "info" && args[2] === "--formula") return ok(formulaInfo(true));
      if (args[0] === "info") return fail("no cask");
      if (args[0] === "upgrade") return ok();
      if (args[0] === "list") return ok("hello 2.12.3\n");
      return base(args, argv);
    });
    const result = await createBrewPackages(deps).apply(action());
    expect(result.installedVersion).toBe("2.12.3");
    expect(has(calls, "upgrade", "--formula", "hello")).toBe(true);
    expect(calls.some((call) => call.args[0] === "install")).toBe(false);
  });

  test("uninstalls what is installed; nothing installed is a success", async () => {
    const installed = fakeDeps((args, argv) => {
      if (args[0] === "info" && args[2] === "--formula") return fail("no formula");
      if (args[0] === "info") return ok(caskInfo("1.0"));
      if (args[0] === "uninstall") return ok();
      return base(args, argv);
    });
    const removed = await createBrewPackages(installed.deps).apply(
      action({ op: "uninstall", packageName: "brew:foo" }),
    );
    expect(removed).toEqual({ id: "act-1", outcome: "succeeded", osUser: "kalle" });
    expect(has(installed.calls, "uninstall", "--cask", "foo")).toBe(true);
    // Uninstall never runs brew update.
    expect(installed.calls.some((call) => call.args[0] === "update")).toBe(false);

    const absent = fakeDeps((args, argv) => {
      if (args[0] === "info" && args[2] === "--formula") return ok(formulaInfo(false));
      if (args[0] === "info") return fail("no cask");
      return base(args, argv);
    });
    const nothing = await createBrewPackages(absent.deps).apply(action({ op: "uninstall" }));
    expect(nothing.outcome).toBe("succeeded");
    expect(absent.calls.some((call) => call.args[0] === "uninstall")).toBe(false);
  });

  test("refuses a pin, another manager, and a name that looks like a flag", async () => {
    const { deps, calls } = fakeDeps(base);
    const brew = createBrewPackages(deps);
    expect((await brew.apply(action({ versionPin: "1.0" }))).detail).toStartWith(
      "version_pin_not_installable:",
    );
    expect((await brew.apply(action({ packageName: "jq" }))).detail).toBe(
      "rejected an invalid package name",
    );
    expect((await brew.apply(action({ packageName: "mac:com.google.Chrome" }))).outcome).toBe(
      "failed",
    );
    expect(calls).toHaveLength(0);
  });

  test("an unknown name fails with not_found", async () => {
    const { deps } = fakeDeps((args, argv) =>
      args[0] === "info" ? fail("Error: No available formula") : base(args, argv),
    );
    const result = await createBrewPackages(deps).apply(action({ packageName: "brew:nope" }));
    expect(result.detail).toStartWith("not_found:");
  });

  test("never throws", async () => {
    const { deps } = fakeDeps(() => {
      throw new Error("boom");
    });
    const result = await createBrewPackages({
      ...deps,
      runner: {
        run: () => {
          throw new Error("boom");
        },
      },
    }).apply(action());
    expect(result).toEqual({ id: "act-1", outcome: "failed", detail: "boom" });
  });
});

describe("what Homebrew offers, for Ensure latest version", () => {
  test("brew outdated, read in the background, never brew update", async () => {
    const { deps, calls } = fakeDeps((args) =>
      args[0] === "outdated"
        ? ok(
            JSON.stringify({
              formulae: [
                { name: "hello", installed_versions: ["2.12.1"], current_version: "2.12.2" },
              ],
              casks: [{ name: "foo", installed_versions: ["1.0"], current_version: "1.1" }],
            }),
          )
        : null,
    );
    const brew = createBrewPackages(deps);
    const inventory = {
      installed: new Map<string, string | undefined>([
        ["brew:hello", "2.12.1"],
        ["brew:foo", "1.0"],
        ["brew:jq", "1.8.1"],
      ]),
      manual: [],
    };
    const allowed = ["brew:hello", "brew:foo", "brew:jq", "brew:absent", "mac:com.x"];
    // The first call starts the read and answers from nothing yet: installed means current.
    expect(brew.availableVersions(allowed, inventory)).toEqual({
      "brew:hello": "2.12.1",
      "brew:foo": "1.0",
      "brew:jq": "1.8.1",
    });
    await brew.settled();
    expect(brew.availableVersions(allowed, inventory)).toEqual({
      "brew:hello": "2.12.2",
      "brew:foo": "1.1",
      "brew:jq": "1.8.1",
    });
    expect(calls.map((call) => call.args[0])).toEqual(["outdated"]);
    expect(brew.availableVersions([], inventory)).toEqual({});
  });

  test("parses tap names and skips what it cannot read", () => {
    expect(
      parseBrewOutdated(
        JSON.stringify({
          formulae: [
            { name: "azure/kubelogin/kubelogin", current_version: "0.1.9" },
            { name: "bad", current_version: "a b\u0000" },
            { current_version: "1" },
          ],
        }),
      ),
    ).toEqual(new Map([["brew:kubelogin", "0.1.9"]]));
    expect(parseBrewOutdated("not json")).toBeNull();
  });
});

describe("parsing", () => {
  test("brew info: formula and cask, installed or not, root artifacts", () => {
    expect(parseBrewInfo(formulaInfo(true), "formula")).toEqual({
      kind: "formula",
      installed: true,
      rootArtifacts: [],
    });
    expect(parseBrewInfo(caskInfo(null, [{ installer: [{ script: "x" }] }]), "cask")).toEqual({
      kind: "cask",
      installed: false,
      rootArtifacts: ["installer"],
    });
    expect(parseBrewInfo(JSON.stringify({ formulae: [] }), "formula")).toBeNull();
    expect(parseBrewInfo("nope", "cask")).toBeNull();
  });

  test("failures are classified", () => {
    expect(brewFailure(null, "install x")).toStartWith("homebrew_missing:");
    expect(brewFailure({ ...fail("Error: x"), timedOut: true }, "install x")).toStartWith(
      "timeout:",
    );
    expect(brewFailure(fail("sudo: no askpass program specified"), "install x")).toStartWith(
      "needs_admin_password:",
    );
    expect(brewFailure(fail('Error: No available formula with the name "x"'), "install x")).toBe(
      'Error: No available formula with the name "x"',
    );
  });
});
