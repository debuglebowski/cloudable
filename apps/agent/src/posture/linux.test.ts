import { describe, expect, test } from "bun:test";
import type { CommandResult, CommandRunner } from "../installed-packages";
import { cachedPosture, sanitizePosture } from "./collector";
import {
  autoUpdatesFrom,
  countPendingUpdates,
  firewallFrom,
  iptablesBlocksInbound,
  linuxPostureCollector,
  nftablesBlocksInbound,
  parseOsRelease,
  parseUfwStatus,
} from "./linux";

// Captured output, trimmed to the lines that matter.

const UBUNTU_2404_OS_RELEASE = `PRETTY_NAME="Ubuntu 24.04.1 LTS"
NAME="Ubuntu"
VERSION_ID="24.04"
VERSION="24.04.1 LTS (Noble Numbat)"
VERSION_CODENAME=noble
ID=ubuntu
ID_LIKE=debian
HOME_URL="https://www.ubuntu.com/"
`;

const UFW_ACTIVE = `Status: active

To                         Action      From
--                         ------      ----
22/tcp                     DENY        Anywhere
`;

const UFW_INACTIVE = "Status: inactive\n";

// A stock Azure Ubuntu VM with Docker: only Docker's own chains, none on the input hook.
const NFT_DOCKER_ONLY = `table ip nat {
	chain DOCKER {
		iifname "docker0" counter packets 0 bytes 0 return
	}
	chain PREROUTING {
		type nat hook prerouting priority dstnat; policy accept;
		fib daddr type local counter packets 12 bytes 720 jump DOCKER
	}
}
table ip filter {
	chain DOCKER {
	}
	chain FORWARD {
		type filter hook forward priority filter; policy drop;
		counter packets 0 bytes 0 jump DOCKER-USER
	}
	chain INPUT {
		type filter hook input priority filter; policy accept;
	}
}
`;

const NFT_POLICY_DROP = `table inet filter {
	chain input {
		type filter hook input priority filter; policy drop;
		ct state established,related accept
		iif "lo" accept
	}
	chain forward {
		type filter hook forward priority filter; policy accept;
	}
}
`;

// firewalld: the input chain accepts by default and rejects what is left at the end.
const NFT_FIREWALLD = `table inet firewalld {
	chain filter_INPUT {
		type filter hook input priority filter + 10; policy accept;
		ct state { established, related } accept
		iifname "lo" accept
		jump filter_INPUT_ZONES
		reject with icmpx admin-prohibited
	}
}
`;

const APT_SIMULATE = `NOTE: This is only a simulation!
      apt-get needs root privileges for real execution.
Reading package lists...
Building dependency tree...
Reading state information...
Calculating upgrade...
The following packages will be upgraded:
  libssl3 openssl tzdata
3 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.
Inst libssl3 [3.0.13-0ubuntu3.1] (3.0.13-0ubuntu3.4 Ubuntu:24.04/noble-updates, Ubuntu:24.04/noble-security [amd64])
Inst openssl [3.0.13-0ubuntu3.1] (3.0.13-0ubuntu3.4 Ubuntu:24.04/noble-updates, Ubuntu:24.04/noble-security [amd64])
Inst tzdata [2024a-3ubuntu1.1] (2024b-0ubuntu0.24.04 Ubuntu:24.04/noble-updates [all])
Conf libssl3 (3.0.13-0ubuntu3.4 Ubuntu:24.04/noble-updates, Ubuntu:24.04/noble-security [amd64])
Conf openssl (3.0.13-0ubuntu3.4 Ubuntu:24.04/noble-updates, Ubuntu:24.04/noble-security [amd64])
Conf tzdata (2024b-0ubuntu0.24.04 Ubuntu:24.04/noble-updates [all])
`;

const APT_SIMULATE_NOTHING = `Reading package lists...
Building dependency tree...
Reading state information...
Calculating upgrade...
0 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.
`;

// Ubuntu's own /etc/apt/apt.conf.d/20auto-upgrades, as apt-config prints it.
const APT_CONFIG_AUTO = `APT "";
APT::Architecture "amd64";
APT::Periodic "";
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
Unattended-Upgrade "";
Unattended-Upgrade::Allowed-Origins "";
`;

const APT_CONFIG_OFF = `APT "";
APT::Periodic "";
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "0";
`;

/** A runner that answers from a table keyed by "binary args". Anything else is "not found". */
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

const ok = (stdout: string): CommandResult => ({ stdout, exitCode: 0 });

describe("os-release", () => {
  test("Ubuntu", () => {
    expect(parseOsRelease(UBUNTU_2404_OS_RELEASE)).toEqual({
      osName: "Ubuntu",
      osVersion: "24.04",
    });
  });

  test("missing keys are null", () => {
    expect(parseOsRelease("ID=alpine\n")).toEqual({ osName: "alpine", osVersion: null });
    expect(parseOsRelease("")).toEqual({ osName: null, osVersion: null });
  });
});

describe("firewall", () => {
  test("ufw status", () => {
    expect(parseUfwStatus(UFW_ACTIVE)).toBe(true);
    expect(parseUfwStatus(UFW_INACTIVE)).toBe(false);
    expect(parseUfwStatus("ERROR: You need to be root to run this script")).toBeNull();
  });

  test("nftables input chains", () => {
    expect(nftablesBlocksInbound(NFT_POLICY_DROP)).toBe(true);
    expect(nftablesBlocksInbound(NFT_FIREWALLD)).toBe(true);
    // Docker's forward chain drops by default; that is not a host firewall.
    expect(nftablesBlocksInbound(NFT_DOCKER_ONLY)).toBe(false);
    expect(nftablesBlocksInbound("")).toBe(false);
  });

  test("iptables", () => {
    expect(iptablesBlocksInbound("-P INPUT DROP\n-A INPUT -i lo -j ACCEPT\n")).toBe(true);
    expect(
      iptablesBlocksInbound(
        "-P INPUT ACCEPT\n-A INPUT -j REJECT --reject-with icmp-host-prohibited\n",
      ),
    ).toBe(true);
    expect(iptablesBlocksInbound("-P INPUT ACCEPT\n-A INPUT -p tcp --dport 22 -j DROP\n")).toBe(
      false,
    );
  });

  test("ufw active wins without asking anything else", async () => {
    const runner = fakeRunner({ "ufw status": ok(UFW_ACTIVE) });
    expect(await firewallFrom(runner)).toBe(true);
    expect(runner.calls).toEqual(["ufw status"]);
  });

  test("ufw inactive, nftables with an input drop policy", async () => {
    const runner = fakeRunner({
      "ufw status": ok(UFW_INACTIVE),
      "nft list ruleset": ok(NFT_POLICY_DROP),
    });
    expect(await firewallFrom(runner)).toBe(true);
  });

  test("the stock Azure VM: ufw inactive, only Docker's rules", async () => {
    const runner = fakeRunner({
      "ufw status": ok(UFW_INACTIVE),
      "nft list ruleset": ok(NFT_DOCKER_ONLY),
    });
    expect(await firewallFrom(runner)).toBe(false);
  });

  test("no nft: falls back to iptables", async () => {
    const runner = fakeRunner({ "iptables -S INPUT": ok("-P INPUT DROP\n") });
    expect(await firewallFrom(runner)).toBe(true);
    expect(runner.calls).toEqual(["ufw status", "nft list ruleset", "iptables -S INPUT"]);
  });

  test("nothing readable is null, not false", async () => {
    expect(await firewallFrom(fakeRunner({}))).toBeNull();
    const failing = fakeRunner({ "nft list ruleset": { stdout: "", exitCode: 1 } });
    expect(await firewallFrom(failing)).toBeNull();
  });
});

describe("pending updates", () => {
  test("counts upgrades, and the ones from a security pocket", () => {
    expect(countPendingUpdates(APT_SIMULATE)).toEqual({
      pendingUpdates: 3,
      pendingSecurityUpdates: 2,
    });
    expect(countPendingUpdates(APT_SIMULATE_NOTHING)).toEqual({
      pendingUpdates: 0,
      pendingSecurityUpdates: 0,
    });
  });

  test("a simulation that fails is null", async () => {
    const collector = linuxPostureCollector({
      runner: fakeRunner({
        "apt-get -s -o Debug::NoLocking=true dist-upgrade": { stdout: "", exitCode: 100 },
      }),
    });
    expect(await collector.readPendingUpdates()).toEqual({
      pendingUpdates: null,
      pendingSecurityUpdates: null,
    });
  });
});

describe("auto updates", () => {
  test("Ubuntu's default 20auto-upgrades", () => {
    expect(autoUpdatesFrom(APT_CONFIG_AUTO, true)).toBe(true);
  });

  test("switched off, or not installed", () => {
    expect(autoUpdatesFrom(APT_CONFIG_OFF, true)).toBe(false);
    expect(autoUpdatesFrom(APT_CONFIG_AUTO, false)).toBe(false);
    expect(autoUpdatesFrom('APT "";\n', true)).toBe(false);
  });
});

describe("linux collector", () => {
  test("a stock Ubuntu VM", async () => {
    const collector = linuxPostureCollector({
      runner: fakeRunner({
        "ufw status": ok(UFW_INACTIVE),
        "nft list ruleset": ok(NFT_DOCKER_ONLY),
        "apt-config dump": ok(APT_CONFIG_AUTO),
        "apt-get -s -o Debug::NoLocking=true dist-upgrade": ok(APT_SIMULATE),
      }),
      readFile: (path) =>
        path === "/proc/sys/kernel/osrelease" ? "7.0.0-1020-azure\n" : UBUNTU_2404_OS_RELEASE,
      fileExists: (path) => path === "/usr/bin/unattended-upgrade",
    });
    expect(await collector.readFacts()).toEqual({
      osName: "Ubuntu",
      osVersion: "24.04",
      diskEncrypted: null,
      firewallEnabled: false,
      autoUpdatesEnabled: true,
      sipEnabled: null,
      gatekeeperEnabled: null,
      screenLockEnabled: null,
      serialNumber: null,
      model: null,
      kernelRelease: "7.0.0-1020-azure",
    });
    expect(await collector.readPendingUpdates()).toEqual({
      pendingUpdates: 3,
      pendingSecurityUpdates: 2,
    });
  });

  test("a container with none of the tools reads null, not off", async () => {
    const collector = linuxPostureCollector({
      runner: fakeRunner({}),
      readFile: () => {
        throw new Error("ENOENT");
      },
      fileExists: () => false,
    });
    const facts = await collector.readFacts();
    expect(facts.osName).toBeNull();
    expect(facts.firewallEnabled).toBeNull();
    expect(facts.autoUpdatesEnabled).toBeNull();
    expect(facts.kernelRelease).toBeNull();
  });
});

describe("cachedPosture", () => {
  test("cheap facts every interval, pending updates far less often, and again on demand", async () => {
    let facts = 0;
    let updates = 0;
    let clock = 0;
    const read = cachedPosture(
      {
        platform: "linux",
        async readFacts() {
          facts += 1;
          return {
            osName: "Ubuntu",
            osVersion: "24.04",
            diskEncrypted: null,
            firewallEnabled: true,
            autoUpdatesEnabled: true,
            sipEnabled: null,
            gatekeeperEnabled: null,
            screenLockEnabled: null,
            serialNumber: null,
            model: null,
          };
        },
        async readPendingUpdates() {
          updates += 1;
          return { pendingUpdates: 4, pendingSecurityUpdates: 1 };
        },
      },
      { now: () => clock, factsIntervalMs: 100, updatesIntervalMs: 1000 },
    );

    const first = await read();
    expect(first?.platform).toBe("linux");
    expect(first?.pendingSecurityUpdates).toBe(1);
    expect([facts, updates]).toEqual([1, 1]);

    clock = 50;
    await read();
    expect([facts, updates]).toEqual([1, 1]);

    clock = 150;
    await read();
    expect([facts, updates]).toEqual([2, 1]);

    read.invalidateUpdates();
    await read();
    expect([facts, updates]).toEqual([2, 2]);
  });

  test("no collector for this OS: no posture at all", async () => {
    expect(await cachedPosture(undefined)()).toBeUndefined();
  });

  test("a collector that throws still yields the facts it has", async () => {
    const read = cachedPosture({
      platform: "linux",
      async readFacts() {
        throw new Error("boom");
      },
      async readPendingUpdates() {
        return { pendingUpdates: 0, pendingSecurityUpdates: 0 };
      },
    });
    expect(await read()).toBeUndefined();
  });
});

describe("sanitizePosture", () => {
  test("odd values become null instead of failing the report", () => {
    const sanitized = sanitizePosture({
      collectedAt: "2026-12-08T00:00:00.000Z",
      platform: "linux",
      osName: `  ${"x".repeat(500)}  `,
      osVersion: "   ",
      diskEncrypted: null,
      firewallEnabled: "yes" as unknown as boolean,
      pendingUpdates: -1,
      pendingSecurityUpdates: 1.5,
      autoUpdatesEnabled: true,
      sipEnabled: null,
      gatekeeperEnabled: null,
      screenLockEnabled: null,
      serialNumber: null,
      model: null,
    });
    expect(sanitized.osName).toHaveLength(128);
    expect(sanitized.osVersion).toBeNull();
    expect(sanitized.firewallEnabled).toBeNull();
    expect(sanitized.pendingUpdates).toBeNull();
    expect(sanitized.pendingSecurityUpdates).toBeNull();
    expect(sanitized.autoUpdatesEnabled).toBe(true);
  });
});
