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
  /** A ready-to-run shell line for a device that runs the agent under systemd. */
  readonly command: string;
}

/** `GET /api/v1/devices/:id/enrollment`. Newest first. */
export interface DeviceEnrollmentResponse {
  readonly enrollTokens: ReadonlyArray<EnrollTokenView>;
  readonly credentials: ReadonlyArray<DeviceCredentialView>;
}
