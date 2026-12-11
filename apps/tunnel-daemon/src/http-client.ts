import { config } from "./config";

export class ApiError extends Error {
  constructor(
    public status: number,
    public body: unknown,
  ) {
    super(`API error ${status}`);
  }
}

/**
 * Every network call the daemon makes is bounded. A request with no timeout waits forever on
 * a peer that accepted the connection and never answered, and the daemon then never gets
 * back to its reconnect loop. Long enough for a slow control plane, short enough that the
 * daemon retries well inside a minute.
 */
export const NETWORK_TIMEOUT_MS = 30_000;

/** `fetch` that gives up after `timeoutMs`, reading the body included. */
export function fetchWithTimeout(
  url: string | URL,
  init: RequestInit = {},
  timeoutMs: number = NETWORK_TIMEOUT_MS,
): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

/** Pre-attestation calls only (i.e. `POST /api/v1/agent/attest` itself) — every
 * call made with a real bearer session uses `fetch` directly with that
 * session's token, same convention as `apps/agent`. */
export async function apiRequest<T>(
  path: string,
  init?: RequestInit,
  timeoutMs: number = NETWORK_TIMEOUT_MS,
): Promise<T> {
  const res = await fetchWithTimeout(
    `${config.controlPlaneUrl}${path}`,
    {
      ...init,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.deviceToken}`,
        ...init?.headers,
      },
    },
    timeoutMs,
  );
  if (!res.ok) throw new ApiError(res.status, await res.json().catch(() => undefined));
  return res.json() as Promise<T>;
}
