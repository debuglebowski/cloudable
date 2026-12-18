import type { EventEnvelope } from "../envelope";

/**
 * Device events: the full lifecycle of a Cloudable device, from creation
 * through provisioning, ownership, state reporting, drift, reconciliation,
 * offboarding, and archival.
 *
 * Reconcile only closes gaps — it removes undeclared software, never
 * installs. Drift is flagged, never auto-corrected.
 * Devices are archived, never deleted.
 */
export type DeviceEvent =
  | (EventEnvelope & {
      type: "device.agent_update";
      payload: {
        releaseId: string;
        oldVersion: string;
        newVersion: string;
        status: "attempted" | "succeeded" | "failed" | "rolled_back";
        installedVersion: string;
        desiredVersion: string | null;
        detail: string | null;
        /**
         * Present, as `tunnel_daemon`, when the agent replaced the tunnel daemon of its own
         * release. Absent: the agent updated itself. `oldVersion` is then the first 12 hex of
         * the old daemon's SHA-256, `newVersion` the release version.
         */
        component?: "tunnel_daemon";
      };
    })
  | (EventEnvelope & {
      type: "device.created";
      payload: {
        name: string;
        provider: "azure" | "docker" | "fake";
        region: string | null;
        size: string;
        image: string;
        /** The profile it was created on. Absent on devices created before profiles existed. */
        profileId?: string | null;
      };
    })
  | (EventEnvelope & {
      type: "device.resized";
      /** The device runs on a new size, after its `device_resize` approval. */
      payload: { fromSize: string; toSize: string; approvalId: string };
    })
  | (EventEnvelope & {
      type: "device.resize_failed";
      /** The approved resize did not happen. The device keeps its old size. */
      payload: { fromSize: string; toSize: string; approvalId: string; reason: string };
    })
  | (EventEnvelope & {
      type: "device.apt_repository_configured";
      /** The agent reported the approved repository in place on the device. */
      payload: { repositoryId: string };
    })
  | (EventEnvelope & {
      type: "device.apt_repository_removed";
      /** The agent reported the repository gone from the device. */
      payload: { repositoryId: string };
    })
  | (EventEnvelope & {
      type: "device.profile_assigned";
      /** An admin moved the device to another profile, or off one (`profileId: null`). */
      payload: { profileId: string | null; previousProfileId: string | null };
    })
  | (EventEnvelope & {
      type: "device.provisioned";
      payload: { cloudResourceId: string };
    })
  | (EventEnvelope & {
      type: "device.provisioning_failed";
      payload: { error: string; stage: string };
    })
  | (EventEnvelope & {
      type: "device.owner_assigned";
      payload: { personId: string; previousPersonId: string | null };
    })
  | (EventEnvelope & {
      type: "device.owner_cleared";
      payload: { previousPersonId: string };
    })
  | (EventEnvelope & {
      type: "device.started";
      payload: Record<string, never>;
    })
  | (EventEnvelope & {
      type: "device.stopped";
      payload: { initiator: "user" | "policy" | "offboarding" };
    })
  | (EventEnvelope & {
      type: "device.stop_failed";
      /** A person asked to stop the device and the provider refused. The device keeps running. */
      payload: { reason: string };
    })
  | (EventEnvelope & {
      type: "device.start_failed";
      /** A person asked to start a stopped device and the provider refused. It stays stopped. */
      payload: { reason: string };
    })
  | (EventEnvelope & {
      type: "device.reimaged";
      payload: { previousImage: string; currentImage: string };
    })
  | (EventEnvelope & {
      type: "device.setting_changed";
      payload: {
        key: string;
        previous: unknown;
        current: unknown;
        overridesLevel: string;
      };
    })
  | (EventEnvelope & {
      type: "device.offboarded";
      payload: { previousOwnerId: string; approvalId: string };
    })
  | (EventEnvelope & {
      type: "device.archived";
      payload: { snapshotId: string; retentionExpiresAt: string };
    })
  | (EventEnvelope & {
      // Emitted only when state actually changed.
      type: "device.state_reported";
      payload: { changes: Record<string, unknown> };
    })
  | (EventEnvelope & {
      type: "device.drift_detected";
      payload: {
        undeclaredPackages: string[];
        undeclaredPorts: number[];
        /** Apt source URIs on the device that neither Ubuntu nor the org's approved list explains. */
        undeclaredAptSources?: string[];
      };
    })
  | (EventEnvelope & {
      type: "device.drift_resolved";
      // `approvalId` is nullable: unit 6's event-derivation engine can
      // detect drift clearing (undeclared packages no longer reported)
      // without any approval flow to attribute it to yet. Unit 1/8 will
      // wire the real approval trigger through and this stays non-null
      // once that lands.
      payload: {
        removed: string[];
        approvalId: string | null;
        /** Apt source URIs that were undeclared and no longer are. */
        removedAptSources?: string[];
      };
    })
  | (EventEnvelope & {
      // Emitted only when something changed.
      type: "device.reconciled";
      payload: { changes: Record<string, unknown> };
    })
  | (EventEnvelope & {
      /**
       * A package install or removal was queued for a device. A person asked
       * for it, or a package's *Ensure* setting required it.
       *
       * The first family of events in this catalogue that records the control
       * plane asking a device to change itself. `actorType` is "person" when a
       * person asked. It is "system" when an *Ensure* setting caused it, and
       * `trigger` then names the setting. Nothing else enqueues one of these,
       * which is what keeps invariant 4 true.
       */
      type: "device.package_action_requested";
      payload: {
        actionId: string;
        packageName: string;
        op: "install" | "uninstall";
        versionPin: string | null;
        /**
         * Why the action exists. Absent on events recorded before ensure settings
         * existed, which were all asked for by a person. For `ensure_installed` /
         * `ensure_latest` the actor is `system`, and the setting's own approval
         * and `setting_changed` event name the people behind it.
         */
        trigger?: "person" | "ensure_installed" | "ensure_latest";
        /** For an ensure action: `missing`, or `outdated` with the versions it moves between. */
        ensureReason?: "missing" | "outdated" | "pin_mismatch";
        fromVersion?: string | null;
        toVersion?: string | null;
      };
    })
  | (EventEnvelope & {
      type: "device.package_action_completed";
      payload: {
        actionId: string;
        packageName: string;
        op: "install" | "uninstall";
        installedVersion: string | null;
        /**
         * The OS user the package manager ran as, when the agent said: on a Mac, the macOS
         * user who owns Homebrew. Absent for apt (root) and from older agents. Additive.
         */
        osUser?: string;
      };
    })
  | (EventEnvelope & {
      /**
       * `reason` covers both a package manager that refused and an action the
       * agent collected and never reported back on (`expired`), which are
       * different failures worth telling apart in an audit.
       */
      type: "device.package_action_failed";
      payload: {
        actionId: string;
        packageName: string;
        op: "install" | "uninstall";
        reason: string;
        expired: boolean;
        /** As on `device.package_action_completed`. Absent for an expired action. */
        osUser?: string;
      };
    })
  | (EventEnvelope & {
      // Additive extension, consistent with the rest of
      // the device domain — additive only.
      type: "device.first_seen";
      payload: { agentVersion: string };
    })
  | (EventEnvelope & {
      /**
       * A vulnerability scan finished and its findings were stored.
       *
       * Derived by the control plane from what the agent reported (invariant 12),
       * never submitted by the agent. Carries counts, not the findings: the findings
       * are current state in `device_vulnerabilities`. `newCriticalAndHigh` names
       * the Critical and High CVE ids that appeared since the last scan, capped at 100,
       * so the event alone answers "when did we first see this one".
       */
      type: "device.vulnerability_scan_completed";
      payload: {
        scanId: string;
        scanner: string;
        scannerVersion: string;
        /** When the vulnerability database the scan ran against was built. Null when unknown. */
        dbBuiltAt: string | null;
        counts: { critical: number; high: number; medium: number; low: number; unknown: number };
        newFindings: number;
        resolvedFindings: number;
        /** True when the device had more findings than the report cap and the rest were dropped. */
        truncated: boolean;
        newCriticalAndHigh: string[];
        /** The `device.scan_requested` this scan answers. Absent on a scheduled scan. */
        requestId?: string;
      };
    })
  | (EventEnvelope & {
      /**
       * A scan started and did not produce findings. `reason` is one of the agent's
       * fixed failure reasons (for example `db_unavailable`), never free text from the
       * device, so a failure can be grouped and counted.
       */
      type: "device.vulnerability_scan_failed";
      payload: {
        scanId: string;
        scanner: string;
        scannerVersion: string | null;
        reason: string;
        /** The `device.scan_requested` this scan answers. Absent on a scheduled scan. */
        requestId?: string;
      };
    })
  | (EventEnvelope & {
      /**
       * A person (the owner or an admin) asked a cloud device to run its vulnerability scan
       * now, instead of waiting for the org's scan day. The poll carries the request to the
       * agent. The scan that answers it is recorded as `device.vulnerability_scan_completed`
       * or `_failed` with the same `requestId`. A request no scan answers expires after
       * `SCAN_REQUEST_EXPIRY_HOURS` with no further event.
       */
      type: "device.scan_requested";
      payload: { requestId: string };
    })
  | (EventEnvelope & {
      /**
       * The scanner was put on a device, or replaced by another version.
       *
       * Part of the closed list of components Cloudable installs itself (see
       * `docs/agents.md`). An admin asked for it by turning scanning on for the org;
       * this records what that did on this device.
       */
      type: "device.scanner_installed";
      payload: {
        scanner: string;
        version: string;
        previousVersion: string | null;
      };
    })
  // --- enrollment (decision D8). No payload ever carries a key or a credential. ---
  | (EventEnvelope & {
      /** The owner or an admin created a single-use enroll token for this device. */
      type: "device.enroll_token_created";
      payload: { tokenId: string; expiresAt: string };
    })
  | (EventEnvelope & {
      /** The device presented the token on its first attest. It is spent now. */
      type: "device.enroll_token_used";
      payload: { tokenId: string; credentialId: string };
    })
  | (EventEnvelope & {
      /** The owner or an admin cancelled an unused token. */
      type: "device.enroll_token_revoked";
      payload: { tokenId: string };
    })
  | (EventEnvelope & {
      /** The control plane issued the device its own credential, in exchange for a token. */
      type: "device.credential_issued";
      payload: { credentialId: string; tokenId: string };
    })
  | (EventEnvelope & {
      /**
       * A device credential stopped working. `revoked`: the owner or an admin revoked it.
       * `replaced`: the device enrolled again and got a new one.
       */
      type: "device.credential_revoked";
      payload: { credentialId: string; reason: "revoked" | "replaced" };
    })
  // --- posture (decision D9). Derived by the control plane from the agent's report. ---
  | (EventEnvelope & {
      /**
       * A security fact the agent reports changed: disk encryption, firewall, OS name or
       * version, pending security updates, automatic updates, SIP, Gatekeeper, screen lock,
       * serial, model, or the running kernel (`kernelRelease`). On a Mac also `appCopies`: the
       * bundle ids found at two or more paths, sorted and joined with ", ", empty when none.
       * `changes` holds only the fields that changed, each `{ from, to }`;
       * null means the agent could not read it. `initial` is true for the device's first
       * posture, where every `from` is null. The total pending update count is not recorded:
       * it moves daily and says nothing a check reads.
       */
      type: "device.posture_changed";
      payload: {
        initial: boolean;
        changes: Record<
          string,
          { from: string | number | boolean | null; to: string | number | boolean | null }
        >;
      };
    })
  | (EventEnvelope & {
      /**
       * The owner or an admin added a physical device for a person. Its own type, not a
       * variant of `device.created`: that payload says where a cloud VM runs (provider,
       * region, size, image), and a laptop has none of it. Serial and model are not known
       * yet; the first posture report brings them (`device.posture_changed`).
       */
      type: "device.physical_created";
      payload: { name: string; platform: "darwin" };
    })
  | (EventEnvelope & {
      /**
       * The owner or an admin reported a physical device lost. In the same change the control
       * plane revoked the device's credentials and unused enroll tokens, and the owner's
       * sign-in, SSH certificates and live sessions. Each of those is recorded on its own as
       * well; these are the counts. `ownerPersonId` is null for a device with no owner.
       * `signInRevoked` is true when the owner's console sessions and CLI tokens were revoked.
       */
      type: "device.reported_lost";
      payload: {
        ownerPersonId: string | null;
        deviceCredentialsRevoked: number;
        enrollTokensRevoked: number;
        certificatesRevoked: number;
        sessionsEnded: number;
        signInRevoked: boolean;
      };
    })
  | (EventEnvelope & {
      /**
       * The owner or an admin marked a lost physical device found. Nothing is restored: its
       * credentials stay revoked, and it enrolls again only with a new enroll token.
       * `lostAt` is when it was reported lost.
       */
      type: "device.marked_found";
      payload: { lostAt: string };
    })
  | (EventEnvelope & {
      /**
       * A physical device was archived: by its owner (`owner`), or when its owner was offboarded
       * (`offboarding`). Its own type, not `device.archived`: that one names the final snapshot
       * of a VM's disks, and a laptop has none. Its credentials and unused enroll tokens were
       * revoked in the same change. The record stays (invariant 6).
       */
      type: "device.physical_archived";
      payload: { trigger: "owner" | "offboarding" };
    });
