/** Releases are supplied by the deployed control plane, never a public latest feed. */
export interface AgentReleaseArtifact {
  readonly sha256: string;
  readonly downloadPath: string;
}

/** The Linux targets that have a tunnel daemon. A Mac has none. */
export type TunnelDaemonTarget = "linux-x64" | "linux-arm64";

export interface AgentRelease {
  readonly releaseId: string;
  readonly version: string;
  /**
   * The tunnel daemon built from the same commit. Optional: an older bundle has none, and an
   * older agent never reads it. The agent installs it once it runs this release's version
   * itself (see docs/agents.md, "The tunnel daemon is updated with the agent").
   */
  readonly tunnelDaemon?: Readonly<Record<TunnelDaemonTarget, AgentReleaseArtifact>>;
  /**
   * One build per target. The two Linux builds are always there. `darwin-arm64` (decision D7)
   * was added later, so it is optional: an agent reads only its own key, and older Linux
   * agents never look at it.
   */
  readonly artifacts: Readonly<
    Record<"linux-x64" | "linux-arm64", AgentReleaseArtifact> & {
      "darwin-arm64"?: AgentReleaseArtifact;
    }
  >;
}
export interface AgentUpdateObservation {
  readonly id: string;
  readonly observedAt: string;
  readonly releaseId: string;
  readonly oldVersion: string;
  readonly newVersion: string;
  readonly status: "attempted" | "succeeded" | "failed" | "rolled_back";
  readonly detail?: string;
  /** What was updated. Absent means the agent itself, as from every agent before this field. */
  readonly component?: "agent" | "tunnel_daemon";
}
export interface AgentUpdateReport {
  readonly installedVersion: string;
  readonly desiredVersion: string | null;
  readonly releaseId: string | null;
  readonly status: string;
  readonly observations: readonly AgentUpdateObservation[];
}

/**
 * Where the tunnel daemon says whether it is connected. Written by the daemon on every
 * connect and disconnect; read by the agent to confirm a daemon it just replaced came back.
 */
export const TUNNEL_DAEMON_STATUS_PATH = "/run/cloudable-tunnel-daemon.json";

export interface TunnelDaemonStatus {
  readonly pid: number;
  /** When this daemon process started, ISO 8601. */
  readonly startedAt: string;
  readonly connected: boolean;
  /** When `connected` last changed, ISO 8601. */
  readonly since: string;
}
