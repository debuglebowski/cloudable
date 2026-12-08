/**
 * The agent's env file, read by the agent itself. For launchd, which has no `EnvironmentFile`
 * like systemd. The LaunchDaemon plist names the file in `CLOUDABLE_AGENT_ENV_FILE` (the path
 * is not secret; the file is root-only, 0600). Under systemd that variable is unset and this
 * does nothing.
 *
 * The format is systemd's simple one: `KEY=value` lines, `#` comments, optional single or double
 * quotes around the value. Nothing is expanded or run. A variable already in the environment
 * wins over the file.
 */
import { readFileSync } from "node:fs";

export const ENV_FILE_VARIABLE = "CLOUDABLE_AGENT_ENV_FILE";

export function parseEnvFile(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!match?.[1]) continue;
    let value = (match[2] ?? "").trim();
    const quote = value[0];
    if (value.length >= 2 && (quote === '"' || quote === "'") && value.endsWith(quote)) {
      value = value.slice(1, -1);
    }
    values[match[1]] = value;
  }
  return values;
}

/**
 * Fills `env` from the file named in `env[CLOUDABLE_AGENT_ENV_FILE]`, if any. Throws when the
 * file is named and cannot be read: an agent without its control plane URL cannot run, and
 * saying why beats a later "missing CONTROL_PLANE_URL".
 */
export function loadEnvFile(
  env: Record<string, string | undefined> = process.env,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
): void {
  const path = env[ENV_FILE_VARIABLE];
  if (!path) return;
  let text: string;
  try {
    text = readFile(path);
  } catch (error) {
    throw new Error(`cannot read the agent env file ${path}: ${String(error)}`);
  }
  for (const [key, value] of Object.entries(parseEnvFile(text))) {
    if (env[key] === undefined || env[key] === "") env[key] = value;
  }
}
