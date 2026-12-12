import type { AccessEvent } from "./domains/access";
import type { AgentEvent } from "./domains/agent";
import type { ApprovalEvent } from "./domains/approval";
import type { CloudEvent } from "./domains/cloud";
import type { DeviceEvent } from "./domains/device";
import type { IdpRolesEvent } from "./domains/idp-roles";
import type { OrgEvent } from "./domains/org";
import type { PersonEvent } from "./domains/person";
import type { ProfileEvent } from "./domains/profile";
import type { SnapshotEvent } from "./domains/snapshot";

export type DomainEvent =
  | OrgEvent
  | PersonEvent
  | DeviceEvent
  | AccessEvent
  | ApprovalEvent
  | SnapshotEvent
  | CloudEvent
  | AgentEvent
  | IdpRolesEvent
  | ProfileEvent;

/**
 * The full, ordered catalogue of event type names.
 *
 * This is a public interface: additive only, never renamed
 * or removed. `__tests__/catalogue.snapshot.test.ts` snapshots this array
 * so that any rename/removal fails CI.
 *
 * One exception, made once: `machine.*` became `device.*` when the product
 * renamed machine to device. Migration 0038 rewrote the stored events and
 * recorded `org.events_rewritten` for each org it touched. Do not repeat it.
 */
export const EVENT_TYPES = [
  // --- org ---
  "org.created",
  "org.setting_changed",
  "org.integration_connected",
  "org.integration_removed",
  "org.events_expired",

  // --- person ---
  "person.added",
  "person.activated",
  "person.deactivated",
  "person.role_changed",

  // --- device ---
  "device.created",
  "device.provisioned",
  "device.provisioning_failed",
  "device.owner_assigned",
  "device.owner_cleared",
  "device.started",
  "device.stopped",
  "device.reimaged",
  "device.setting_changed",
  "device.offboarded",
  "device.archived",
  "device.state_reported",
  "device.drift_detected",
  "device.drift_resolved",
  "device.reconciled",
  "device.first_seen",
  "device.package_action_requested",
  "device.package_action_completed",
  "device.package_action_failed",
  "device.vulnerability_scan_completed",
  "device.vulnerability_scan_failed",
  "device.scanner_installed",
  "device.agent_update",

  // --- access ---
  "access.certificate_issued",
  "access.certificate_revoked",
  "access.session_started",
  "access.session_ended",
  "access.session_denied",
  "access.elevation_requested",
  "access.elevation_granted",
  "access.elevation_expired",

  // --- approval ---
  "approval.requested",
  "approval.granted",
  "approval.denied",
  "approval.expired",

  // --- snapshot ---
  "snapshot.created",
  "snapshot.restored",
  "snapshot.expired",
  "snapshot.data_missing",
  "snapshot.legal_hold_set",
  "snapshot.legal_hold_cleared",

  // --- cloud ---
  "cloud.credential_federated",
  "cloud.credential_rejected",
  "cloud.resource_created",
  "cloud.resource_deleted",

  // --- agent ---
  "agent.attested",
  "agent.attestation_failed",

  // --- person (added later; kept at the end so nothing above moves) ---
  "person.email_changed",
  "person.approver_changed",

  // --- idp_roles (roles from the identity provider; names shared with Kahuna and SlayZone) ---
  "idp_roles.granted",
  "idp_roles.denied",
  "idp_roles.revalidated",
  "idp_roles.local_change_refused",
  "idp_roles.activation",

  // --- profile (org → profile → device) ---
  "profile.created",
  "profile.updated",
  "profile.setting_changed",
  "profile.archived",
  "profile.base_changed",
  "device.profile_assigned",

  // --- approved apt repositories ---
  "org.apt_repository_added",
  "org.apt_repository_removed",
  "device.apt_repository_configured",
  "device.apt_repository_removed",

  // --- device size ---
  "device.resized",
  "device.resize_failed",

  // --- device stop and start (a person's explicit action, never automatic) ---
  "device.stop_failed",
  "device.start_failed",

  // --- the one-time machine -> device rename of stored events (migration 0038) ---
  "org.events_rewritten",

  // --- enrollment: single-use enroll tokens and per-device credentials (decision D8) ---
  "device.enroll_token_created",
  "device.enroll_token_used",
  "device.enroll_token_revoked",
  "device.credential_issued",
  "device.credential_revoked",

  // --- posture: security facts the agent reports (decision D9) ---
  "device.posture_changed",

  // --- physical devices: a Mac a person holds (Mac plan, section 2) ---
  "device.physical_created",

  // --- physical devices: lost and found, archived (Mac plan, section 7) ---
  "device.reported_lost",
  "device.marked_found",
  "device.physical_archived",

  // --- vulnerability scanning: a person asks a device to scan now ---
  "device.scan_requested",

  // --- SCIM provisioning from the identity provider ---
  "org.scim_token_created",
  "org.scim_token_revoked",
  "person.name_changed",
  "person.scim_linked",
] as const satisfies ReadonlyArray<DomainEvent["type"]>;
