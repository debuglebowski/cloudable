/** Releases are supplied by the deployed control plane, never a public latest feed. */
export interface AgentReleaseArtifact {
  readonly sha256: string;
  readonly downloadPath: string;
}

export interface AgentRelease {
  readonly releaseId: string;
  readonly version: string;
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
}
export interface AgentUpdateReport {
  readonly installedVersion: string;
  readonly desiredVersion: string | null;
  readonly releaseId: string | null;
  readonly status: string;
  readonly observations: readonly AgentUpdateObservation[];
}
