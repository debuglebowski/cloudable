import { acquireManagedIdentityCredential } from "./attestation/managed-identity";
import { config } from "./config";
import {
  AttestationRejectedError,
  attestWithDeviceSecret,
  isSpentToken,
  readStoredCredential,
  spentTokenPath,
  storeCredential,
  storeSpentToken,
} from "./device-credential";
import { ApiError, apiRequest } from "./http-client";
import type { AttestMethod, AttestRequest, AttestResponse } from "./wire-types";

export { AttestationRejectedError };

/** One `POST /attest`. A 401 becomes `AttestationRejectedError`. */
async function postAttest(method: AttestMethod, credential: string): Promise<AttestResponse> {
  const request: AttestRequest = { method, credential };
  try {
    return await apiRequest<AttestResponse>("/api/v1/agent/attest", {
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
}

/**
 * The credential an enroll gave this process, kept in memory too: if writing the file
 * failed, re-attesting must not present the spent enroll token again.
 */
let issuedThisRun: string | undefined;

/** Enroll tokens spent or refused in this process, kept in memory too in case the file write fails. */
const spentThisRun = new Set<string>();

/** Managed identity as before; otherwise a stored device credential, an enroll token, or the legacy join token (`device-credential.ts`). */
async function attestOnce(): Promise<AttestResponse> {
  if (config.attestationMethod === "managed_identity") {
    return postAttest("managed_identity", await acquireManagedIdentityCredential());
  }
  const { response } = await attestWithDeviceSecret({
    post: postAttest,
    machineToken: config.deviceToken,
    readStored: () => readStoredCredential(config.credentialPath) ?? issuedThisRun,
    store: (credential) => {
      issuedThisRun = credential;
      storeCredential(config.credentialPath, credential);
    },
    isSpent: (token) =>
      spentThisRun.has(token) || isSpentToken(spentTokenPath(config.credentialPath), token),
    markSpent: (token) => {
      spentThisRun.add(token);
      storeSpentToken(spentTokenPath(config.credentialPath), token);
    },
    log: (message) => console.error(`attestation: ${message}`),
  });
  return response;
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

/**
 * Dedups concurrent re-attestation: this process now runs two independent loops
 * (`poll-report-loop.ts`'s ~30s cycle and `tunnel/signal-listener.ts`'s continuous long poll),
 * both calling `attest()` on their own schedule. Without this, both could see the cached
 * session as stale at nearly the same moment and each fire off their own `POST /attest` —
 * harmless (either resulting bearer token is individually valid), but a needless doubled
 * request and event (`agent.attested`) every time it happens. A second caller arriving while
 * one is already in flight awaits that same request instead of starting its own.
 */
let inFlight: Promise<CachedSession> | undefined;

/**
 * Exchanges this device's secret (see `device-credential.ts` and docs/agents.md) for
 * a short-lived bearer token, caching it in-process and reusing it until
 * it's close to expiry. Callers just call `attest()` every cycle; whether
 * that's a cache hit or a real round trip is this module's concern.
 */
export async function attest(): Promise<CachedSession> {
  if (cached && isFresh(cached)) return cached;
  if (inFlight) return inFlight;

  const doAttest = async (): Promise<CachedSession> => {
    const response = await attestOnce();

    cached = {
      bearerToken: response.bearerToken,
      expiresAt: new Date(response.expiresAt),
      orgId: response.orgId,
      // Wire value, kept for deployed agents.
      deviceId: response.machineId,
    };
    return cached;
  };

  inFlight = doAttest().finally(() => {
    inFlight = undefined;
  });
  return inFlight;
}
