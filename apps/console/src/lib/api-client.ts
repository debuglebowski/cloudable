/** Exported for the few callers that build a URL rather than call through this module:
 * `lib/auth-client.ts` (BetterAuth's own REST surface) and `components/session/transport.ts`
 * (the web terminal's websocket, which swaps the scheme). The CSV exports used to be here
 * too, as `<a download>` hrefs; they are credentialed fetches now — see `apiGetText`. */
export const BASE_URL: string = import.meta.env.VITE_API_URL ?? "http://localhost:4780";

/**
 * Fires on a 401 whose body is the control plane's own `AuthenticationRequired`
 * with `reason: "no_session"` — a session that was valid when `root.tsx`'s
 * guard last checked it (or was never checked yet on this exact call) but has
 * since expired or gone stale server-side. `main.tsx` wires this to clearing
 * the session query, which flips that guard and sends the whole app to
 * `/login`, same as an explicit sign-out.
 *
 * Deliberately narrower than "any 401": the middleware's other reason,
 * `"no_matching_person"`, means the signed-in BetterAuth session is valid but
 * that account has no `people` row — re-checking the session (what clearing
 * it here triggers) always succeeds again, since the session itself never
 * expired, which flips `root.tsx`'s guard straight back to authenticated and
 * the next devices fetch straight back to 401 — a "home ⇄ /login" loop
 * instead of the intended one-time redirect. That case surfaces as this
 * page's own inline error instead, same as any other 401 not covered here.
 */
let onUnauthorized: (() => void) | undefined;

export function setUnauthorizedHandler(handler: () => void): void {
  onUnauthorized = handler;
}

/**
 * Fires on a 401 with `reason: "idp_reauthentication_required"`: roles come from the identity
 * provider and this person's role evidence is older than the recheck interval (at most an hour).
 * The session cookie is still valid, so signing out would only loop through `/login`; `main.tsx`
 * wires this to starting a fresh SSO sign-in that returns to the current page. With an IdP session
 * still open that round trip needs no password or MFA prompt.
 */
let onReauthRequired: (() => void) | undefined;

export function setReauthRequiredHandler(handler: () => void): void {
  onReauthRequired = handler;
}

export function isReauthRequired(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    (body as Record<string, unknown>)._tag === "AuthenticationRequired" &&
    (body as Record<string, unknown>).reason === "idp_reauthentication_required"
  );
}

function notifyUnauthorized(status: number, body: unknown): void {
  if (status !== 401) return;
  if (isExpiredSession(body)) onUnauthorized?.();
  else if (isReauthRequired(body)) onReauthRequired?.();
}

function isExpiredSession(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    (body as Record<string, unknown>)._tag === "AuthenticationRequired" &&
    (body as Record<string, unknown>).reason === "no_session"
  );
}

/**
 * Thrown on any non-2xx response. `body` carries the parsed JSON error body
 * when the response actually returned one (every real control-plane
 * endpoint's `{ error: { code, message, ... } }` shape, or a handler-
 * specific shape like Access's `{ code, message }`) — `undefined` when the
 * response wasn't JSON at all. Callers that need the structured reason (not
 * just a display string) should catch `ApiError` specifically rather than
 * parsing `.message`.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, path: string, method: string, body: unknown) {
    const detail = extractMessage(body);
    super(detail ? `${method} ${path} -> ${status}: ${detail}` : `${method} ${path} -> ${status}`);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

function extractMessage(body: unknown): string | undefined {
  if (body && typeof body === "object") {
    const obj = body as Record<string, unknown>;
    if (typeof obj.message === "string") return obj.message;
    // A role check's refusal (`NotPermittedError`, `AdminRoleRequiredError`) carries a
    // plain-language `reason` written to be shown as is.
    if (
      (obj._tag === "NotPermittedError" || obj._tag === "AdminRoleRequiredError") &&
      typeof obj.reason === "string"
    ) {
      return obj.reason;
    }
    const err = obj.error;
    if (
      err &&
      typeof err === "object" &&
      typeof (err as Record<string, unknown>).message === "string"
    ) {
      return (err as Record<string, unknown>).message as string;
    }
  }
  return undefined;
}

/** The control plane's own words when a role check refused the request, else undefined. */
export function refusalReason(err: unknown): string | undefined {
  if (!(err instanceof ApiError) || err.status !== 403) return undefined;
  return extractMessage(err.body);
}

/**
 * An error in words a person can read. For an API error that is the control plane's own sentence
 * (`error.message`, a refusal's `reason`), without the method, path and status. For example a 422
 * `DeviceKindNotSupportedError` reads "This device is a Mac. Restart works on cloud devices only."
 * rather than "POST /api/v1/devices/… -> 422: …".
 */
export function errorWords(err: unknown, fallback = "Something went wrong."): string {
  if (err instanceof ApiError) return extractMessage(err.body) ?? fallback;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const method = init?.method ?? "GET";
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    // The control plane and console are different origins (see
    // `vite.config.ts`'s pinned dev port and `CONSOLE_ORIGIN` in the
    // control plane's own config) — a BetterAuth session cookie only rides
    // along on a cross-origin request that explicitly asks for it.
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      ...init?.headers,
    },
  });

  if (!res.ok) {
    const body = await res
      .clone()
      .json()
      .catch(() => undefined);
    notifyUnauthorized(res.status, body);
    throw new ApiError(res.status, path, method, body);
  }

  if (res.status === 204) {
    return undefined as T;
  }

  return (await res.json()) as T;
}

/** Feature units' src/api/<domain>.ts files build on top of these. */
export function apiGet<T>(path: string): Promise<T> {
  return request<T>(path, { method: "GET" });
}

/**
 * A GET whose response is `text/csv`, not JSON — the compliance exports
 * (`api/audit.ts`). Shares `request`'s credential handling and `ApiError`
 * body parsing, and differs only in reading the body as text.
 *
 * These used to be plain `<a href download>` links straight at the control
 * plane. That worked on neither count: the endpoints took an `orgId` the
 * links never passed, so both 404'd, and now that they are session-gated a
 * cross-origin anchor is not a credentialed request at all. Production
 * serves console and API from one origin so a link would happen to carry
 * the cookie there; local dev does not, and "works in prod, 401s on your
 * laptop" is a bad way to find that out.
 */
export async function apiGetText(path: string): Promise<string> {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: "GET",
    credentials: "include",
  });
  if (!res.ok) {
    const body = await res
      .clone()
      .json()
      .catch(() => undefined);
    notifyUnauthorized(res.status, body);
    throw new ApiError(res.status, path, "GET", body);
  }
  return res.text();
}

/** Same credentialed shape as `apiGetText`, for an endpoint whose body IS the file —
 * a snapshot download. Kept out of `request<T>` because that parses JSON. */
export async function apiGetBytes(path: string): Promise<Uint8Array> {
  const res = await fetch(`${BASE_URL}${path}`, { method: "GET", credentials: "include" });
  if (!res.ok) {
    const body = await res
      .clone()
      .json()
      .catch(() => undefined);
    notifyUnauthorized(res.status, body);
    throw new ApiError(res.status, path, "GET", body);
  }
  return new Uint8Array(await res.arrayBuffer());
}

export function apiPost<T>(path: string, body?: unknown): Promise<T> {
  return request<T>(path, {
    method: "POST",
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

export function apiPatch<T>(path: string, body?: unknown): Promise<T> {
  return request<T>(path, {
    method: "PATCH",
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

export function apiPut<T>(path: string, body?: unknown): Promise<T> {
  return request<T>(path, {
    method: "PUT",
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}
