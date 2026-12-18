import type { DomainEvent } from "./catalogue";

/**
 * Per-event metadata: the minimum logging tier at which an event is
 * emitted, plus a one-sentence human description.
 *
 * `tier` is the MINIMUM logging tier at which this event is emitted:
 *   - tier 1: always emitted regardless of config — the compliance floor.
 *   - tier 2: routine/high-frequency operational events, emitted at
 *     standard logging levels.
 *
 * Because this is a `Record` keyed by `DomainEvent["type"]`, the compiler
 * enforces completeness: adding a new event type without an entry here is
 * a type error.
 */
export const EVENT_METADATA: Record<DomainEvent["type"], { tier: 1 | 2; description: string }> = {
  // --- org --- (tier 1: org lifecycle and integrations are always audited)
  "org.created": { tier: 1, description: "A new org was created." },
  "org.setting_changed": {
    tier: 1,
    description:
      "An org- or device-level default setting was changed. An org package edit (key `package:<name>`) includes the package's `setting`. The Ensure retry wait is key `packages.ensureRetryHours`. The nixpkgs commit `nix:` packages install from is key `packages.nix.snapshot`.",
  },
  "org.integration_connected": {
    tier: 1,
    description: "An IdP, cloud, or secret store integration was connected to the org.",
  },
  "org.integration_removed": {
    tier: 1,
    description: "An IdP, cloud, or secret store integration was removed from the org.",
  },
  "org.scim_token_created": {
    tier: 1,
    description:
      "An admin created a SCIM token, the bearer token the identity provider uses to provision people. Carries the token id, never the token.",
  },
  "org.scim_token_revoked": {
    tier: 1,
    description: "An admin revoked a SCIM token. SCIM requests with it are refused from then on.",
  },
  "org.events_expired": {
    tier: 1,
    description:
      "The retention sweep deleted events older than the org's retention window. Carries the cutoff and a count, nothing else.",
  },
  "org.events_rewritten": {
    tier: 1,
    description:
      "A one-time database migration rewrote this org's stored events: `machine.*` types became `device.*`, and payload keys and values that named a machine now name a device. Carries each old and new type name with its count, and the total rows changed.",
  },

  // --- person --- (tier 1: identity and access lifecycle is always audited)
  "person.added": {
    tier: 1,
    description:
      "A person was added to the org: by an admin, at their first sign-in, or by SCIM (actor type `idp`, `source` `scim`, with the identity provider's `externalId`).",
  },
  "person.activated": {
    tier: 1,
    description: "A person's account was activated.",
  },
  "person.deactivated": {
    tier: 1,
    description:
      "A person's account was deactivated: by an admin, or by SCIM when the identity provider disabled or removed them (actor type `idp`). They were signed out: sessions and CLI tokens revoked, SSH certificates revoked, open sessions ended. Carries `personId` and the counts.",
  },
  "person.email_changed": {
    tier: 1,
    description:
      "A person's email changed: by an admin, or by SCIM (actor type `idp`). Every session and CLI token the person held was revoked.",
  },
  "person.name_changed": {
    tier: 1,
    description:
      "The identity provider sent a new display name for a person over SCIM. Carries `personId`, `previous` and `current`.",
  },
  "person.scim_linked": {
    tier: 1,
    description:
      "SCIM took over a person who already existed, matched by email, or set a new `externalId` on one. From then on the identity provider manages their email, name and whether they are active. Carries `previousSource`.",
  },
  "person.approver_changed": {
    tier: 1,
    description:
      "A person was made an approver, or lost the flag: by an admin, or at sign-in when roles come from the identity provider.",
  },
  "person.role_changed": {
    tier: 1,
    description: "A person's role was changed.",
  },

  // --- idp_roles --- (tier 1: every role decision from the identity provider is audited)
  "idp_roles.granted": {
    tier: 1,
    description:
      "A verified identity provider sign-in set a person's role or approver flag to something new.",
  },
  "idp_roles.denied": {
    tier: 1,
    description:
      "A sign-in carried no mapped role: refused, role removed, every session and CLI token ended.",
  },
  "idp_roles.revalidated": {
    tier: 1,
    description: "A verified identity provider sign-in confirmed a person's role unchanged.",
  },
  "idp_roles.local_change_refused": {
    tier: 1,
    description:
      "A role or approver change in Cloudable was refused because roles come from the identity provider.",
  },
  "idp_roles.activation": {
    tier: 1,
    description:
      "Roles from the identity provider were switched on, off, or remapped. Switching on or remapping ended every human session and credential.",
  },

  // --- profile --- (tier 1: a profile change reaches every device on it)
  "profile.created": {
    tier: 1,
    description:
      "An admin created a profile: a named set of settings devices link to. Carries any creation fields it sets (provider, region, size, image), which of them it locks (`providerLocked` and so on), and the base it extends (`baseProfileId`), if any.",
  },
  "profile.updated": {
    tier: 1,
    description:
      "An admin changed a profile's name, description, creation fields or their locks. An unlocked creation field is a starting value and can change at any time; existing devices do not change. A locked one can change only while no device that is not archived uses the profile.",
  },
  "profile.setting_changed": {
    tier: 1,
    description:
      "A setting or package on a profile changed. Every device on the profile that has not overridden it follows. A package edit has key `package:<name>` and includes the package's `setting`.",
  },
  "profile.archived": {
    tier: 1,
    description:
      "An admin archived a profile. No new device can use it; devices already on it keep reading their settings from it. A profile that others extend cannot be archived.",
  },
  "profile.base_changed": {
    tier: 1,
    description:
      "An admin set the base profile a profile extends, changed it, or cleared it. Devices on the profile then resolve their settings, packages and creation fields through the new base. Null means none.",
  },
  "org.apt_repository_added": {
    tier: 1,
    description:
      "An apt repository outside Ubuntu's own was added to the org after its approval. Carries its URL, suite, components and the signing key's fingerprint. It installs nothing by itself.",
  },
  "org.apt_repository_removed": {
    tier: 1,
    description:
      "An approved apt repository was removed after its approval. Packages installed from it stay installed.",
  },
  "device.apt_repository_configured": {
    tier: 1,
    description: "The agent reported an approved apt repository in place on the device.",
  },
  "device.apt_repository_removed": {
    tier: 1,
    description: "The agent reported an approved apt repository gone from the device.",
  },
  "device.resized": {
    tier: 1,
    description:
      "A device was moved to a new size after its `device_resize` approval. Carries `fromSize`, `toSize` and `approvalId`. Disks and identity stay.",
  },
  "device.resize_failed": {
    tier: 1,
    description:
      "An approved resize did not happen; the device keeps its old size. Carries the provider's reason.",
  },
  "device.profile_assigned": {
    tier: 1,
    description:
      "An admin moved a device to another profile, or off one. The device's settings now resolve through the new profile.",
  },

  // --- device --- (tier 1 by default; setting_changed/state_reported/
  // reconciled are tier 2, routine operational updates)
  "device.created": {
    tier: 1,
    description:
      "A device was declared with a name, region, size, and image, and the profile it was created on, if any.",
  },
  "device.provisioned": {
    tier: 1,
    description: "A device finished provisioning and has a cloud resource.",
  },
  "device.provisioning_failed": {
    tier: 1,
    description: "A device failed to provision at a given stage.",
  },
  "device.owner_assigned": {
    tier: 1,
    description: "A device was assigned to a person owner.",
  },
  "device.owner_cleared": {
    tier: 1,
    description: "A device's owner was cleared.",
  },
  "device.started": {
    tier: 1,
    description:
      "A device was started. Its owner or an admin started a stopped device, or a restart brought it back.",
  },
  "device.stopped": {
    tier: 1,
    description:
      "A device was stopped by a user, policy, or offboarding. When a person stops it, the device is deallocated: no compute cost, disks stay. A restart also records one, followed by `device.started`.",
  },
  "device.stop_failed": {
    tier: 1,
    description:
      "A person asked to stop a device and the provider refused. The device keeps running. Carries the provider's reason.",
  },
  "device.start_failed": {
    tier: 1,
    description:
      "A person asked to start a stopped device and the provider refused. It stays stopped. Carries the provider's reason.",
  },
  "device.reimaged": {
    tier: 1,
    description: "A device's image was replaced with a different image.",
  },
  "device.setting_changed": {
    tier: 2,
    description:
      "A device-level setting was changed, overriding a profile or org default. Package manifest edits (key `package:<name>`) are exempt from tier filtering and always recorded, so per-device manifest history survives on a tier-1 org the way org-level history already did. A package edit's `previous` and `current` include its `setting` (`allowed`, `ensure_installed` or `ensure_latest`).",
  },
  "device.offboarded": {
    tier: 1,
    description: "A device was offboarded from its previous owner under approval.",
  },
  "device.archived": {
    tier: 1,
    description: "A device was archived with a final snapshot and retention window.",
  },
  "device.state_reported": {
    tier: 2,
    description: "The agent reported observed device state that changed since the last report.",
  },
  "device.drift_detected": {
    tier: 1,
    description:
      "Undeclared packages, open ports or apt sources were detected on a device. An apt source counts when neither Ubuntu nor the org's approved repositories explain it.",
  },
  "device.drift_resolved": {
    tier: 1,
    description: "Detected drift was removed from a device under approval.",
  },
  "device.reconciled": {
    tier: 2,
    description:
      "Reconciliation removed undeclared software or settings to close a gap with desired state.",
  },
  "device.first_seen": {
    tier: 1,
    description: "The control agent contacted the control plane for the first time on a device.",
  },
  // Tier 1, all three. Software arriving on or leaving a governed device is
  // the question an auditor is here to ask, and a tier-2 event is one
  // logging-tier setting away from never being written at all.
  "device.package_action_requested": {
    tier: 1,
    description:
      "A package install or removal was queued for a device. Either a person asked for it (actor `person`), or a package set to Ensure installed or Ensure latest version required it (actor `system`). An Ensure install carries `trigger` (the setting), `ensureReason` (`missing`, `outdated` or `pin_mismatch`), `fromVersion` and `toVersion`.",
  },
  "device.package_action_completed": {
    tier: 1,
    description: "A package install or removal completed on a device.",
  },
  "device.package_action_failed": {
    tier: 1,
    description:
      "A package install or removal failed on a device, or was collected by the agent and never reported back.",
  },
  // Tier 1: scan results are the evidence for the vulnerability-management control, and
  // installing the scanner is a change to a governed device. Neither may be filtered out.
  "device.vulnerability_scan_completed": {
    tier: 1,
    description:
      "A vulnerability scan of a device finished. Carries counts and the new Critical and High CVE ids; the findings themselves are current state, not events.",
  },
  "device.vulnerability_scan_failed": {
    tier: 1,
    description:
      "A vulnerability scan of a device started and produced no findings, with the reason (for example the vulnerability database was unreachable).",
  },
  "device.agent_update": {
    tier: 1,
    description:
      "Agent release update attempted, confirmed by check-in, failed or rolled back. Includes old/new versions and bundled release identity. With `component: tunnel_daemon`, the agent replaced the tunnel daemon of its own release: confirmed once the new daemon connected, rolled back if it did not.",
  },
  "device.scanner_installed": {
    tier: 1,
    description:
      "The vulnerability scanner, or one of its scan tools (cargo-auditable, vulnix; field `scanner`), was installed on a device, or replaced by another version. An admin asked for it by turning scanning on for the org, or for the tools by setting the scan scope to `os_and_tools`.",
  },

  // Tier 1: who may attest as a device is access control. Every key and credential change is audited.
  "device.enroll_token_created": {
    tier: 1,
    description:
      "The owner or an admin created a single-use enroll token for a device. Carries the token id and when it expires, never the key.",
  },
  "device.enroll_token_used": {
    tier: 1,
    description:
      "A device presented its enroll token on its first attest. The token is spent; it names the credential issued in exchange.",
  },
  "device.enroll_token_revoked": {
    tier: 1,
    description: "The owner or an admin cancelled an unused enroll token.",
  },
  "device.credential_issued": {
    tier: 1,
    description:
      "The control plane issued a device its own credential in exchange for an enroll token. Carries ids only, never the secret.",
  },
  "device.credential_revoked": {
    tier: 1,
    description:
      "A device credential stopped working: the owner or an admin revoked it (`revoked`), or the device enrolled again and got a new one (`replaced`). The device's next attest with it fails.",
  },

  // Tier 1: a firewall switched off or a disk left unencrypted is evidence an auditor asks for.
  "device.posture_changed": {
    tier: 1,
    description:
      "A security fact the agent reports changed: disk encryption, firewall, OS name or version, pending security updates, automatic updates, SIP, Gatekeeper, screen lock, serial, model, or the running kernel (`kernelRelease`, so a reboot into another kernel is on record). On a Mac also `appCopies`: the bundle ids of apps found at two or more paths, sorted and joined with \", \"; empty when none. A copy's version moving is not recorded. `changes` holds each changed field as `from` and `to`; null means the agent could not read it. `initial` marks the device's first posture.",
  },

  // Tier 1: a device entering the inventory is evidence, the same as `device.created`.
  "device.physical_created": {
    tier: 1,
    description:
      "The owner or an admin added a physical device (a Mac) for a person. It has a name and a platform, and waits in provisioning until its agent first checks in. The cloud counterpart is `device.created`.",
  },
  "device.reported_lost": {
    tier: 1,
    description:
      "The owner or an admin reported a physical device (a Mac) lost. The device's credentials and unused enroll tokens, and the owner's sign-in, SSH certificates and live sessions, were revoked in the same change. Carries the counts; each revocation is also recorded as its own event.",
  },
  "device.marked_found": {
    tier: 1,
    description:
      "The owner or an admin marked a lost physical device found. Nothing is restored: its credentials stay revoked, and it enrolls again only with a new enroll token.",
  },
  "device.physical_archived": {
    tier: 1,
    description:
      "A physical device (a Mac) was archived, by its owner or by offboarding its owner. Its credentials and unused enroll tokens were revoked. The record stays. The cloud counterpart is `device.archived`.",
  },
  // Tier 1: a person's ask is what lets a device scan outside the org's schedule.
  "device.scan_requested": {
    tier: 1,
    description:
      "The owner or an admin asked a device, a cloud device or a Mac, to run its vulnerability scan now. Carries `requestId`. The scan that answers it carries the same `requestId` on `device.vulnerability_scan_completed` or `_failed`. A request no scan answers within 24 hours expires, with no further event.",
  },

  // --- access --- (certificates, denials, and elevation are always
  // audited at tier 1; routine session start/end is tier 2)
  "access.certificate_issued": {
    tier: 1,
    description: "A short-lived SSH certificate was issued for a principal.",
  },
  "access.certificate_revoked": {
    tier: 1,
    description: "An SSH certificate was revoked before its expiry.",
  },
  "access.session_started": {
    tier: 2,
    description:
      "An interactive session started: a terminal, SSH, file browsing on a device, or a read-only inspection of a snapshot.",
  },
  "access.session_ended": {
    tier: 2,
    description: "An interactive session ended after a given duration.",
  },
  "access.session_denied": {
    tier: 1,
    description: "An interactive session was denied, with the reason it was refused.",
  },
  "access.elevation_requested": {
    tier: 1,
    description: "A person requested elevated access (file recovery or shell) with a reason.",
  },
  "access.elevation_granted": {
    tier: 1,
    description: "Elevated access was granted for a limited time.",
  },
  "access.elevation_expired": {
    tier: 1,
    description: "A granted elevation expired.",
  },

  // --- approval --- (tier 1: approvals gate sensitive actions and are
  // always audited)
  "approval.requested": {
    tier: 1,
    description: "An approval was requested for a sensitive action.",
  },
  "approval.granted": {
    tier: 1,
    description: "An approval request was granted by one or more approvers.",
  },
  "approval.denied": {
    tier: 1,
    description: "An approval request was denied by one or more approvers.",
  },
  "approval.expired": {
    tier: 1,
    description: "An approval request expired without a decision.",
  },

  // --- snapshot --- (tier 1: snapshot lifecycle and legal hold are always
  // audited)
  "snapshot.created": {
    tier: 1,
    description: "A snapshot was created on archive, upgrade, or manual trigger.",
  },
  "snapshot.restored": {
    tier: 1,
    description: "A snapshot was restored to a target device under approval.",
  },
  "snapshot.expired": {
    tier: 1,
    description:
      "A snapshot passed its retention window: its captured disks were destroyed at the provider and the record was marked expired.",
  },
  "snapshot.data_missing": {
    tier: 1,
    description:
      "A disk a snapshot recorded was found missing at the provider while its retention window was still open.",
  },
  "snapshot.legal_hold_set": {
    tier: 1,
    description: "A legal hold was placed on a snapshot, suspending its retention expiry.",
  },
  "snapshot.legal_hold_cleared": {
    tier: 1,
    description: "A legal hold on a snapshot was cleared.",
  },

  // --- cloud --- (tier 1: credential federation and resource lifecycle are
  // always audited)
  "cloud.credential_federated": {
    tier: 1,
    description: "The org's Azure subscription was federated via OIDC for a subject.",
  },
  "cloud.credential_rejected": {
    tier: 1,
    description: "An attempted cloud credential federation was rejected.",
  },
  "cloud.resource_created": {
    tier: 1,
    description: "A cloud resource was created on the customer's subscription.",
  },
  "cloud.resource_deleted": {
    tier: 1,
    description: "A cloud resource was deleted from the customer's subscription.",
  },

  // --- agent --- (attestation_failed is tier 1 — a compliance-relevant
  // failure; attested is tier 2 — routine successful handshake)
  "agent.attested": {
    tier: 2,
    description: "The control agent successfully attested to the control plane.",
  },
  "agent.attestation_failed": {
    tier: 1,
    description: "The control agent failed to attest to the control plane.",
  },
};
