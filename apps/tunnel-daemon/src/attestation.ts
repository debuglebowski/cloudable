// Adapted from `apps/agent/src/attestation.ts` — identical cached-bearer-session
// pattern, calling the same `POST /api/v1/agent/attest`. Not a shared import:
// this daemon and the control agent are deliberately independent processes,
// so ~80 lines duplicated here is cheaper than a cross-app
// dependency that couples their release cadence.
import { acquireManagedIdentityCredential } from "./attestation/managed-identity";
import { config } from "./config";
import { ApiError, apiRequest } from "./http-client";
import type { AttestRequest, AttestResponse } from "./wire-types";

async function acquireCredential(): Promise<string> {
  if (config.attestationMethod === "managed_identity") {
    return acquireManagedIdentityCredential();
  }
  return config.deviceToken;
}

/**
 * A specific, typed failure for a credential the control plane rejected —
 * not a generic thrown error. Distinct from a transient network/HTTP
 * failure: retrying with the *same* `MACHINE_TOKEN` will not succeed, so
 * the connection loop logs this loudly instead of treating it like an
 * ordinary failure to back off and silently retry.
 */
export class AttestationRejectedError extends Error {
  constructor(public readonly reason: string) {
    super(`attestation rejected: ${reason}`);
    this.name = "AttestationRejectedError";
  }
}

export interface CachedSession {
  readonly bearerToken: string;
  readonly expiresAt: Date;
  readonly orgId: string;
  readonly deviceId: string;
}

let cached: CachedSession | undefined;

/** Refresh a little before the deadline, not exactly at it — avoids a request racing expiry. */
const EXPIRY_SKEW_MS = 60_000;

const isFresh = (session: CachedSession): boolean =>
  session.expiresAt.getTime() - Date.now() > EXPIRY_SKEW_MS;

/** Drops the cached session, forcing the next `attest()` call to re-attest against the control plane. */
export function clearCachedSession(): void {
  cached = undefined;
}

// There is deliberately no `currentBearerToken()` accessor here any more. It returned the
// cached token without awaiting a round trip, which on any tunnel connection older than the
// 15-minute session TTL meant an expired one — the cache is only refilled by `attest()`, and
// the daemon only called that on reconnect. Its one caller (`daemon-main.ts`, for the
// session-token-key fetch) therefore 401'd on every attach after a long-lived connection,
// and that rejection killed the daemon. `attest()` is cheap on a cache hit and correct on a
// miss; nothing needs the other thing.

/**
 * Exchanges `MACHINE_TOKEN` for a short-lived bearer token, caching it
 * in-process and reusing it until it's close to expiry. Callers just call
 * `attest()` whenever they need a fresh session (before opening the
 * outbound tunnel connection, and again on reconnect) — whether that's a
 * cache hit or a real round trip is this module's concern.
 */
export async function attest(): Promise<CachedSession> {
  if (cached && isFresh(cached)) return cached;

  const request: AttestRequest = {
    method: config.attestationMethod,
    credential: await acquireCredential(),
  };
  let response: AttestResponse;
  try {
    response = await apiRequest<AttestResponse>("/api/v1/agent/attest", {
      method: "POST",
      body: JSON.stringify(request),
    });
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      const body = error.body as { reason?: string } | undefined;
      throw new AttestationRejectedError(body?.reason ?? "rejected");
    }
    throw error;
  }

  cached = {
    bearerToken: response.bearerToken,
    expiresAt: new Date(response.expiresAt),
    orgId: response.orgId,
    // Wire value, kept for deployed agents.
    deviceId: response.machineId,
  };
  return cached;
}
