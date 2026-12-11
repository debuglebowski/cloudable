import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandResult, CommandRunner } from "./installed-packages";
import {
  type MacInventory,
  cachedMacInventory,
  cleanVersion,
  macInventoryReader,
  macPackageVersions,
  parseBrewNames,
  parseBrewVersions,
} from "./mac-inventory";

// Captured on a real Mac (macOS 27.2, Homebrew 7.0), as the user who owns /opt/homebrew.
const BREW_FORMULAE = `act 0.2.84
ansible 13.2.0_1
jq 1.7.1
oniguruma 6.9.10
python@3.13 3.13.12_1
node 22.1.0 23.0.0
`;
const BREW_CASKS = `1password-cli 2.32.0
visual-studio-code 1.95.3,ddc367ed
docker 4.38.0,181591
`;
// `brew leaves --installed-on-request`: oniguruma came in for jq, python for ansible.
const BREW_ON_REQUEST = "act\nansible\njq\nnode\n";

// Captured on the same Mac, trimmed to watchman and a few others. `brew info --json=v2` says
// every one of these but python-setuptools was installed on request, folly and the rest of
// watchman's libraries included. Only the leaves were.
const WATCHMAN_FORMULAE = `edencommon 2026.01.12.00
fb303 2026.01.12.00
fbthrift 2026.01.12.00
fizz 2026.01.12.00
folly 2026.01.12.00
gh 2.100.0
git 2.52.0_1
glib 2.90.2 2.86.3
kubelogin 0.2.17
pixman 0.46.4
python-setuptools 80.9.0_1
wangle 2026.01.12.00
watchman 2026.01.12.00
`;
// `brew list --installed-on-request --formula` on that Mac: the flag the agent no longer trusts.
const WATCHMAN_LIST_ON_REQUEST =
  "edencommon\nfb303\nfbthrift\nfizz\nfolly\ngh\ngit\nglib\nkubelogin\npixman\nwangle\nwatchman\n";
// `brew leaves --installed-on-request`: a tap's formula keeps its tap.
const WATCHMAN_LEAVES = "azure/kubelogin/kubelogin\ngh\ngit\nwatchman\n";
// `brew leaves`: also python-setuptools, a dependency nothing needs any more.
const WATCHMAN_ALL_LEAVES = "azure/kubelogin/kubelogin\ngh\ngit\npython-setuptools\nwatchman\n";

/** An `Info.plist` as Xcode writes it, trimmed. */
const CHROME_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleDisplayName</key>
\t<string>Google Chrome</string>
\t<key>CFBundleIdentifier</key>
\t<string>com.google.Chrome</string>
\t<key>CFBundleShortVersionString</key>
\t<string>138.0.7204.101</string>
\t<key>CFBundleURLTypes</key>
\t<array>
\t\t<dict>
\t\t\t<key>CFBundleURLName</key>
\t\t\t<string>Web site URL</string>
\t\t</dict>
\t</array>
</dict>
</plist>
`;

const ok = (stdout: string): CommandResult => ({ stdout, stderr: "", exitCode: 0 });
const noKey = (plist: string, key: string): CommandResult => ({
  stdout: "",
  stderr: `${plist}: Could not extract value, error: No value at that key path or invalid key path: ${key}`,
  exitCode: 1,
});

interface FakeApp {
  bundleId?: string;
  version?: string;
}

/**
 * A Mac in memory: what `/Applications` holds, and what each command prints. Records every
 * command, so a test can check how Homebrew was run.
 */
function fakeMac(options: {
  apps: Record<string, FakeApp | Record<string, FakeApp>>;
  brew?: {
    path?: string;
    owner: number;
    formulae?: CommandResult | null;
    casks?: CommandResult | null;
    /** `brew list --installed-on-request --formula`. The agent must not use it. */
    listOnRequest?: CommandResult | null;
    leaves?: CommandResult | null;
    allLeaves?: CommandResult | null;
  };
  uid?: number;
}) {
  const calls: string[][] = [];
  const dirs = new Map<string, string[]>();
  const plists = new Map<string, FakeApp>();
  dirs.set("/Applications", Object.keys(options.apps));
  for (const [name, entry] of Object.entries(options.apps)) {
    if (name.endsWith(".app")) {
      plists.set(`/Applications/${name}/Contents/Info.plist`, entry as FakeApp);
    } else {
      const folder = entry as Record<string, FakeApp>;
      dirs.set(`/Applications/${name}`, Object.keys(folder));
      for (const [inner, app] of Object.entries(folder)) {
        plists.set(`/Applications/${name}/${inner}/Contents/Info.plist`, app);
      }
    }
  }
  const brewPath = options.brew?.path ?? "/opt/homebrew/bin/brew";
  const runner: CommandRunner = {
    async run(binary, args) {
      calls.push([binary, ...args]);
      if (binary === "/usr/bin/plutil") {
        const [, key, , , , plist] = args as string[];
        const app = plists.get(plist as string);
        if (!app) return { stdout: "", stderr: "no such file", exitCode: 1 };
        const value = key === "CFBundleIdentifier" ? app.bundleId : app.version;
        return value === undefined ? noKey(plist as string, key as string) : ok(`${value}\n`);
      }
      const brewAt = args.indexOf(brewPath);
      if (brewAt >= 0 && options.brew) {
        const brewArgs = args.slice(brewAt + 1).join(" ");
        if (brewArgs === "list --versions --formula") return options.brew.formulae ?? null;
        if (brewArgs === "list --versions --cask") return options.brew.casks ?? null;
        if (brewArgs === "list --installed-on-request --formula")
          return options.brew.listOnRequest ?? null;
        if (brewArgs === "leaves --installed-on-request") return options.brew.leaves ?? null;
        if (brewArgs === "leaves") return options.brew.allLeaves ?? null;
      }
      return null;
    },
  };
  const read = macInventoryReader({
    runner,
    listDir: (path) => {
      const names = dirs.get(path);
      if (!names) throw new Error(`ENOENT ${path}`);
      return [...names];
    },
    isDirectory: (path) =>
      dirs.has(path) || [...plists.keys()].some((p) => p.startsWith(`${path}/Contents/`)),
    ownerUid: (path) => (options.brew && path === brewPath ? options.brew.owner : null),
    currentUid: () => options.uid ?? 0,
  });
  return { read, calls };
}

const APPS = {
  "Google Chrome.app": { bundleId: "com.google.Chrome", version: "138.0.7204.101" },
  "Safari.app": { bundleId: "com.apple.Safari", version: "27.2" },
  "Xcode.app": { bundleId: "com.apple.dt.Xcode", version: "26.0" },
  // A second Xcode: one entry, the first by path.
  "Xcode-16.3.0.app": { bundleId: "com.apple.dt.Xcode", version: "16.3" },
  // No bundle id: skipped.
  "Broken.app": {},
  // Not an app, and not a folder of apps.
  "README.txt": {},
  Utilities: { "Some Tool.app": { bundleId: "com.example.tool", version: "2.0" } },
  Setapp: { "Bartender.app": { bundleId: "com.surteesstudios.Bartender" } },
} as Record<string, FakeApp | Record<string, FakeApp>>;

describe("Mac apps", () => {
  test("bundle ids and versions, one folder down, duplicates once, no bundle id skipped", async () => {
    const { read } = fakeMac({ apps: APPS });
    const inventory = await read();
    expect(inventory).not.toBeNull();
    expect([...(inventory as MacInventory).installed]).toEqual([
      ["mac:com.apple.Safari", "27.2"],
      ["mac:com.apple.dt.Xcode", "16.3"],
      ["mac:com.example.tool", "2.0"],
      ["mac:com.google.Chrome", "138.0.7204.101"],
      ["mac:com.surteesstudios.Bartender", undefined],
    ]);
    // Apps are installed on purpose. Apple's are flagged by the control plane, not here.
    expect(inventory?.manual).toEqual([...(inventory as MacInventory).installed.keys()]);
  });

  test("no /Applications: nothing reported, rather than nothing installed", async () => {
    const read = macInventoryReader({
      runner: { run: async () => null },
      listDir: () => {
        throw new Error("EACCES");
      },
      ownerUid: () => null,
    });
    expect(await read()).toBeNull();
  });

  test("a bundle id that is not a valid name is skipped", async () => {
    const { read } = fakeMac({
      apps: { "Odd.app": { bundleId: "com.odd app/$(x)" }, "Fine.app": { bundleId: "com.fine" } },
    });
    expect([...((await read())?.installed.keys() ?? [])]).toEqual(["mac:com.fine"]);
  });
});

describe("Homebrew", () => {
  test("as root, runs brew as its owner through sudo, and never as root", async () => {
    const { read, calls } = fakeMac({
      apps: {},
      uid: 0,
      brew: {
        owner: 501,
        formulae: ok(BREW_FORMULAE),
        casks: ok(BREW_CASKS),
        leaves: ok(BREW_ON_REQUEST),
      },
    });
    const inventory = (await read()) as MacInventory;
    const brewCalls = calls.filter((c) => c.includes("/opt/homebrew/bin/brew"));
    expect(brewCalls.length).toBe(3);
    for (const call of brewCalls) {
      expect(call.slice(0, 6)).toEqual(["/usr/bin/sudo", "-n", "-H", "-u", "#501", "/usr/bin/env"]);
      expect(call).toContain("HOMEBREW_NO_AUTO_UPDATE=1");
    }
    expect(inventory.installed.get("brew:jq")).toBe("1.7.1");
    expect(inventory.installed.get("brew:node")).toBe("23.0.0");
    expect(inventory.installed.get("brew:python@3.13")).toBe("3.13.12_1");
    expect(inventory.installed.get("brew:visual-studio-code")).toBe("1.95.3,ddc367ed");
    // Dependencies are installed, not installed on purpose.
    expect(inventory.installed.has("brew:oniguruma")).toBe(true);
    expect(inventory.manual).toEqual([
      "brew:1password-cli",
      "brew:act",
      "brew:ansible",
      "brew:docker",
      "brew:jq",
      "brew:node",
      "brew:visual-studio-code",
    ]);
  });

  test("as the owner, runs brew directly", async () => {
    const { read, calls } = fakeMac({
      apps: {},
      uid: 501,
      brew: { owner: 501, formulae: ok("jq 1.7.1\n"), casks: ok(""), leaves: ok("jq\n") },
    });
    expect((await read())?.manual).toEqual(["brew:jq"]);
    const brewCalls = calls.filter((c) => c.includes("/opt/homebrew/bin/brew"));
    expect(brewCalls.every((c) => c[0] === "/usr/bin/env")).toBe(true);
  });

  test("neither root nor the owner, or a root-owned Homebrew: not run", async () => {
    for (const [uid, owner] of [
      [502, 501],
      [0, 0],
    ] as const) {
      const { read, calls } = fakeMac({
        apps: { "Fine.app": { bundleId: "com.fine" } },
        uid,
        brew: { owner, formulae: ok("jq 1.7.1\n"), casks: ok("") },
      });
      expect([...((await read())?.installed.keys() ?? [])]).toEqual(["mac:com.fine"]);
      expect(calls.some((c) => c.includes("/opt/homebrew/bin/brew"))).toBe(false);
    }
  });

  test("no Homebrew: nothing for brew, and no error", async () => {
    const { read, calls } = fakeMac({ apps: { "Fine.app": { bundleId: "com.fine" } } });
    const inventory = await read();
    expect([...(inventory?.installed.keys() ?? [])]).toEqual(["mac:com.fine"]);
    expect(calls.every((c) => c[0] === "/usr/bin/plutil")).toBe(true);
  });

  test("Homebrew in /usr/local is found too", async () => {
    const { read } = fakeMac({
      apps: {},
      brew: { path: "/usr/local/bin/brew", owner: 501, formulae: ok("jq 1.7.1\n"), casks: ok("") },
    });
    expect([...((await read())?.installed.keys() ?? [])]).toEqual(["brew:jq"]);
  });

  test("a dependency flagged on request but not a leaf is not counted on its own", async () => {
    const { read, calls } = fakeMac({
      apps: {},
      brew: {
        owner: 501,
        formulae: ok(WATCHMAN_FORMULAE),
        casks: ok(""),
        listOnRequest: ok(WATCHMAN_LIST_ON_REQUEST),
        leaves: ok(WATCHMAN_LEAVES),
      },
    });
    const inventory = (await read()) as MacInventory;
    // folly, fizz, glib and the rest are installed, and judged through watchman.
    expect(inventory.installed.size).toBe(13);
    expect(inventory.installed.get("brew:folly")).toBe("2026.01.12.00");
    expect(inventory.manual).toEqual(["brew:gh", "brew:git", "brew:kubelogin", "brew:watchman"]);
    expect(calls.some((c) => c.join(" ").includes("list --installed-on-request"))).toBe(false);
  });

  test("older Homebrew without the flag: every leaf", async () => {
    const { read } = fakeMac({
      apps: {},
      brew: {
        owner: 501,
        formulae: ok(WATCHMAN_FORMULAE),
        casks: ok(""),
        leaves: {
          stdout: "",
          stderr: "Error: invalid option: --installed-on-request",
          exitCode: 1,
        },
        allLeaves: ok(WATCHMAN_ALL_LEAVES),
      },
    });
    expect((await read())?.manual).toEqual([
      "brew:gh",
      "brew:git",
      "brew:kubelogin",
      "brew:python-setuptools",
      "brew:watchman",
    ]);
  });

  test("when nothing says what was asked for, every formula counts", async () => {
    const { read } = fakeMac({
      apps: {},
      brew: { owner: 501, formulae: ok("jq 1.7.1\noniguruma 6.9.10\n"), casks: ok("") },
    });
    expect((await read())?.manual).toEqual(["brew:jq", "brew:oniguruma"]);
  });

  test("a failed brew list reports the apps alone", async () => {
    const { read } = fakeMac({
      apps: { "Fine.app": { bundleId: "com.fine" } },
      brew: { owner: 501, formulae: { stdout: "", stderr: "boom", exitCode: 1 }, casks: null },
    });
    expect([...((await read())?.installed.keys() ?? [])]).toEqual(["mac:com.fine"]);
  });
});

describe("parsers", () => {
  test("brew list --versions", () => {
    expect([...parseBrewVersions(BREW_FORMULAE)]).toEqual([
      ["brew:act", "0.2.84"],
      ["brew:ansible", "13.2.0_1"],
      ["brew:jq", "1.7.1"],
      ["brew:oniguruma", "6.9.10"],
      ["brew:python@3.13", "3.13.12_1"],
      ["brew:node", "23.0.0"],
    ]);
    expect([...parseBrewVersions("bad$name 1.0\n\nok\n")]).toEqual([["brew:ok", undefined]]);
  });

  test("names", () => {
    expect(parseBrewNames(BREW_ON_REQUEST)).toEqual([
      "brew:act",
      "brew:ansible",
      "brew:jq",
      "brew:node",
    ]);
    // The tap is dropped: `brew list` names it `kubelogin`.
    expect(parseBrewNames(WATCHMAN_LEAVES)).toEqual([
      "brew:kubelogin",
      "brew:gh",
      "brew:git",
      "brew:watchman",
    ]);
  });

  test("versions are one printable line, bounded", () => {
    expect(cleanVersion(" 1.2.3 \n")).toBe("1.2.3");
    expect(cleanVersion("")).toBeUndefined();
    expect(cleanVersion("x".repeat(65))).toBeUndefined();
    expect(cleanVersion("1.0\u0000")).toBeUndefined();
    expect(cleanVersion("16.3 (beta)")).toBe("16.3 (beta)");
  });

  test("versions for allowed names only", () => {
    const inventory: MacInventory = {
      installed: new Map([
        ["mac:com.google.Chrome", "138.0"],
        ["brew:jq", "1.7.1"],
        ["brew:oniguruma", undefined],
      ]),
      manual: [],
    };
    expect(macPackageVersions(["brew:jq", "brew:oniguruma", "curl"], inventory)).toEqual({
      "brew:jq": "1.7.1",
    });
  });
});

describe("cache", () => {
  test("read at most once an hour; a failed read is tried again and keeps the last answer", async () => {
    let clock = 0;
    let reads = 0;
    let fail = false;
    const first: MacInventory = { installed: new Map([["brew:jq", "1"]]), manual: ["brew:jq"] };
    const cached = cachedMacInventory(
      async () => {
        reads += 1;
        return fail ? null : first;
      },
      60 * 60 * 1000,
      () => clock,
    );
    expect(await cached()).toBe(first);
    clock += 59 * 60 * 1000;
    expect(await cached()).toBe(first);
    expect(reads).toBe(1);
    clock += 2 * 60 * 1000;
    fail = true;
    expect(await cached()).toBe(first);
    expect(reads).toBe(2);
    expect(await cached()).toBe(first);
    expect(reads).toBe(3);
  });

  test("a first read that fails is null", async () => {
    expect(await cachedMacInventory(async () => null)()).toBeNull();
  });
});

// The real `plutil`, on an XML and a binary Info.plist. Only on a Mac.
describe.skipIf(process.platform !== "darwin")("real plutil (macOS only)", () => {
  test("reads XML and binary plists alike", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mac-inventory-"));
    try {
      for (const [app, format] of [
        ["Chrome.app", "xml1"],
        ["Binary.app", "binary1"],
      ] as const) {
        mkdirSync(join(dir, app, "Contents"), { recursive: true });
        const plist = join(dir, app, "Contents", "Info.plist");
        writeFileSync(
          plist,
          format === "xml1" ? CHROME_PLIST : CHROME_PLIST.replace("com.google.Chrome", "com.x.bin"),
        );
        if (format === "binary1") {
          const converted = Bun.spawnSync(["/usr/bin/plutil", "-convert", "binary1", plist]);
          expect(converted.exitCode).toBe(0);
        }
      }
      const read = macInventoryReader({ applicationsDir: dir, ownerUid: () => null });
      const inventory = await read();
      expect([...(inventory?.installed ?? [])]).toEqual([
        ["mac:com.google.Chrome", "138.0.7204.101"],
        ["mac:com.x.bin", "138.0.7204.101"],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
