import type { DomainEvent } from "@cloudable/events";
import type { events } from "@cloudable/schema";
import { packageNameFromSettingKey } from "../domain/device/manifest";

/** The shape a raw `db.select().from(events)` row comes back as. */
export type RawEventRow = typeof events.$inferSelect;

/**
 * One side of a package manifest change, rendered for a reader rather than a
 * parser. `null` means the package had no entry on that side.
 *
 * The values matter here in a way they do not for most settings: "docker was
 * changed" tells an auditor nothing, while "docker: any -> pinned 24" is the
 * whole answer. Both write paths compute previous/current already, so this
 * only has to print them.
 */
const describePackageState = (state: unknown): string => {
  if (state === null || state === undefined) return "not declared";
  const value = state as { versionPin?: unknown; pinned?: unknown; excluded?: unknown };
  if (value.excluded === true) return "excluded";
  const version = typeof value.versionPin === "string" ? value.versionPin : "any version";
  return value.pinned === true ? `${version}, locked` : version;
};

/**
 * An event from before lock flags existed has none, and every field it set was locked then.
 */
const profileCreationFieldsSummary = (fields: {
  provider: string | null;
  region: string | null;
  size: string | null;
  image: string | null;
  providerLocked?: boolean;
  regionLocked?: boolean;
  sizeLocked?: boolean;
  imageLocked?: boolean;
}): string =>
  (["provider", "region", "size", "image"] as const)
    .filter((key) => fields[key] !== null)
    .map((key) => {
      const locked = fields[`${key}Locked`] ?? true;
      return `${key} ${fields[key]}${locked ? " (locked)" : " (starting value)"}`;
    })
    .join(", ");

const packageChangeSummary = (
  packageName: string,
  previous: unknown,
  current: unknown,
  scope: string,
): string =>
  `Package "${packageName}" at ${scope} scope: ${describePackageState(previous)} -> ${describePackageState(current)}.`;

export interface EvidenceActor {
  type: RawEventRow["actorType"];
  id: string;
}

/**
 * Cloud-specific detail, exposed as extensions alongside the normalised
 * contract. Populated only for the `cloud.*` event domain — the
 * one place Cloudable's Azure-specific vocabulary (subscription ids,
 * resource ids, OIDC subjects) is allowed to leak past the cloud-agnostic
 * shape everything else in `EvidenceRecord` sticks to. `summary` still
 * carries the human-readable line for every event, cloud or not; this is
 * the machine-readable sibling for the cloud domain specifically, not a
 * replacement for it.
 */
export type EvidenceExtensions =
  | { cloud: { subscriptionId: string; subject: string } }
  | { cloud: { subject: string; reason: string } }
  | { cloud: { resourceId: string; kind: string } };

/**
 * The normalised, cloud-agnostic evidence shape auditors read.
 *
 * This is a PURE, STATELESS transform over one raw `events` row — nothing
 * declared in this file is ever persisted. Forensics always has the raw
 * `events` row as the ultimate source of truth; this projection can never
 * silently diverge from it because it is recomputed from it on every read,
 * not stored and hand-maintained alongside it.
 */
export interface EvidenceRecord {
  id: string;
  type: string;
  occurredAt: string;
  recordedAt: string;
  orgId: string;
  actor: EvidenceActor;
  deviceId: string | null;
  correlationId: string;
  summary: string;
  /** Cloud-domain detail only — `undefined` for every other event type. */
  extensions?: EvidenceExtensions;
}

/** Projects one raw `events` row into the normalised evidence shape. */
export function projectEvent(row: RawEventRow): EvidenceRecord {
  const extensions = extensionsFor(row);
  return {
    id: row.id,
    type: row.type,
    occurredAt: row.occurredAt.toISOString(),
    recordedAt: row.recordedAt.toISOString(),
    orgId: row.orgId,
    actor: { type: row.actorType, id: row.actorId },
    deviceId: row.deviceId,
    correlationId: row.correlationId,
    summary: summarize(row),
    // Spread rather than a plain `extensions: extensions` assignment: with
    // `exactOptionalPropertyTypes` on, an optional field may be omitted but
    // never explicitly set to `undefined`, so a non-cloud event must leave
    // the key out entirely rather than present-with-`undefined`.
    ...(extensions !== undefined ? { extensions } : {}),
  };
}

function assertNever(x: never): never {
  throw new Error(`evidence projection: unhandled event type ${JSON.stringify(x)}`);
}

/**
 * One human/auditor-readable sentence per event type, derived only from the
 * event's type and payload. Written as an exhaustive switch over
 * `DomainEvent["type"]` (via `assertNever` below) so that — mirroring
 * `@cloudable/events`'s `EVENT_METADATA` completeness guarantee — adding a
 * new event type without teaching this function to summarise it is a
 * compile error, not a silently blank row in the audit export.
 */
/** Reads as prose in an evidence timeline. Only `snapshot_files` needs translating; the
 * other three are already the words a person would use. Falls through to the raw value so
 * a method added later shows up as itself rather than as nothing. */
const sessionMethodLabel = (method: string): string =>
  method === "snapshot_files" ? "snapshot file" : method;

function summarize(row: RawEventRow): string {
  // The write path (`EventBus.publish`) only ever inserts validated
  // `DomainEvent` rows, so this cast is safe: `row.type` narrows the union
  // and `row.payload` narrows with it in every case below.
  const event = row as unknown as DomainEvent;

  switch (event.type) {
    case "org.created":
      return `Org "${event.payload.name}" was created.`;
    case "org.setting_changed": {
      const packageName = packageNameFromSettingKey(event.payload.key);
      if (packageName !== null) {
        return packageChangeSummary(
          packageName,
          event.payload.previous,
          event.payload.current,
          event.payload.level,
        );
      }
      return `Setting "${event.payload.key}" changed from ${JSON.stringify(event.payload.previous)} to ${JSON.stringify(event.payload.current)} at ${event.payload.level} level.`;
    }
    case "org.integration_connected":
      return `A ${event.payload.kind} integration ("${event.payload.identifier}") was connected.`;
    case "org.integration_removed":
      return `A ${event.payload.kind} integration ("${event.payload.identifier}") was removed.`;
    case "org.events_expired":
      return `${event.payload.deletedCount} event(s) older than ${event.payload.cutoff} were deleted under the org's ${event.payload.retentionDays}-day event retention window.`;
    case "org.events_rewritten":
      return `Migration ${event.payload.migration} rewrote ${event.payload.rewrittenCount} stored event(s): ${event.payload.typeRenames.map((r) => `${r.from} -> ${r.to} (${r.count})`).join(", ") || "no type renames"}.`;

    case "person.added":
      return `${event.payload.email} was added to the org (${event.payload.source}).`;
    case "person.activated":
      return "A person's account was activated.";
    case "person.deactivated":
      return event.payload.certificatesRevoked === undefined
        ? `A person's account was deactivated (${event.payload.source}).`
        : `A person's account was deactivated (${event.payload.source}). They were signed out: ${event.payload.certificatesRevoked} certificate(s) revoked, ${event.payload.sessionsEnded ?? 0} live session(s) ended.`;
    case "person.role_changed":
      return `A person's role changed from "${event.payload.previous}" to "${event.payload.current}".`;
    case "person.email_changed":
      return `A person's email changed from ${event.payload.previous} to ${event.payload.current}. Their sessions and CLI tokens were revoked.`;
    case "person.approver_changed":
      return event.payload.current
        ? "A person was made an approver."
        : "A person is no longer an approver.";
    case "person.name_changed":
      return `A person's name changed from ${event.payload.previous ?? "none"} to ${event.payload.current ?? "none"}.`;
    case "person.scim_linked":
      return `A person added ${event.payload.previousSource === "idp" ? "at first sign-in" : event.payload.previousSource === "manual" ? "by hand" : "by SCIM"} is now managed by the identity provider over SCIM${event.payload.externalId ? ` (external id ${event.payload.externalId})` : ""}.`;
    case "org.scim_token_created":
      return `A SCIM token (${event.payload.tokenId}) was created for the identity provider.`;
    case "org.scim_token_revoked":
      return `A SCIM token (${event.payload.tokenId}) was revoked.`;

    case "device.created":
      return `Device "${event.payload.name}" was declared (${event.payload.region}, ${event.payload.size}, ${event.payload.image})${event.payload.profileId ? ` on profile ${event.payload.profileId}` : ""}.`;
    case "device.provisioned":
      return `Device finished provisioning as cloud resource ${event.payload.cloudResourceId}.`;
    case "device.provisioning_failed":
      return `Device provisioning failed at stage "${event.payload.stage}": ${event.payload.error}.`;
    case "device.owner_assigned":
      return event.payload.previousPersonId
        ? `Device owner changed from ${event.payload.previousPersonId} to ${event.payload.personId}.`
        : `Device owner assigned to ${event.payload.personId}.`;
    case "device.owner_cleared":
      return `Device owner (${event.payload.previousPersonId}) was cleared.`;
    case "device.started":
      return "Device was started.";
    case "device.stopped":
      return `Device was stopped (${event.payload.initiator}).`;
    case "device.reimaged":
      return `Device image was replaced: ${event.payload.previousImage} -> ${event.payload.currentImage}.`;
    case "device.setting_changed": {
      const packageName = packageNameFromSettingKey(event.payload.key);
      if (packageName !== null) {
        return packageChangeSummary(
          packageName,
          event.payload.previous,
          event.payload.current,
          "device",
        );
      }
      return `Device setting "${event.payload.key}" was changed, overriding the ${event.payload.overridesLevel} default.`;
    }
    case "device.offboarded":
      return `Device was offboarded from ${event.payload.previousOwnerId} under approval ${event.payload.approvalId}.`;
    case "device.archived":
      return `Device was archived with snapshot ${event.payload.snapshotId}, retained until ${event.payload.retentionExpiresAt}.`;
    case "device.state_reported": {
      const keys = Object.keys(event.payload.changes);
      return `Agent reported changed state: ${keys.length > 0 ? keys.join(", ") : "no fields"}.`;
    }
    case "device.drift_detected":
      return `Drift detected: ${event.payload.undeclaredPackages.length} undeclared package(s), ${event.payload.undeclaredPorts.length} undeclared port(s)${event.payload.undeclaredAptSources?.length ? `, undeclared apt source(s): ${event.payload.undeclaredAptSources.join(", ")}` : ""}.`;
    case "device.drift_resolved": {
      const removed = event.payload.removed;
      if (event.payload.removedAptSources?.length) {
        return `Drift resolved: apt source(s) ${event.payload.removedAptSources.join(", ")} no longer on the device or now approved.`;
      }
      return `Drift resolved under approval ${event.payload.approvalId}: removed ${removed.length > 0 ? removed.join(", ") : "nothing"}.`;
    }
    case "device.reconciled": {
      const keys = Object.keys(event.payload.changes);
      return `Reconciliation closed a gap with desired state: ${keys.length > 0 ? keys.join(", ") : "no fields"}.`;
    }
    case "device.first_seen":
      return `Control agent (v${event.payload.agentVersion}) contacted the control plane for the first time.`;

    // "requested", not "scope", deliberately. `deviceScope` is what the
    // caller asked `cloudable login` for; it is recorded here and on the
    // `certificates` row, but it is not carried in the certificate, so sshd
    // never sees it and nothing narrows the certificate to those devices.
    // An auditor reading "scope: m-abc" would reasonably take it as a
    // restriction that held. Until `docs/access.md`'s principal scheme is
    // wired up, this sentence must not imply one.
    case "access.certificate_issued":
      return `SSH certificate issued to ${event.payload.principal}, expiring ${event.payload.expiresAt} (devices requested: ${event.payload.deviceScope}; not enforced by the certificate).`;
    case "access.certificate_revoked":
      return `SSH certificate ${event.payload.certificateId} was revoked: ${event.payload.reason}.`;
    case "access.session_started":
      return `A ${sessionMethodLabel(event.payload.method)} session started as OS user "${event.payload.osUser}".`;
    case "access.session_ended":
      return `A session ended after ${event.payload.durationSeconds}s.`;
    case "access.session_denied":
      return `A ${sessionMethodLabel(event.payload.method)} session was denied: ${event.payload.reason}.`;
    case "access.elevation_requested":
      return `Elevated access (${event.payload.level}) was requested: ${event.payload.reason}.`;
    case "access.elevation_granted":
      return `Elevated access (${event.payload.level}) was granted until ${event.payload.expiresAt}.`;
    case "access.elevation_expired":
      return `Elevated access (${event.payload.level}) expired.`;

    case "approval.requested":
      return `Approval requested for ${event.payload.actionType} (${event.payload.mode} mode): ${event.payload.reason}.`;
    case "approval.granted":
      return `Approval for ${event.payload.actionType} was granted by ${event.payload.approverIds.join(", ") || "no approvers recorded"}.`;
    case "approval.denied":
      return `Approval for ${event.payload.actionType} was denied by ${event.payload.approverIds.join(", ") || "no approvers recorded"}: ${event.payload.reason}.`;
    case "approval.expired":
      return `Approval for ${event.payload.actionType} expired without a decision.`;

    case "snapshot.created":
      return `Snapshot created (${event.payload.trigger}) in ${event.payload.region}, ${event.payload.sizeBytes} bytes.`;
    case "snapshot.restored":
      return `Snapshot restored (${event.payload.mode}) to device ${event.payload.targetDeviceId} under approval ${event.payload.approvalId}.`;
    case "snapshot.data_missing":
      return `${event.payload.missingDiskExternalIds.length} of ${event.payload.recordedDiskCount} disk(s) this snapshot recorded were missing at the provider, with retention open until ${event.payload.expiresAt}. The data is gone early; the record is not.`;
    case "snapshot.expired":
      return `Snapshot created ${event.payload.createdAt} expired after its ${event.payload.retentionDays}-day retention window.`;
    case "snapshot.legal_hold_set":
      return `A legal hold was placed on a snapshot: ${event.payload.reason}.`;
    case "snapshot.legal_hold_cleared":
      return `A legal hold on a snapshot was cleared: ${event.payload.reason}.`;

    case "cloud.credential_federated":
      return `Azure subscription ${event.payload.subscriptionId} was federated via OIDC for subject ${event.payload.subject}.`;
    case "cloud.credential_rejected":
      return `Cloud credential federation for subject ${event.payload.subject} was rejected: ${event.payload.reason}.`;
    case "cloud.resource_created":
      return `Cloud resource created: ${event.payload.kind} (${event.payload.resourceId}).`;
    case "cloud.resource_deleted":
      return `Cloud resource deleted: ${event.payload.kind} (${event.payload.resourceId}).`;

    case "device.package_action_requested": {
      const pin = event.payload.versionPin ? ` (version ${event.payload.versionPin})` : "";
      const verb = event.payload.op === "install" ? "install" : "removal";
      return `Requested ${verb} of "${event.payload.packageName}"${pin} on this device.`;
    }
    case "device.package_action_completed": {
      const version = event.payload.installedVersion ? ` (${event.payload.installedVersion})` : "";
      // On a Mac: whose Homebrew it went into.
      const asUser = event.payload.osUser ? `, as OS user "${event.payload.osUser}"` : "";
      return event.payload.op === "install"
        ? `Installed "${event.payload.packageName}"${version} on this device${asUser}.`
        : `Removed "${event.payload.packageName}" from this device${asUser}.`;
    }
    case "device.package_action_failed": {
      const verb = event.payload.op === "install" ? "Install" : "Removal";
      // An action nobody ever reported back on is a different failure from one
      // the package manager refused, and reads as one.
      return event.payload.expired
        ? `${verb} of "${event.payload.packageName}" was never reported back by the agent.`
        : `${verb} of "${event.payload.packageName}" failed: ${event.payload.reason}`;
    }

    case "device.vulnerability_scan_completed": {
      const { counts } = event.payload;
      const found = `${counts.critical} critical, ${counts.high} high, ${counts.medium} medium, ${counts.low} low`;
      const moved = `${event.payload.newFindings} new, ${event.payload.resolvedFindings} resolved`;
      return `Vulnerability scan completed with ${event.payload.scanner} ${event.payload.scannerVersion}: ${found} (${moved}).`;
    }
    case "device.vulnerability_scan_failed":
      return `Vulnerability scan failed: ${event.payload.reason}.`;
    case "device.agent_update":
      if (event.payload.component === "tunnel_daemon") {
        return `Tunnel daemon update ${event.payload.status}: ${event.payload.oldVersion} → ${event.payload.newVersion} (release ${event.payload.releaseId}).${event.payload.detail ? ` ${event.payload.detail}` : ""}`;
      }
      return `Agent update ${event.payload.status}: ${event.payload.oldVersion} → ${event.payload.newVersion} (release ${event.payload.releaseId}).${event.payload.detail ? ` ${event.payload.detail}` : ""}`;
    case "device.scan_requested":
      return "A vulnerability scan of this device was asked for now, outside the org's schedule.";
    case "device.scanner_installed": {
      const from = event.payload.previousVersion
        ? ` (replacing ${event.payload.previousVersion})`
        : "";
      return `Vulnerability scanner ${event.payload.scanner} ${event.payload.version} installed on this device${from}.`;
    }

    case "agent.attested":
      return `Control agent attested via ${event.payload.method}.`;
    case "agent.attestation_failed":
      return `Control agent attestation failed via ${event.payload.method}: ${event.payload.reason}.`;

    case "idp_roles.granted":
      return `The identity provider set person ${event.payload.subject}'s grants to [${event.payload.newGrants.join(", ")}] (were [${event.payload.previousGrants.join(", ")}]).`;
    case "idp_roles.revalidated":
      return `The identity provider confirmed person ${event.payload.subject}'s grants [${event.payload.newGrants.join(", ")}].`;
    case "idp_roles.denied":
      return `Sign-in refused for person ${event.payload.subject} (${event.payload.reason}): grants [${event.payload.previousGrants.join(", ")}] removed, every session and credential ended.`;
    case "idp_roles.local_change_refused":
      return `A role change for ${event.payload.subject} in Cloudable was refused: roles are managed by the identity provider.`;
    case "idp_roles.activation":
      return `Roles from the identity provider: ${event.payload.reason}.`;

    case "profile.created": {
      const fields = profileCreationFieldsSummary(event.payload);
      return `Profile "${event.payload.name}" (${event.payload.profileId}) was created${fields ? ` with ${fields}` : ""}.`;
    }
    case "profile.updated":
      return `Profile ${event.payload.profileId} changed from ${JSON.stringify(event.payload.previous)} to ${JSON.stringify(event.payload.current)}.`;
    case "profile.setting_changed": {
      const packageName = packageNameFromSettingKey(event.payload.key);
      if (packageName !== null) {
        return packageChangeSummary(
          packageName,
          event.payload.previous,
          event.payload.current,
          `profile ${event.payload.profileId}`,
        );
      }
      return `Setting "${event.payload.key}" on profile ${event.payload.profileId} changed from ${JSON.stringify(event.payload.previous)} to ${JSON.stringify(event.payload.current)}.`;
    }
    case "profile.archived":
      return `Profile "${event.payload.name}" (${event.payload.profileId}) was archived.`;
    case "profile.base_changed":
      return `Profile ${event.payload.profileId} ${event.payload.baseProfileId ? `now extends profile ${event.payload.baseProfileId}` : "now extends no profile"} (before: ${event.payload.previousBaseProfileId ? `profile ${event.payload.previousBaseProfileId}` : "none"}).`;
    case "device.resized":
      return `Device size changed from ${event.payload.fromSize} to ${event.payload.toSize} under approval ${event.payload.approvalId}.`;
    case "device.resize_failed":
      return `Approved size change from ${event.payload.fromSize} to ${event.payload.toSize} failed: ${event.payload.reason}.`;
    case "device.stop_failed":
      return `Stopping the device failed; it keeps running: ${event.payload.reason}.`;
    case "device.start_failed":
      return `Starting the device failed; it stays stopped: ${event.payload.reason}.`;
    case "org.apt_repository_added":
      return `Apt repository "${event.payload.name}" (${event.payload.url} ${event.payload.suite} ${event.payload.components.join(" ")}) was added under approval ${event.payload.approvalId}, signing key ${event.payload.fingerprint}.`;
    case "org.apt_repository_removed":
      return `Apt repository "${event.payload.name}" (signing key ${event.payload.fingerprint}) was removed under approval ${event.payload.approvalId}.`;
    case "device.apt_repository_configured":
      return `Approved apt repository ${event.payload.repositoryId} is in place on the device.`;
    case "device.apt_repository_removed":
      return `Approved apt repository ${event.payload.repositoryId} is gone from the device.`;
    case "device.enroll_token_created":
      return `Enroll token ${event.payload.tokenId} was created for the device, valid until ${event.payload.expiresAt}.`;
    case "device.enroll_token_used":
      return `Enroll token ${event.payload.tokenId} was used; device credential ${event.payload.credentialId} was issued for it.`;
    case "device.enroll_token_revoked":
      return `Enroll token ${event.payload.tokenId} was revoked before use.`;
    case "device.credential_issued":
      return `Device credential ${event.payload.credentialId} was issued in exchange for enroll token ${event.payload.tokenId}.`;
    case "device.credential_revoked":
      return event.payload.reason === "replaced"
        ? `Device credential ${event.payload.credentialId} was replaced by a newer one.`
        : `Device credential ${event.payload.credentialId} was revoked.`;
    case "device.posture_changed": {
      const fields = Object.entries(event.payload.changes)
        .map(([field, change]) => `${field} ${String(change.from)} -> ${String(change.to)}`)
        .join(", ");
      return event.payload.initial
        ? `The device reported its security posture for the first time: ${fields}.`
        : `The device's security posture changed: ${fields}.`;
    }
    case "device.physical_created":
      return `Physical device "${event.payload.name}" (${event.payload.platform}) was added and waits for its agent's first check-in.`;
    case "device.reported_lost": {
      const p = event.payload;
      return `Physical device was reported lost. Revoked: ${p.deviceCredentialsRevoked} device credential(s), ${p.enrollTokensRevoked} enroll token(s), ${p.certificatesRevoked} certificate(s), ${p.sessionsEnded} live session(s)${p.signInRevoked ? ", and every sign-in of the owner" : ""}.`;
    }
    case "device.marked_found":
      return `Physical device reported lost at ${event.payload.lostAt} was marked found. Nothing was restored; it enrolls again with a new enroll token.`;
    case "device.physical_archived":
      return event.payload.trigger === "offboarding"
        ? "Physical device was archived when its owner was offboarded. Its credentials were revoked."
        : "Physical device was archived by its owner. Its credentials were revoked.";
    case "device.profile_assigned":
      return `Device moved from ${event.payload.previousProfileId ? `profile ${event.payload.previousProfileId}` : "no profile"} to ${event.payload.profileId ? `profile ${event.payload.profileId}` : "no profile"}.`;

    default:
      return assertNever(event);
  }
}

/**
 * Cloud-specific detail for `EvidenceRecord.extensions`. Written
 * as its own exhaustive switch — mirroring `summarize`'s — so that adding a
 * new event type to `@cloudable/events` without teaching this function
 * what to do with it fails `bun run typecheck`, exactly like `summarize`.
 * Every non-cloud event type explicitly falls through to `undefined`: they
 * have nothing cloud-specific to add, so `extensions` stays absent for them
 * rather than an empty object.
 */
function extensionsFor(row: RawEventRow): EvidenceExtensions | undefined {
  const event = row as unknown as DomainEvent;

  switch (event.type) {
    case "cloud.credential_federated":
      return {
        cloud: { subscriptionId: event.payload.subscriptionId, subject: event.payload.subject },
      };
    case "cloud.credential_rejected":
      return { cloud: { subject: event.payload.subject, reason: event.payload.reason } };
    case "cloud.resource_created":
    case "cloud.resource_deleted":
      return { cloud: { resourceId: event.payload.resourceId, kind: event.payload.kind } };

    case "org.created":
    case "org.setting_changed":
    case "org.integration_connected":
    case "org.integration_removed":
    case "org.events_expired":
    case "org.events_rewritten":
    case "person.added":
    case "person.activated":
    case "person.deactivated":
    case "person.role_changed":
    case "person.email_changed":
    case "person.approver_changed":
    case "person.name_changed":
    case "person.scim_linked":
    case "org.scim_token_created":
    case "org.scim_token_revoked":
    case "device.created":
    case "device.provisioned":
    case "device.provisioning_failed":
    case "device.owner_assigned":
    case "device.owner_cleared":
    case "device.started":
    case "device.stopped":
    case "device.reimaged":
    case "device.setting_changed":
    case "device.offboarded":
    case "device.archived":
    case "device.state_reported":
    case "device.drift_detected":
    case "device.drift_resolved":
    case "device.reconciled":
    case "device.agent_update":
    case "device.first_seen":
    case "access.certificate_issued":
    case "access.certificate_revoked":
    case "access.session_started":
    case "access.session_ended":
    case "access.session_denied":
    case "access.elevation_requested":
    case "access.elevation_granted":
    case "access.elevation_expired":
    case "approval.requested":
    case "approval.granted":
    case "approval.denied":
    case "approval.expired":
    case "snapshot.created":
    case "snapshot.restored":
    case "snapshot.data_missing":
    case "snapshot.expired":
    case "snapshot.legal_hold_set":
    case "snapshot.legal_hold_cleared":
    case "device.package_action_requested":
    case "device.package_action_completed":
    case "device.package_action_failed":
    case "device.vulnerability_scan_completed":
    case "device.vulnerability_scan_failed":
    case "device.scan_requested":
    case "device.scanner_installed":
    case "agent.attested":
    case "agent.attestation_failed":
    case "idp_roles.granted":
    case "idp_roles.revalidated":
    case "idp_roles.denied":
    case "idp_roles.local_change_refused":
    case "idp_roles.activation":
    case "profile.created":
    case "profile.updated":
    case "profile.setting_changed":
    case "profile.archived":
    case "profile.base_changed":
    case "device.profile_assigned":
    case "device.resized":
    case "device.resize_failed":
    case "device.stop_failed":
    case "device.start_failed":
    case "org.apt_repository_added":
    case "org.apt_repository_removed":
    case "device.apt_repository_configured":
    case "device.apt_repository_removed":
    case "device.enroll_token_created":
    case "device.enroll_token_used":
    case "device.enroll_token_revoked":
    case "device.credential_issued":
    case "device.credential_revoked":
    case "device.posture_changed":
    case "device.physical_created":
    case "device.reported_lost":
    case "device.marked_found":
    case "device.physical_archived":
      return undefined;

    default:
      return assertNever(event);
  }
}
