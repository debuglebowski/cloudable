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
