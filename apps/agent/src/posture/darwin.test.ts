import { describe, expect, test } from "bun:test";
import type { CommandResult, CommandRunner } from "../installed-packages";
import { cachedPosture, postureCollectorFor } from "./collector";
import {
  DARWIN_PENDING_UPDATES_INTERVAL_MS,
  MANAGED_SOFTWARE_UPDATE_PLIST,
  SOFTWARE_UPDATE_PLIST,
  autoUpdatesFrom,
  countMacUpdates,
  darwinPostureCollector,
  parseCsrutilStatus,
  parseFdesetupStatus,
  parseFirewallState,
  parseHardware,
  parsePlistBoolean,
  parseSoftwareUpdateList,
  parseSpctlStatus,
  parseSwVers,
  screenLockFrom,
} from "./darwin";

// Captured on a real Mac (Apple M1 Max, macOS 27.2.1), as a normal user, with LC_ALL=C.
// Serial and platform UUIDs replaced.

const SW_VERS = "ProductName:\t\tmacOS\nProductVersion:\t\t27.2.1\nBuildVersion:\t\t26B131\n";

const SYSTEM_PROFILER = `{
  "SPHardwareDataType" : [
    {
      "_name" : "hardware_overview",
      "activation_lock_status" : "activation_lock_enabled",
      "boot_rom_version" : "20457.41.3",
      "chip_type" : "Apple M1 Max",
      "machine_model" : "MacBookPro18,2",
      "machine_name" : "MacBook Pro",
      "model_number" : "Z14W002M0KS/A",
      "number_processors" : "proc 10:0:8:2",
      "os_loader_version" : "20457.41.3",
      "physical_memory" : "64 GB",
      "platform_UUID" : "00000000-0000-0000-0000-000000000000",
      "provisioning_UDID" : "00000000-000000000000000",
      "serial_number" : "TESTSERIAL1"
    }
  ]
}`;

const SOFTWAREUPDATE_CLT_ONLY = `Software Update Tool

Finding available software
Software Update found the following new or updated software:
* Label: Command Line Tools for Xcode 27.2-27.2
\tTitle: Command Line Tools for Xcode 27.2, Version: 27.2, Size: 521120KiB, Recommended: YES,
`;

// The same format with a point release, a major upgrade, Safari and a Background Security
// Improvement, the update kinds Apple ships.
const SOFTWAREUPDATE_MIXED = `Software Update Tool

Finding available software
Software Update found the following new or updated software:
* Label: macOS Tahoe 27.2.2-26B140
\tTitle: macOS Tahoe 27.2.2, Version: 27.2.2, Size: 1520120KiB, Recommended: YES, Action: restart,
* Label: macOS 28.0-27A300
\tTitle: macOS 28.0, Version: 28.0, Size: 9520120KiB, Recommended: YES, Action: restart,
* Label: Safari19.2-19622.2.11
\tTitle: Safari, Version: 19.2, Size: 190000KiB, Recommended: YES,
* Label: Background Security Improvement 27.2.1 (a)-26B131a
\tTitle: Background Security Improvement 27.2.1 (a), Version: 27.2.1 (a), Size: 90000KiB, Recommended: YES, Action: restart,
- Label: Command Line Tools for Xcode 27.2-27.2
\tTitle: Command Line Tools for Xcode 27.2, Version: 27.2, Size: 521120KiB, Recommended: NO,
`;

const SOFTWAREUPDATE_NONE = "Software Update Tool\n\nFinding available software\n";
const SOFTWAREUPDATE_NONE_STDERR = "No new software available.\n";

describe("darwin parsers", () => {
  test("sw_vers", () => {
    expect(parseSwVers(SW_VERS)).toEqual({ osName: "macOS", osVersion: "27.2.1" });
    expect(parseSwVers("")).toEqual({ osName: null, osVersion: null });
  });

  test("fdesetup status: on only when on and nothing in progress", () => {
    expect(parseFdesetupStatus("FileVault is On.\n")).toBe(true);
    expect(parseFdesetupStatus("FileVault is Off.\n")).toBe(false);
    expect(
      parseFdesetupStatus("FileVault is On.\nEncryption in progress: Percent completed = 42.1\n"),
    ).toBe(false);
    expect(parseFdesetupStatus("FileVault is Off.\nDecryption in progress\n")).toBe(false);
    expect(parseFdesetupStatus("something else")).toBeNull();
  });

  test("socketfilterfw: state 1 and 2 are on, 0 is off", () => {
    expect(parseFirewallState("Firewall is enabled. (State = 1)\n")).toBe(true);
    expect(
      parseFirewallState(
        "Firewall is blocking all non-essential incoming connections. (State = 2)",
      ),
    ).toBe(true);
    expect(parseFirewallState("Firewall is disabled. (State = 0)\n")).toBe(false);
    expect(parseFirewallState("Firewall is enabled.")).toBe(true);
    expect(parseFirewallState("")).toBeNull();
  });

  test("csrutil: a custom configuration is not on", () => {
    expect(parseCsrutilStatus("System Integrity Protection status: enabled.\n")).toBe(true);
    expect(parseCsrutilStatus("System Integrity Protection status: disabled.\n")).toBe(false);
    expect(
      parseCsrutilStatus(
        "System Integrity Protection status: enabled (Custom Configuration).\n\nConfiguration:\n\tKext Signing: disabled\n",
      ),
    ).toBe(false);
    expect(
      parseCsrutilStatus("System Integrity Protection status: unknown (Custom Configuration).\n"),
    ).toBe(false);
    expect(parseCsrutilStatus("csrutil: command not found")).toBeNull();
  });

  test("spctl", () => {
    expect(parseSpctlStatus("assessments enabled\n")).toBe(true);
    expect(parseSpctlStatus("assessments disabled\n")).toBe(false);
    expect(parseSpctlStatus("")).toBeNull();
  });

  test("system_profiler: serial and a readable model", () => {
    expect(parseHardware(SYSTEM_PROFILER)).toEqual({
      serialNumber: "TESTSERIAL1",
      model: "MacBook Pro (MacBookPro18,2)",
    });
    expect(parseHardware("not json")).toEqual({ serialNumber: null, model: null });
    expect(parseHardware('{"SPHardwareDataType":[]}')).toEqual({
      serialNumber: null,
      model: null,
    });
  });

  test("auto updates: macOS updates must install by themselves, nothing else switched off", () => {
    // A fresh Mac: no keys set. Installing macOS updates is off by default.
    expect(autoUpdatesFrom({})).toBe(false);
    expect(autoUpdatesFrom({ AutomaticallyInstallMacOSUpdates: true })).toBe(true);
    for (const off of [
      "AutomaticCheckEnabled",
      "AutomaticDownload",
      "CriticalUpdateInstall",
      "ConfigDataInstall",
    ] as const) {
      expect(autoUpdatesFrom({ AutomaticallyInstallMacOSUpdates: true, [off]: false })).toBe(false);
    }
  });

  test("plutil raw booleans", () => {
    expect(parsePlistBoolean("true\n")).toBe(true);
    expect(parsePlistBoolean("0")).toBe(false);
    expect(parsePlistBoolean("maybe")).toBeUndefined();
  });

  test("softwareupdate --list", () => {
    expect(parseSoftwareUpdateList(SOFTWAREUPDATE_CLT_ONLY)).toEqual([
      {
        label: "Command Line Tools for Xcode 27.2-27.2",
        title: "Command Line Tools for Xcode 27.2",
        version: "27.2",
      },
    ]);
    expect(
      parseSoftwareUpdateList(`${SOFTWAREUPDATE_NONE}\n${SOFTWAREUPDATE_NONE_STDERR}`),
    ).toEqual([]);
    expect(parseSoftwareUpdateList("Software Update Tool\n\nCannot connect\n")).toBeNull();
  });

  test("security updates: same-major macOS, Safari and security improvements; not tools or the next major", () => {
    const updates = parseSoftwareUpdateList(SOFTWAREUPDATE_MIXED) ?? [];
    expect(updates).toHaveLength(5);
    expect(countMacUpdates(updates, "27.2.1")).toEqual({
      pendingUpdates: 5,
      pendingSecurityUpdates: 3,
    });
    expect(
      countMacUpdates(parseSoftwareUpdateList(SOFTWAREUPDATE_CLT_ONLY) ?? [], "27.2.1"),
    ).toEqual({ pendingUpdates: 1, pendingSecurityUpdates: 0 });
    // OS version unknown: every macOS update counts. Better a finding to look at than a miss.
    expect(countMacUpdates(updates, null).pendingSecurityUpdates).toBe(4);
  });

  test("screen lock", () => {
    expect(
      screenLockFrom(
        "2026-12-08 10:21:01.713 sysadminctl[38618:20814001] screenLock delay is 60 seconds",
      ),
    ).toBe(true);
    expect(screenLockFrom("sysadminctl[1:2] screenLock delay is immediate")).toBe(true);
    expect(screenLockFrom("sysadminctl[1:2] screenLock is off")).toBe(false);
    expect(screenLockFrom("")).toBeNull();
  });
});

/** Answers each command from a table keyed by its full argv. */
function fakeRunner(answers: Record<string, CommandResult | null>): CommandRunner & {
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    async run(binary, args) {
      const key = [binary, ...args].join(" ");
      calls.push(key);
      return key in answers ? (answers[key] ?? null) : null;
    },
  };
}

const ok = (stdout: string, stderr = ""): CommandResult => ({ stdout, stderr, exitCode: 0 });
const noKey = (key: string, path: string): CommandResult => ({
  stdout: "",
  stderr: `${path}: Could not extract value, error: No value at that key path or invalid key path: ${key}\n`,
  exitCode: 1,
});

const plutil = (key: string, path: string) => `/usr/bin/plutil -extract ${key} raw -o - ${path}`;

function macAnswers(overrides: Record<string, CommandResult | null> = {}) {
  return {
    "/usr/bin/sw_vers": ok(SW_VERS),
    "/usr/bin/fdesetup status": ok("FileVault is On.\n"),
    "/usr/libexec/ApplicationFirewall/socketfilterfw --getglobalstate": ok(
      "Firewall is enabled. (State = 1)\n",
    ),
    "/usr/bin/csrutil status": ok("System Integrity Protection status: enabled.\n"),
    "/usr/sbin/spctl --status": ok("assessments enabled\n"),
    "/usr/sbin/system_profiler SPHardwareDataType -json": ok(SYSTEM_PROFILER),
    [plutil("AutomaticCheckEnabled", SOFTWARE_UPDATE_PLIST)]: noKey(
      "AutomaticCheckEnabled",
      SOFTWARE_UPDATE_PLIST,
    ),
    [plutil("AutomaticDownload", SOFTWARE_UPDATE_PLIST)]: ok("true\n"),
    [plutil("AutomaticallyInstallMacOSUpdates", SOFTWARE_UPDATE_PLIST)]: ok("true\n"),
    [plutil("CriticalUpdateInstall", SOFTWARE_UPDATE_PLIST)]: ok("true\n"),
    [plutil("ConfigDataInstall", SOFTWARE_UPDATE_PLIST)]: ok("true\n"),
    "/bin/launchctl asuser 501 /usr/bin/sudo -n -u #501 /usr/sbin/sysadminctl -screenLock status":
      ok("", "2026-12-08 sysadminctl[1:2] screenLock delay is immediate\n"),
    "/usr/sbin/softwareupdate --list": ok(SOFTWAREUPDATE_CLT_ONLY),
    ...overrides,
  };
}

describe("darwinPostureCollector", () => {
  test("reads every fact as root, the screen lock as the person at the console", async () => {
    const runner = fakeRunner(macAnswers());
    const collector = darwinPostureCollector({
      runner,
      fileExists: (path) => path === SOFTWARE_UPDATE_PLIST,
      consoleUid: () => 501,
      currentUid: () => 0,
    });
    expect(collector.platform).toBe("darwin");
    expect(collector.pendingUpdatesIntervalMs).toBe(DARWIN_PENDING_UPDATES_INTERVAL_MS);
    expect(await collector.readFacts()).toEqual({
      osName: "macOS",
      osVersion: "27.2.1",
      diskEncrypted: true,
      firewallEnabled: true,
      autoUpdatesEnabled: true,
      sipEnabled: true,
      gatekeeperEnabled: true,
      screenLockEnabled: true,
      serialNumber: "TESTSERIAL1",
      model: "MacBook Pro (MacBookPro18,2)",
    });
    expect(await collector.readPendingUpdates()).toEqual({
      pendingUpdates: 1,
      pendingSecurityUpdates: 0,
    });
    // Nothing that installs, downloads or changes a setting.
    for (const call of runner.calls) {
      expect(call).not.toMatch(/--install|--download|-i |-d |--background|--fetch|\s-w\s|write/);
    }
    // The managed file does not exist, so it was never read.
    expect(runner.calls.some((call) => call.includes(MANAGED_SOFTWARE_UPDATE_PLIST))).toBe(false);
  });

  test("a managed preference wins over the local one", async () => {
    const managedOff = Object.fromEntries(
      [
        "AutomaticCheckEnabled",
        "AutomaticDownload",
        "CriticalUpdateInstall",
        "ConfigDataInstall",
      ].map((key) => [
        plutil(key, MANAGED_SOFTWARE_UPDATE_PLIST),
        noKey(key, MANAGED_SOFTWARE_UPDATE_PLIST),
      ]),
    );
    const collector = darwinPostureCollector({
      runner: fakeRunner(
        macAnswers({
          ...managedOff,
          [plutil("AutomaticallyInstallMacOSUpdates", MANAGED_SOFTWARE_UPDATE_PLIST)]:
            ok("false\n"),
        }),
      ),
      fileExists: () => true,
      consoleUid: () => 501,
      currentUid: () => 0,
    });
    expect((await collector.readFacts()).autoUpdatesEnabled).toBe(false);
  });

  test("no preferences file at all: macOS defaults, which do not install macOS updates", async () => {
    const collector = darwinPostureCollector({
      runner: fakeRunner(macAnswers()),
      fileExists: () => false,
      consoleUid: () => null,
      currentUid: () => 0,
    });
    const facts = await collector.readFacts();
    expect(facts.autoUpdatesEnabled).toBe(false);
    // Nobody at the console: the screen lock cannot be read.
    expect(facts.screenLockEnabled).toBeNull();
  });

  test("what cannot be read is null, never false", async () => {
    const collector = darwinPostureCollector({
      runner: fakeRunner({}),
      fileExists: () => true,
      consoleUid: () => 501,
      currentUid: () => 0,
    });
    expect(await collector.readFacts()).toEqual({
      osName: null,
      osVersion: null,
      diskEncrypted: null,
      firewallEnabled: null,
      autoUpdatesEnabled: null,
      sipEnabled: null,
      gatekeeperEnabled: null,
      screenLockEnabled: null,
      serialNumber: null,
      model: null,
    });
    expect(await collector.readPendingUpdates()).toEqual({
      pendingUpdates: null,
      pendingSecurityUpdates: null,
    });
  });

  test("not root: only the console user's own agent reads the screen lock, directly", async () => {
    const answers = macAnswers({
      "/usr/sbin/sysadminctl -screenLock status": ok("", "sysadminctl[1:2] screenLock is off\n"),
    });
    const asUser = darwinPostureCollector({
      runner: fakeRunner(answers),
      fileExists: () => false,
      consoleUid: () => 501,
      currentUid: () => 501,
    });
    expect((await asUser.readFacts()).screenLockEnabled).toBe(false);
    const otherUser = darwinPostureCollector({
      runner: fakeRunner(answers),
      fileExists: () => false,
      consoleUid: () => 501,
      currentUid: () => 502,
    });
    expect((await otherUser.readFacts()).screenLockEnabled).toBeNull();
  });

  test("postureCollectorFor picks it on darwin", () => {
    expect(postureCollectorFor("darwin")?.platform).toBe("darwin");
    expect(postureCollectorFor("linux")?.platform).toBe("linux");
    expect(postureCollectorFor("win32")).toBeUndefined();
  });
});

describe("cachedPosture with a slow pending-updates read", () => {
  test("the report does not wait for it; the count arrives on a later call", async () => {
    let release: (() => void) | undefined;
    let reads = 0;
    const read = cachedPosture(
      {
        platform: "darwin",
        async readFacts() {
          return {
            osName: "macOS",
            osVersion: "27.2.1",
            diskEncrypted: true,
            firewallEnabled: true,
            autoUpdatesEnabled: true,
            sipEnabled: true,
            gatekeeperEnabled: true,
            screenLockEnabled: null,
            serialNumber: "S",
            model: "M",
          };
        },
        readPendingUpdates() {
          reads += 1;
          return new Promise((resolve) => {
            release = () => resolve({ pendingUpdates: 2, pendingSecurityUpdates: 1 });
          });
        },
      },
      { updatesWaitMs: 20 },
    );

    const first = await read();
    expect(first?.diskEncrypted).toBe(true);
    expect(first?.pendingUpdates).toBeNull();

    // Still running: a second call does not start another read.
    await read();
    expect(reads).toBe(1);

    release?.();
    await Bun.sleep(5);
    const later = await read();
    expect(later?.pendingSecurityUpdates).toBe(1);
    expect(reads).toBe(1);
  });
});
