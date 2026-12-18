# Event Catalogue

Generated from `packages/events`. Do not hand-edit — run `bun run gen-docs` in `packages/events` to regenerate.

## Org

| Type | Tier | Description |
| :--- | :--- | :--- |
| `org.created` | 1 | A new org was created. |
| `org.setting_changed` | 1 | An org- or device-level default setting was changed. An org package edit (key `package:<name>`) includes the package's `setting`. The Ensure retry wait is key `packages.ensureRetryHours`. The nixpkgs commit `nix:` packages install from is key `packages.nix.snapshot`. |
| `org.integration_connected` | 1 | An IdP, cloud, or secret store integration was connected to the org. |
| `org.integration_removed` | 1 | An IdP, cloud, or secret store integration was removed from the org. |
| `org.apt_repository_added` | 1 | An apt repository outside Ubuntu's own was added after its `apt_repository` approval. Carries URL, suite, components, the signing key's fingerprint and `approvalId`. It installs nothing by itself. |
| `org.apt_repository_removed` | 1 | An approved apt repository was removed after its approval. Packages installed from it stay installed. |
| `org.events_expired` | 1 | The retention sweep deleted events older than the org's retention window. Carries the cutoff and a count, nothing else. |
| `org.events_rewritten` | 1 | A one-time database migration rewrote this org's stored events: `machine.*` types became `device.*`, and payload keys and values that named a machine now name a device. Carries each old and new type name with its count, and the total rows changed. |
| `org.scim_token_created` | 1 | An admin created a SCIM token, the bearer token the identity provider uses to provision people. Carries the token id, never the token. |
| `org.scim_token_revoked` | 1 | An admin revoked a SCIM token. SCIM requests with it are refused from then on. |

## Person

| Type | Tier | Description |
| :--- | :--- | :--- |
| `person.added` | 1 | A person was added to the org: by an admin, at their first sign-in, or by SCIM (actor type `idp`, `source` `scim`, with the identity provider's `externalId`). |
| `person.activated` | 1 | A person's account was activated. |
| `person.deactivated` | 1 | A person's account was deactivated: by an admin, or by SCIM when the identity provider disabled or removed them (actor type `idp`). They were signed out: sessions and CLI tokens revoked, SSH certificates revoked, open sessions ended. Carries `personId` and the counts. |
| `person.role_changed` | 1 | A person's role was changed. |
| `person.email_changed` | 1 | A person's email changed: by an admin, or by SCIM (actor type `idp`). Every session and CLI token the person held was revoked. |
| `person.approver_changed` | 1 | A person was made an approver, or lost the flag: by an admin, or at sign-in when roles come from the identity provider. |
| `person.name_changed` | 1 | The identity provider sent a new display name for a person over SCIM. Carries `personId`, `previous` and `current`. |
| `person.scim_linked` | 1 | SCIM took over a person who already existed, matched by email, or set a new `externalId` on one. From then on the identity provider manages their email, name and whether they are active. Carries `previousSource`. |

## IdP roles

Roles from the identity provider (`docs/access.md`). Names and payload fields are the shared IdP
role contract's, the same in Kahuna and SlayZone: `service`, `actor`, `subject`, `source`,
`previousGrants`, `newGrants`, `reason`.

| Type | Tier | Description |
| :--- | :--- | :--- |
| `idp_roles.granted` | 1 | A verified identity provider sign-in set a person's role or approver flag to something new. |
| `idp_roles.denied` | 1 | A sign-in carried no mapped role: refused, role removed, every session and CLI token ended. |
| `idp_roles.revalidated` | 1 | A verified identity provider sign-in confirmed a person's role unchanged. |
| `idp_roles.local_change_refused` | 1 | A role or approver change in Cloudable was refused because roles come from the identity provider. |
| `idp_roles.activation` | 1 | Roles from the identity provider were switched on, off, or remapped. Switching on or remapping ended every human session and credential. |

## Profile

A profile is a named set of settings devices link to (org → profile → device). See `docs/inheritance.md`. `deviceId` is null; `profileId` in the payload says which profile.

| Type | Tier | Description |
| :--- | :--- | :--- |
| `profile.created` | 1 | An admin created a profile. Carries any creation fields it sets: provider, region, size, image. Since 2026-11 also `providerLocked`, `regionLocked`, `sizeLocked`, `imageLocked`, and `baseProfileId` when it was created extending a base. An older event has no lock flags; every field it set was locked. |
| `profile.updated` | 1 | An admin changed a profile's name, description, creation fields or their locks. `previous` and `current` hold only the fields that changed. A lock change uses the keys `providerLocked`, `regionLocked`, `sizeLocked`, `imageLocked`. |
| `profile.setting_changed` | 1 | A setting or package on a profile changed. A package edit has key `package:<name>` and stores the lock flag as `pinned`. A cleared setting has `current: null`. |
| `profile.archived` | 1 | An admin archived a profile. No new device can use it; devices already on it keep its settings. A profile that others extend cannot be archived. |
| `profile.base_changed` | 1 | An admin set, changed or cleared the base profile a profile extends. `previousBaseProfileId` and `baseProfileId`, null for none. Devices on the profile resolve through the new base from then on. |

## Device

Until 2026-12 these were `machine.*`. Migration 0038 renamed the stored events to `device.*` and
recorded `org.events_rewritten` for each org. It is the only time a type was renamed. See
`docs/spec.md`, "Machine becomes device".

| Type | Tier | Description |
| :--- | :--- | :--- |
| `device.created` | 1 | A device was declared with a name, region, size, and image, and the profile it was created on, if any (`profileId`). |
| `device.provisioned` | 1 | A device finished provisioning and has a cloud resource. |
| `device.provisioning_failed` | 1 | A device failed to provision at a given stage. |
| `device.owner_assigned` | 1 | A device was assigned to a person owner. |
| `device.profile_assigned` | 1 | An admin moved a device to another profile, or off one. Carries `profileId` and `previousProfileId`. |
| `device.owner_cleared` | 1 | A device's owner was cleared. |
| `device.started` | 1 | A device was started. Its owner or an admin started a stopped device, or a restart brought it back. |
| `device.stopped` | 1 | A device was stopped by a user, policy, or offboarding. When a person stops it, the device is deallocated: no compute cost, disks stay. A restart also records one, followed by `device.started` with the same `correlationId`. |
| `device.stop_failed` | 1 | A person asked to stop a device and the provider refused. The device keeps running. Carries the provider's `reason`. |
| `device.start_failed` | 1 | A person asked to start a stopped device and the provider refused. It stays stopped. Carries the provider's `reason`. |
| `device.reimaged` | 1 | A device's image was replaced with a different image. |
| `device.setting_changed` | 2 | A device-level setting was changed, overriding a profile or org default. Package manifest edits (key `package:<name>`) are exempt from tier filtering and always recorded, so per-device manifest history survives on a tier-1 org the way org-level history already did. A package edit's `previous` and `current` include its `setting` (`allowed`, `ensure_installed` or `ensure_latest`). |
| `device.offboarded` | 1 | A device was offboarded from its previous owner under approval. |
| `device.archived` | 1 | A device was archived with a final snapshot and retention window. |
| `device.state_reported` | 2 | The agent reported observed device state that changed since the last report. |
| `device.resized` | 1 | A device was moved to a new size after its `device_resize` approval. Carries `fromSize`, `toSize` and `approvalId`. |
| `device.resize_failed` | 1 | An approved resize did not happen; the device keeps its old size. Carries Azure's `reason`. |
| `device.apt_repository_configured` | 1 | The agent reported an approved apt repository in place on the device. Carries `repositoryId`. |
| `device.apt_repository_removed` | 1 | The agent reported an approved apt repository gone from the device. Carries `repositoryId`. |
| `device.drift_detected` | 1 | Undeclared packages, open ports or apt sources were detected on a device. `undeclaredAptSources` lists apt source URIs that neither Ubuntu nor the org's approved repositories explain. |
| `device.drift_resolved` | 1 | Detected drift was removed from a device under approval. For apt sources, `removedAptSources` lists the ones no longer unexplained, and `approvalId` is null. |
| `device.reconciled` | 2 | Reconciliation removed undeclared software or settings to close a gap with desired state. |
| `device.first_seen` | 1 | The control agent contacted the control plane for the first time on a device. |
| `device.package_action_requested` | 1 | A package install or removal was queued for a device. Either a person asked for it (actor `person`), or a package set to Ensure installed or Ensure latest version required it (actor `system`). An Ensure install carries `trigger` (the setting), `ensureReason` (`missing`, `outdated`, or `pin_mismatch`: installed, but not at a version the pin allows), `fromVersion` and `toVersion`. |
| `device.package_action_completed` | 1 | A package install or removal completed on a device. |
| `device.package_action_failed` | 1 | A package install or removal failed on a device, or was collected by the agent and never reported back. |
| `device.vulnerability_scan_completed` | 1 | A vulnerability scan of a device finished. Carries counts and the new Critical and High CVE ids; the findings themselves are current state, not events. A scan a person asked for also carries its `requestId`. A Mac's scan (`scanner` `brew-vulns`) also carries `coverage`: formulae checked, skipped, and judged by the current formula. |
| `device.vulnerability_scan_failed` | 1 | A vulnerability scan of a device started and produced no findings, with the reason (for example the vulnerability database was unreachable). A scan a person asked for also carries its `requestId`. |
| `device.scanner_installed` | 1 | The vulnerability scanner, or one of its scan tools (cargo-auditable, vulnix; field `scanner`), was installed on a device, or replaced by another version. An admin asked for it by turning scanning on for the org, or for the tools by setting the scan scope to `os_and_tools`. |
| `device.agent_update` | 1 | Agent release update attempted, confirmed by check-in, failed or rolled back. Includes old/new versions and bundled release identity. With `component: tunnel_daemon`, the agent replaced the tunnel daemon of its own release: confirmed once the new daemon connected, rolled back if it did not. |
| `device.enroll_token_created` | 1 | The owner or an admin created a single-use enroll token for a device. Carries the token id and when it expires, never the key. |
| `device.enroll_token_used` | 1 | A device presented its enroll token on its first attest. The token is spent; it names the credential issued in exchange. |
| `device.enroll_token_revoked` | 1 | The owner or an admin cancelled an unused enroll token. |
| `device.credential_issued` | 1 | The control plane issued a device its own credential in exchange for an enroll token. Carries ids only, never the secret. |
| `device.credential_revoked` | 1 | A device credential stopped working: the owner or an admin revoked it (`revoked`), or the device enrolled again and got a new one (`replaced`). The device's next attest with it fails. |
| `device.posture_changed` | 1 | A security fact the agent reports changed: disk encryption, firewall, OS name or version, pending security updates, automatic updates, SIP, Gatekeeper, screen lock, serial, model, or the running kernel (`kernelRelease`, so a reboot into another kernel is on record). On a Mac also `appCopies`: the bundle ids of apps found at two or more paths, sorted and joined with ", "; empty when none. A copy's version moving is not recorded. `changes` holds each changed field as `from` and `to`; null means the agent could not read it. `initial` marks the device's first posture. |
| `device.physical_created` | 1 | The owner or an admin added a physical device (a Mac) for a person. It has a name and a platform, and waits in provisioning until its agent first checks in. The cloud counterpart is `device.created`. |
| `device.reported_lost` | 1 | The owner or an admin reported a Mac lost. Its credentials and unused enroll tokens were revoked, and its owner was signed out, their certificates revoked and their open sessions ended. Carries `ownerPersonId` and the count of each, `signInRevoked`. |
| `device.marked_found` | 1 | The owner or an admin marked a lost Mac found. Carries `lostAt`. Nothing is restored: the Mac needs a new enroll token. |
| `device.physical_archived` | 1 | A Mac was archived, by its owner or by offboarding (`trigger`). Its credentials and unused enroll tokens were revoked. No snapshot. The cloud counterpart is `device.archived`. |
| `device.scan_requested` | 1 | The owner or an admin asked a device, a cloud device or a Mac, to run its vulnerability scan now. Carries `requestId`. The scan that answers it carries the same `requestId` on `device.vulnerability_scan_completed` or `_failed`. A request no scan answers within 24 hours expires, with no further event. See `docs/vulnerability-scanning.md`, "Scan now". |

## Access

| Type | Tier | Description |
| :--- | :--- | :--- |
| `access.certificate_issued` | 1 | A short-lived SSH certificate was issued for a principal. |
| `access.certificate_revoked` | 1 | An SSH certificate was revoked before its expiry. |
| `access.session_started` | 2 | An interactive session started: a terminal, SSH, file browsing on a device, or a read-only inspection of a snapshot. |
| `access.session_ended` | 2 | An interactive session ended after a given duration. |
| `access.session_denied` | 1 | An interactive session was denied, with the reason it was refused. |
| `access.elevation_requested` | 1 | A person requested elevated access (file recovery or shell) with a reason. |
| `access.elevation_granted` | 1 | Elevated access was granted for a limited time. |
| `access.elevation_expired` | 1 | A granted elevation expired. |

## Approval

| Type | Tier | Description |
| :--- | :--- | :--- |
| `approval.requested` | 1 | An approval was requested for a sensitive action. |
| `approval.granted` | 1 | An approval request was granted by one or more approvers. |
| `approval.denied` | 1 | An approval request was denied by one or more approvers. |
| `approval.expired` | 1 | An approval request expired without a decision. |

## Snapshot

| Type | Tier | Description |
| :--- | :--- | :--- |
| `snapshot.created` | 1 | A snapshot was created on archive, upgrade, or manual trigger. |
| `snapshot.restored` | 1 | A snapshot was restored to a target device under approval. |
| `snapshot.expired` | 1 | A snapshot passed its retention window: its captured disks were destroyed at the provider and the record was marked expired. |
| `snapshot.data_missing` | 1 | A disk a snapshot recorded was found missing at the provider while its retention window was still open. |
| `snapshot.legal_hold_set` | 1 | A legal hold was placed on a snapshot, suspending its retention expiry. |
| `snapshot.legal_hold_cleared` | 1 | A legal hold on a snapshot was cleared. |

## Cloud

| Type | Tier | Description |
| :--- | :--- | :--- |
| `cloud.credential_federated` | 1 | The org's Azure subscription was federated via OIDC for a subject. |
| `cloud.credential_rejected` | 1 | An attempted cloud credential federation was rejected. |
| `cloud.resource_created` | 1 | A cloud resource was created on the customer's subscription. |
| `cloud.resource_deleted` | 1 | A cloud resource was deleted from the customer's subscription. |

## Agent

| Type | Tier | Description |
| :--- | :--- | :--- |
| `agent.attested` | 2 | The control agent successfully attested to the control plane. |
| `agent.attestation_failed` | 1 | The control agent failed to attest to the control plane. |
