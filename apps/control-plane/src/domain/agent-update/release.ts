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
  const artifact = (target: ArtifactTarget) => {
    const a = listed[target];
    const file = `cloudable-agent-${target}`;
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
  const linuxX64 = artifact("linux-x64");
  const linuxArm64 = artifact("linux-arm64");
  if (!linuxX64 || !linuxArm64) return null;
  let darwinArm64: ReturnType<typeof artifact> = null;
  if (listed["darwin-arm64"] !== undefined) {
    darwinArm64 = artifact("darwin-arm64");
    if (!darwinArm64) return null;
  }
  return {
    releaseId: m.releaseId,
    version: m.version,
    artifacts: {
      "linux-x64": linuxX64,
      "linux-arm64": linuxArm64,
      ...(darwinArm64 ? { "darwin-arm64": darwinArm64 } : {}),
    },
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
