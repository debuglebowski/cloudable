/**
 * SCIM tokens: the bearer token Microsoft Entra ID presents to this control plane's SCIM
 * endpoint. See `docs/access.md`, "SCIM provisioning".
 */
export interface ScimToken {
  id: string;
  createdAt: string;
  createdByPersonId: string;
  /** The last SCIM request that presented this token. The console shows it as the last sync. */
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface ListScimTokensResponse {
  /** What to paste into Entra as the Tenant URL: `<control plane>/scim/v2`. */
  endpoint: string;
  items: ScimToken[];
}

/** The plain token is in this response only. Cloudable keeps a hash. */
export interface CreateScimTokenResponse extends ScimToken {
  token: string;
  endpoint: string;
}
