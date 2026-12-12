import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentRelease } from "@cloudable/contracts";
import { config } from "../../config";

export const AGENT_MANIFEST_FILE = "agent-manifest.json";
/** Always in a release. Deployed Linux agents read these. */
export const AGENT_TARGETS = ["linux-x64", "linux-arm64"] as const;
/**
 * In a release when the image carries the build (decision D7, Apple Silicon only). Optional so
 * a bundle built without it still updates Linux devices. Present but invalid fails closed.
 */
export const OPTIONAL_AGENT_TARGETS = ["darwin-arm64"] as const;
type ArtifactTarget = (typeof AGENT_TARGETS)[number] | (typeof OPTIONAL_AGENT_TARGETS)[number];
/**
 * The tunnel daemon from the same build, under the manifest's `tunnelDaemon` key. Optional: a
 * bundle built before the agent installed the daemon has none. Present but invalid fails
 * closed, like an agent build. Agents that predate it never read it.
 */
export const TUNNEL_DAEMON_TARGETS = ["linux-x64", "linux-arm64"] as const;

export function parseAgentManifest(
  raw: unknown,
  exists: (file: string) => boolean,
): AgentRelease | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  if (
    typeof m.version !== "string" ||
    !/^[a-zA-Z0-9._-]{1,64}$/.test(m.version) ||
    typeof m.releaseId !== "string" ||
    !/^[a-zA-Z0-9._-]{1,128}$/.test(m.releaseId) ||
    !m.artifacts ||
    typeof m.artifacts !== "object"
  )
    return null;
  const listed = m.artifacts as Record<string, { file?: unknown; sha256?: unknown } | undefined>;
  const artifactIn = (
    entries: Record<string, { file?: unknown; sha256?: unknown } | undefined>,
    file: string,
    target: string,
  ) => {
    const a = entries[target];
    if (
      !a ||
      a.file !== file ||
      typeof a.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(a.sha256) ||
      !exists(file)
    )
      return null;
    return { sha256: a.sha256, downloadPath: `/_internal/binaries/${file}` };
  };
  const artifact = (target: ArtifactTarget) =>
    artifactIn(listed, `cloudable-agent-${target}`, target);
  const linuxX64 = artifact("linux-x64");
  const linuxArm64 = artifact("linux-arm64");
  if (!linuxX64 || !linuxArm64) return null;
  let darwinArm64: ReturnType<typeof artifact> = null;
  if (listed["darwin-arm64"] !== undefined) {
    darwinArm64 = artifact("darwin-arm64");
    if (!darwinArm64) return null;
  }
  let tunnelDaemon: AgentRelease["tunnelDaemon"];
  if (m.tunnelDaemon !== undefined) {
    if (!m.tunnelDaemon || typeof m.tunnelDaemon !== "object") return null;
    const daemons = m.tunnelDaemon as Record<string, { file?: unknown; sha256?: unknown }>;
    const [x64, arm64] = TUNNEL_DAEMON_TARGETS.map((target) =>
      artifactIn(daemons, `cloudable-tunnel-daemon-${target}`, target),
    );
    if (!x64 || !arm64) return null;
    tunnelDaemon = { "linux-x64": x64, "linux-arm64": arm64 };
  }
  return {
    releaseId: m.releaseId,
    version: m.version,
    artifacts: {
      "linux-x64": linuxX64,
      "linux-arm64": linuxArm64,
      ...(darwinArm64 ? { "darwin-arm64": darwinArm64 } : {}),
    },
    ...(tunnelDaemon ? { tunnelDaemon } : {}),
  };
}
let cached: { dir: string; release: AgentRelease | null } | undefined;
export function getAgentRelease(): AgentRelease | null {
  const dir = config.agentBinariesDir;
  if (cached?.dir === dir) return cached.release;
  let release: AgentRelease | null = null;
  try {
    release = parseAgentManifest(
      JSON.parse(readFileSync(join(dir, AGENT_MANIFEST_FILE), "utf8")),
      (file) => existsSync(join(dir, file)),
    );
  } catch {
    /* Local development and older images have no agent manifest. */
  }
  cached = { dir, release };
  return release;
}

/** The Mac installer package in the image (docs/agents.md, "The installer package"). */
export const MAC_PACKAGE_FILE = "cloudable-agent.pkg";

export interface MacPackage {
  readonly file: typeof MAC_PACKAGE_FILE;
  readonly sha256: string;
  readonly signed: boolean;
  readonly notarized: boolean;
  readonly teamId: string | null;
}

/**
 * The manifest's `macPackage`, or null when there is none, it is malformed, or its file is
 * missing. Only an image that CI built with a Mac has one.
 */
export function parseMacPackage(
  raw: unknown,
  exists: (file: string) => boolean,
): MacPackage | null {
  if (!raw || typeof raw !== "object") return null;
  const p = (raw as Record<string, unknown>).macPackage as Record<string, unknown> | undefined;
  if (
    !p ||
    typeof p !== "object" ||
    p.file !== MAC_PACKAGE_FILE ||
    typeof p.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(p.sha256) ||
    !exists(MAC_PACKAGE_FILE)
  )
    return null;
  const teamId = typeof p.teamId === "string" && /^[A-Z0-9]{10}$/.test(p.teamId) ? p.teamId : null;
  return {
    file: MAC_PACKAGE_FILE,
    sha256: p.sha256,
    signed: p.signed === true,
    notarized: p.notarized === true,
    teamId,
  };
}

let cachedPackage: { dir: string; pkg: MacPackage | null } | undefined;
export function getMacPackage(): MacPackage | null {
  const dir = config.agentBinariesDir;
  if (cachedPackage?.dir === dir) return cachedPackage.pkg;
  let pkg: MacPackage | null = null;
  try {
    pkg = parseMacPackage(
      JSON.parse(readFileSync(join(dir, AGENT_MANIFEST_FILE), "utf8")),
      (file) => existsSync(join(dir, file)),
    );
  } catch {
    /* No manifest: no package. */
  }
  cachedPackage = { dir, pkg };
  return pkg;
}
