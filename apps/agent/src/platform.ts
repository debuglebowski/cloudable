/**
 * What the agent does on each OS. One binary per OS and CPU, one place that says which parts
 * run where. Linux is the cloud device: everything. macOS is a person's laptop: it attests,
 * polls, reports posture, its software inventory and its vulnerability scan, and updates
 * itself. The one thing it changes on the Mac is Homebrew software, through recorded package
 * actions (`brew-package-actions.ts`).
 *
 * Skipped on a Mac, and why:
 * - Packages other than Homebrew (apt, Nix, npm/pipx/cargo inventory and actions, apt
 *   repositories): a Mac has none of them. The control plane sends a Mac only `brew:` actions.
 * - Trivy: the bundled scanner is a Linux build, and scans Linux packages. A Mac scans its
 *   Homebrew formulae with the owner's own `brew vulns` instead (`vulnerability-scan/brew-scan.ts`).
 * - Tunnel signal: there is no tunnel daemon on a Mac. No terminal, files or SSH to a laptop.
 * - Hardening baseline: the stamp comes from the Linux hardening script at first boot.
 * - Volume usage: it sizes cloud snapshots. A laptop has none.
 * - Open ports and access methods: read from `/proc`, which a Mac does not have.
 */
export interface AgentPlatform {
  /** apt, npm, pipx, cargo and Nix: inventory and actions. */
  readonly packages: boolean;
  /** Homebrew package actions, as Homebrew's owner. See `brew-package-actions.ts`. */
  readonly brewPackages: boolean;
  /** Apps and Homebrew, read only. See `mac-inventory.ts`. */
  readonly macInventory: boolean;
  /**
   * How this OS scans for vulnerabilities: Trivy, installed by the agent (Linux), or the owner's
   * own `brew vulns`, which installs nothing (macOS).
   */
  readonly vulnerabilityScan: "trivy" | "brew-vulns";
  readonly tunnelSignal: boolean;
  readonly hardeningBaseline: boolean;
  readonly volumeUsage: boolean;
  readonly procScans: boolean;
}

const EVERYTHING: AgentPlatform = {
  packages: true,
  brewPackages: false,
  macInventory: false,
  vulnerabilityScan: "trivy",
  tunnelSignal: true,
  hardeningBaseline: true,
  volumeUsage: true,
  procScans: true,
};

const MAC: AgentPlatform = {
  packages: false,
  brewPackages: true,
  macInventory: true,
  vulnerabilityScan: "brew-vulns",
  tunnelSignal: false,
  hardeningBaseline: false,
  volumeUsage: false,
  procScans: false,
};

export function agentPlatformFor(platform: NodeJS.Platform): AgentPlatform {
  return platform === "darwin" ? MAC : EVERYTHING;
}

/** The binary this machine runs, as the release manifest names it. Undefined when there is none. */
export type AgentTarget = "linux-x64" | "linux-arm64" | "darwin-arm64";

export function agentTargetFor(
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture,
): AgentTarget | undefined {
  if (platform === "linux" && (arch === "x64" || arch === "arm64")) return `linux-${arch}`;
  // Apple Silicon only (decision D7).
  if (platform === "darwin" && arch === "arm64") return "darwin-arm64";
  return undefined;
}
