/**
 * Posture on Linux. The agent runs as root, so every command here can read what it needs.
 * Every command is an argv array, never a shell string, and runs with `LC_ALL=C` so its
 * output is in the English this parser expects.
 *
 * - OS: `/etc/os-release`.
 * - Firewall: `ufw status`, else an nftables or iptables input chain that drops or rejects
 *   by default. See `firewallFrom`.
 * - Pending updates: `apt-get -s dist-upgrade`, a simulation. It reads the package lists the
 *   OS already has (Ubuntu refreshes them daily) and never refreshes them itself.
 * - Auto updates: unattended-upgrades installed, and switched on in apt's own config.
 * - Disk encryption: null. Azure encrypts managed disks below the VM, where the agent cannot
 *   see it. The control plane fills that in for Azure devices.
 */
import { existsSync, readFileSync } from "node:fs";
import type { CommandResult, CommandRunner } from "../installed-packages";
import type { PendingUpdates, PostureCollector, PostureFacts } from "./collector";

const OS_RELEASE_PATH = "/etc/os-release";
const UNATTENDED_UPGRADE_BINARY = "/usr/bin/unattended-upgrade";

/** Runs a command in the C locale. Null when the binary cannot be started. */
export const cLocaleRunner: CommandRunner = {
  async run(binary, args) {
    try {
      const proc = Bun.spawn([binary, ...args], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, LC_ALL: "C", LANG: "C" },
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { stdout, stderr, exitCode };
    } catch {
      return null;
    }
  },
};

/** `KEY=value` lines, quotes removed. */
export function parseOsRelease(text: string): { osName: string | null; osVersion: string | null } {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (!match?.[1]) continue;
    let value = (match[2] ?? "").trim();
    if (value.length >= 2 && (value.startsWith('"') || value.startsWith("'"))) {
      value = value.slice(1, -1);
    }
    values.set(match[1], value);
  }
  const osName = values.get("NAME") || values.get("ID") || null;
  const osVersion = values.get("VERSION_ID") || null;
  return { osName, osVersion };
}

/** `ufw status`: true when active, false when inactive, null for anything else. */
export function parseUfwStatus(stdout: string): boolean | null {
  const match = /^Status:\s*(\S+)/m.exec(stdout);
  if (!match) return null;
  if (match[1] === "active") return true;
  if (match[1] === "inactive") return false;
  return null;
}

/** A rule with no match: everything that reaches it is dropped or rejected. */
const TERMINAL_NFT_RULE = /^(counter( packets \d+ bytes \d+)? )?(drop|reject( with .+)?)$/;

/**
 * `nft list ruleset`: true when a chain on the input hook drops by default (`policy drop`),
 * or ends in a rule that drops or rejects everything left (firewalld does that). Chains on
 * other hooks do not count: Docker's forward rules are not a host firewall.
 */
export function nftablesBlocksInbound(ruleset: string): boolean {
  let inChain = false;
  let inputChain = false;
  for (const raw of ruleset.split("\n")) {
    const line = raw.trim();
    if (/^chain\s+\S+\s*\{$/.test(line)) {
      inChain = true;
      inputChain = false;
      continue;
    }
    if (!inChain) continue;
    if (line === "}") {
      inChain = false;
      inputChain = false;
      continue;
    }
    if (/\bhook input\b/.test(line)) {
      inputChain = true;
      if (/\bpolicy drop\b/.test(line)) return true;
      continue;
    }
    if (inputChain && TERMINAL_NFT_RULE.test(line)) return true;
  }
  return false;
}

/** `iptables -S INPUT`: true for a DROP policy, or a rule that drops or rejects everything. */
export function iptablesBlocksInbound(stdout: string): boolean {
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (line === "-P INPUT DROP") return true;
    if (/^-A INPUT -j (DROP|REJECT)( --reject-with \S+)?$/.test(line)) return true;
  }
  return false;
}

const succeeded = (result: CommandResult | null): result is CommandResult =>
  result !== null && result.exitCode === 0;

/**
 * True when anything blocks inbound traffic by default. False when at least one of ufw,
 * nftables or iptables could be read and none does. Null when none could be read at all,
 * e.g. in a container without the tools.
 */
export async function firewallFrom(runner: CommandRunner): Promise<boolean | null> {
  let readable = false;

  const ufw = await runner.run("ufw", ["status"]);
  if (succeeded(ufw)) {
    const active = parseUfwStatus(ufw.stdout);
    if (active === true) return true;
    if (active === false) readable = true;
  }

  const nft = await runner.run("nft", ["list", "ruleset"]);
  if (succeeded(nft)) {
    if (nftablesBlocksInbound(nft.stdout)) return true;
    readable = true;
  } else {
    // No nftables: an older system may still filter with legacy iptables.
    const iptables = await runner.run("iptables", ["-S", "INPUT"]);
    if (succeeded(iptables)) {
      if (iptablesBlocksInbound(iptables.stdout)) return true;
      readable = true;
    }
  }

  return readable ? false : null;
}

/**
 * `apt-get -s dist-upgrade` output: one `Inst` line per package it would upgrade or
 * install. A security update names a `-security` pocket among its sources, e.g.
 * `Inst libssl3 [3.0.2-0ubuntu1.10] (3.0.2-0ubuntu1.12 Ubuntu:22.04/jammy-updates,
 * Ubuntu:22.04/jammy-security [amd64])`.
 */
export function countPendingUpdates(stdout: string): {
  pendingUpdates: number;
  pendingSecurityUpdates: number;
} {
  let pendingUpdates = 0;
  let pendingSecurityUpdates = 0;
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("Inst ")) continue;
    pendingUpdates += 1;
    const sources = line.slice(line.indexOf("(") + 1);
    if (line.includes("(") && /security/i.test(sources)) pendingSecurityUpdates += 1;
  }
  return { pendingUpdates, pendingSecurityUpdates };
}

const OFF_VALUES = new Set(["", "0", "false", "no", "off", "never"]);

/**
 * `apt-config dump`: unattended-upgrades runs when both `APT::Periodic::Update-Package-Lists`
 * and `APT::Periodic::Unattended-Upgrade` are on. Apt treats a missing key as off.
 */
export function autoUpdatesFrom(aptConfigDump: string, unattendedInstalled: boolean): boolean {
  if (!unattendedInstalled) return false;
  const values = new Map<string, string>();
  for (const line of aptConfigDump.split("\n")) {
    const match = /^(APT::Periodic::[A-Za-z-]+)\s+"([^"]*)";$/.exec(line.trim());
    if (match?.[1]) values.set(match[1], (match[2] ?? "").toLowerCase());
  }
  const on = (key: string) => {
    const value = values.get(key);
    return value !== undefined && !OFF_VALUES.has(value);
  };
  return on("APT::Periodic::Update-Package-Lists") && on("APT::Periodic::Unattended-Upgrade");
}

export interface LinuxPostureDeps {
  runner?: CommandRunner;
  readFile?: (path: string) => string;
  fileExists?: (path: string) => boolean;
}

export function linuxPostureCollector(deps: LinuxPostureDeps = {}): PostureCollector {
  const runner = deps.runner ?? cLocaleRunner;
  const readFile = deps.readFile ?? ((path: string) => readFileSync(path, "utf-8"));
  const fileExists = deps.fileExists ?? existsSync;

  return {
    platform: "linux",

    async readFacts(): Promise<PostureFacts> {
      let os: { osName: string | null; osVersion: string | null } = {
        osName: null,
        osVersion: null,
      };
      try {
        os = parseOsRelease(readFile(OS_RELEASE_PATH));
      } catch {
        // No os-release: leave both null.
      }
      const [firewallEnabled, aptConfig] = await Promise.all([
        firewallFrom(runner).catch(() => null),
        runner.run("apt-config", ["dump"]).catch(() => null),
      ]);
      const autoUpdatesEnabled = succeeded(aptConfig)
        ? autoUpdatesFrom(aptConfig.stdout, fileExists(UNATTENDED_UPGRADE_BINARY))
        : null;
      return {
        ...os,
        diskEncrypted: null,
        firewallEnabled,
        autoUpdatesEnabled,
        sipEnabled: null,
        gatekeeperEnabled: null,
        screenLockEnabled: null,
        serialNumber: null,
        model: null,
      };
    },

    async readPendingUpdates(): Promise<PendingUpdates> {
      // `-s` simulates. NoLocking lets it run while apt holds its lock for something else.
      const result = await runner.run("apt-get", [
        "-s",
        "-o",
        "Debug::NoLocking=true",
        "dist-upgrade",
      ]);
      if (!succeeded(result)) return { pendingUpdates: null, pendingSecurityUpdates: null };
      return countPendingUpdates(result.stdout);
    },
  };
}
