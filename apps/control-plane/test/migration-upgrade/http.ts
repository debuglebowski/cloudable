/**
 * Small HTTP helpers for the migration upgrade check. They speak to a control plane over its
 * real API, old or new, with a CLI bearer token or as an agent.
 */

export interface ApiResult {
  readonly status: number;
  readonly body: unknown;
  readonly text: string;
}

export class ApiClient {
  constructor(
    readonly baseUrl: string,
    readonly token: string,
  ) {}

  async call(method: string, path: string, body?: unknown): Promise<ApiResult> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      // Not JSON: a CSV export, say. Kept as text.
    }
    return { status: res.status, body: parsed, text };
  }

  /** Like `call`, but throws unless the status is 2xx. */
  // biome-ignore lint/suspicious/noExplicitAny: test data is read loosely on purpose.
  async ok(method: string, path: string, body?: unknown): Promise<any> {
    const result = await this.call(method, path, body);
    if (result.status < 200 || result.status >= 300) {
      throw new Error(`${method} ${path} -> ${result.status}: ${result.text.slice(0, 2000)}`);
    }
    return result.body;
  }
}

/** An agent on a device, speaking the wire protocol the old agent speaks. */
export class AgentClient {
  bearer = "";
  constructor(
    readonly baseUrl: string,
    readonly credential: string,
  ) {}

  async attest(): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(`${this.baseUrl}/api/v1/agent/attest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "join_token", credential: this.credential }),
    });
    const text = await res.text();
    const body = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
    if (res.ok) this.bearer = String(body.bearerToken);
    return { status: res.status, body };
  }

  // biome-ignore lint/suspicious/noExplicitAny: wire data is read loosely on purpose.
  async poll(): Promise<any> {
    const res = await fetch(`${this.baseUrl}/api/v1/agent/poll`, {
      headers: { authorization: `Bearer ${this.bearer}` },
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`poll -> ${res.status}: ${text}`);
    return JSON.parse(text);
  }

  async report(body: Record<string, unknown>): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/v1/agent/report`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.bearer}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`report -> ${res.status}: ${await res.text()}`);
  }
}

export async function waitFor<T>(
  what: string,
  timeoutMs: number,
  check: () => Promise<T | undefined>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(250);
  }
}
