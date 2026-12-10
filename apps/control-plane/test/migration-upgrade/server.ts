import { rmSync } from "node:fs";
import { join } from "node:path";
import { waitFor } from "./http";

export interface RunningServer {
  readonly baseUrl: string;
  readonly logPath: string;
  /** Milliseconds from spawn until the migration finished and boot was done. */
  readonly bootMs: number;
  readonly log: () => Promise<string>;
  readonly stop: () => Promise<void>;
}

export async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port ?? 0;
  probe.stop(true);
  return port;
}

/**
 * Starts a control plane (`src/server.ts` under `controlPlaneDir`) the way a deploy does, and
 * waits until its boot sequence is done: migrations applied (`[migrate] schema up to date`)
 * and the image catalog seeded, which is the last boot step. Throws when the process exits or
 * the budget runs out first.
 */
export async function startServer(opts: {
  readonly controlPlaneDir: string;
  readonly databaseUrl: string;
  readonly logPath: string;
  readonly env?: Record<string, string>;
  readonly bootBudgetMs: number;
}): Promise<RunningServer> {
  rmSync(opts.logPath, { force: true });
  rmSync(`${opts.logPath}.stderr`, { force: true });
  const port = await freePort();
  const baseUrl = `http://localhost:${port}`;
  const started = Date.now();
  const proc = Bun.spawn(["bun", "run", "src/server.ts"], {
    cwd: opts.controlPlaneDir,
    env: {
      ...process.env,
      DATABASE_URL: opts.databaseUrl,
      PORT: String(port),
      DEFAULT_ADMIN_EMAIL: "",
      DEFAULT_ADMIN_PASSWORD: "",
      AGENT_BINARIES_DIR: join(opts.controlPlaneDir, "no-agent-binaries"),
      ...opts.env,
    },
    stdout: Bun.file(opts.logPath),
    stderr: Bun.file(`${opts.logPath}.stderr`),
  });
  let exited: number | null = null;
  void proc.exited.then((code) => {
    exited = code;
  });
  const log = async () => {
    const read = (path: string) =>
      Bun.file(path)
        .text()
        .catch(() => "");
    return `${await read(opts.logPath)}\n--- stderr ---\n${await read(`${opts.logPath}.stderr`)}`;
  };
  try {
    await waitFor("the control plane to finish booting", opts.bootBudgetMs, async () => {
      if (exited !== null) throw new Error(`control plane exited ${exited} during boot`);
      const text = await log();
      if (text.includes("[boot] fatal")) throw new Error("control plane boot was fatal");
      const migrated = text.includes("[migrate] schema up to date");
      const seeded = text.includes("Azure image catalog");
      if (!migrated || !seeded) return undefined;
      const healthy = await fetch(`${baseUrl}/api/v1/health`)
        .then((res) => res.ok)
        .catch(() => false);
      return healthy || undefined;
    });
  } catch (error) {
    proc.kill();
    await proc.exited;
    throw new Error(`${String(error)}\n${(await log()).slice(-6000)}`);
  }
  const bootMs = Date.now() - started;
  return {
    baseUrl,
    logPath: opts.logPath,
    bootMs,
    log,
    stop: async () => {
      proc.kill();
      await proc.exited;
    },
  };
}
