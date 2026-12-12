import type { DeviceSummary } from "./devices";

/**
 * Enroll tokens and device credentials, as the console and CLI see them (decision D8).
 * No secret is ever listed. The plain enroll token appears once, in
 * `CreateEnrollTokenResponse`. See `docs/agents.md`, "Enroll tokens".
 */

/** `active` until it is used, revoked or past `expiresAt`. */
export type EnrollTokenStatus = "active" | "used" | "revoked" | "expired";

export interface EnrollTokenView {
  readonly id: string;
  readonly deviceId: string;
  readonly status: EnrollTokenStatus;
  readonly createdByPersonId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly usedAt: string | null;
  readonly revokedAt: string | null;
  readonly revokedByPersonId: string | null;
}

export type DeviceCredentialStatus = "active" | "revoked" | "replaced";

export interface DeviceCredentialView {
  readonly id: string;
  readonly deviceId: string;
  readonly status: DeviceCredentialStatus;
  readonly enrollTokenId: string | null;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
  readonly revokedAt: string | null;
  readonly revokedByPersonId: string | null;
}

/** `POST /api/v1/devices/:id/enroll-tokens`. `token` is shown this once and never again. */
export interface CreateEnrollTokenResponse {
  readonly enrollToken: EnrollTokenView;
  readonly token: string;
  /**
   * A ready-to-run shell line. For a cloud device it points the systemd agent at the token.
   * For a physical device (a Mac) it fetches `/install/mac.sh` and runs it with the token.
   */
  readonly command: string;
  /**
   * A Mac only, and only when this control plane serves the installer package: the other way to
   * install. `url` is the package (`GET /install/mac.pkg`), and `enrollCommand` what to run once
   * it is installed. See `docs/agents.md`, "The installer package".
   */
  readonly macPackage?: MacPackageEnrollment | null;
}

/** Installing a Mac with the package, then enrolling it with the token. */
export interface MacPackageEnrollment {
  readonly url: string;
  readonly enrollCommand: string;
  /** Signed with a Developer ID and notarized, so Gatekeeper accepts it. */
  readonly notarized: boolean;
}

/** The platforms a physical device can be. Apple Silicon Macs only (decision D7). */
export type PhysicalDevicePlatform = "darwin";

/**
 * `POST /api/v1/devices/physical`. The owner adds a Mac for themselves, or an admin adds one for
 * any person in the org. `ownerPersonId` omitted means the caller. `name` omitted or blank
 * picks a generated name.
 */
export interface AddPhysicalDeviceRequest {
  readonly platform: PhysicalDevicePlatform;
  readonly ownerPersonId?: string;
  readonly name?: string;
}

/**
 * The new device, in `provisioning` until its agent first checks in, and its first enroll
 * token. `token` is shown this once; `command` is what the person runs on the Mac.
 */
export interface AddPhysicalDeviceResponse extends CreateEnrollTokenResponse {
  readonly device: DeviceSummary;
}

/** `GET /api/v1/devices/:id/enrollment`. Newest first. */
export interface DeviceEnrollmentResponse {
  readonly enrollTokens: ReadonlyArray<EnrollTokenView>;
  readonly credentials: ReadonlyArray<DeviceCredentialView>;
}

/**
 * What reporting a Mac lost revoked, as counts. Each one is also recorded on its own
 * (`device.credential_revoked`, `device.enroll_token_revoked`, `access.certificate_revoked`,
 * `access.session_ended`).
 */
export interface ReportLostRevoked {
  /** The Mac's own device credentials. Its next attest fails. */
  readonly deviceCredentials: number;
  /** Its unused enroll tokens. */
  readonly enrollTokens: number;
  /** The owner's live SSH certificates. */
  readonly certificates: number;
  /** The owner's live terminal, file and SSH sessions, ended now. */
  readonly sessions: number;
  /**
   * The owner's console sessions and CLI tokens, everywhere. That includes the one that made
   * this request when the owner reported it. False when the device has no owner.
   */
  readonly signIn: boolean;
}

/** `POST /api/v1/devices/:id/report-lost`. The owner or an admin. Recorded as `device.reported_lost`. */
export interface ReportDeviceLostResponse {
  readonly device: DeviceSummary;
  readonly revoked: ReportLostRevoked;
}

/**
 * `POST /api/v1/devices/:id/mark-found`. The owner or an admin. Recorded as
 * `device.marked_found`. Restores nothing: the Mac enrolls again with a new enroll token.
 */
export interface MarkDeviceFoundResponse {
  readonly device: DeviceSummary;
}

/**
 * The error code for an action that does not apply to this kind of device. HTTP 422.
 * `not_supported_for_physical_device`: power, restart, resize, upgrade, snapshots, restore and
 * live access (terminal, files, SSH) on a Mac. `not_supported_for_cloud_device`: reporting a
 * cloud device lost or found.
 */
export type DeviceKindNotSupportedCode =
  | "not_supported_for_physical_device"
  | "not_supported_for_cloud_device";
