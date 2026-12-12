/**
 * Enrolling a Mac that was installed from the package (docs/agents.md, "The installer package").
 * A package is the same for every Mac, so it carries no enroll token. It installs the agent and
 * its LaunchDaemon, and the agent waits, idle, until it has an env file. Two ways to give it one:
 *
 * - `sudo /opt/cloudable/agent enroll --url <control plane> --token <cet_…>` (this file).
 * - An IT tool writes `/etc/cloudable/agent.env` itself (root, 0600), before or after the
 *   package. Same two lines as below.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { DEVICE_CREDENTIAL_PATH } from "@cloudable/contracts";
import { ENV_FILE_VARIABLE, parseEnvFile } from "./env-file";
import { type CommandRunner, bunCommandRunner } from "./mac-signature";

export const MAC_ENV_FILE = "/etc/cloudable/agent.env";
export const MAC_LAUNCHD_LABEL = "com.cloudable.agent";
export const MAC_LAUNCHD_PLIST = `/Library/LaunchDaemons/${MAC_LAUNCHD_LABEL}.plist`;

const USAGE =
  "usage: sudo /opt/cloudable/agent enroll --url <control plane URL> --token <enroll token>";

export interface EnrollInput {
  readonly url: string;
  readonly token: string;
}

/**
 * `--url <url> --token <token>`, either as `--flag value` or `--flag=value`. The URL and the
 * token are checked the way `/install/mac.sh` checks them: they go into a quoted env file.
 */
export function parseEnrollArgs(argv: readonly string[]): EnrollInput | { error: string } {
  const values: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    const match = /^--(url|token)(?:=(.*))?$/.exec(arg);
    if (!match?.[1]) return { error: `unknown argument: ${arg}\n${USAGE}` };
    const value = match[2] ?? argv[++i];
    if (value === undefined) return { error: `--${match[1]} needs a value\n${USAGE}` };
    values[match[1]] = value;
  }
  const url = (values.url ?? "").replace(/\/+$/, "");
  const token = values.token ?? "";
  if (!url || !token) return { error: USAGE };
  if (!/^https?:\/\/[^\s'"`\\$]+$/.test(url)) {
    return {
      error:
        "that is not a control plane URL. It starts with https:// and has no quotes or spaces.",
    };
  }
  if (!token.startsWith("cet_"))
    return { error: "that is not an enroll token. It starts with cet_." };
  if (!/^cet_[A-Za-z0-9_-]+$/.test(token)) {
    return { error: "the enroll token has a character it cannot have. Copy it again." };
  }
  return { url, token };
}

/** The env file, in the same form `/install/mac.sh` writes. */
export const envFileText = ({ url, token }: EnrollInput): string =>
  `CONTROL_PLANE_URL='${url}'\nMACHINE_TOKEN='${token}'\n`;

/**
 * Writes the env file (directory 0700, file 0600, replaced in one rename). A token that differs
 * from the one there removes the device credential, so the agent enrolls with the new token,
 * as `/install/mac.sh` does. Returns whether a credential was removed.
 */
export function writeEnrollment(
  input: EnrollInput,
  paths: { envFile: string; credential: string } = {
    envFile: MAC_ENV_FILE,
    credential: DEVICE_CREDENTIAL_PATH,
  },
): { credentialRemoved: boolean } {
  const dir = dirname(paths.envFile);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  let oldToken: string | undefined;
  if (existsSync(paths.envFile)) {
    oldToken = parseEnvFile(readFileSync(paths.envFile, "utf8")).MACHINE_TOKEN;
  }
  const next = `${paths.envFile}.new`;
  rmSync(next, { force: true });
  writeFileSync(next, envFileText(input), { mode: 0o600 });
  chmodSync(next, 0o600);
  renameSync(next, paths.envFile);
  const credentialRemoved = oldToken !== input.token && existsSync(paths.credential);
  if (oldToken !== input.token) rmSync(paths.credential, { force: true });
  return { credentialRemoved };
}

/**
 * Before the supervisor starts a worker: when the agent is told to read an env file
 * (`CLOUDABLE_AGENT_ENV_FILE`, launchd) and there is none, the Mac is installed but not
 * enrolled. Wait for the file instead of exiting, so launchd does not restart the agent in a
 * loop. Under systemd the variable is unset and this returns at once.
 */
export async function waitForEnrollment(
  env: Record<string, string | undefined> = process.env,
  deps: {
    exists?: (path: string) => boolean;
    sleep?: (ms: number) => Promise<void>;
    log?: (line: string) => void;
    intervalMs?: number;
  } = {},
): Promise<void> {
  const path = env[ENV_FILE_VARIABLE];
  if (!path) return;
  const exists = deps.exists ?? existsSync;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  if (exists(path)) return;
  (deps.log ?? console.log)(
    `cloudable-agent: not enrolled, waiting for ${path}. Enroll with: sudo /opt/cloudable/agent enroll --url <control plane URL> --token <enroll token>`,
  );
  while (!exists(path)) await sleep(deps.intervalMs ?? 5_000);
}

/**
 * `cloudable-agent enroll`. Writes the env file, then starts the agent's LaunchDaemon again so
 * it enrolls now. Returns the exit code.
 */
export async function runEnrollCommand(
  argv: readonly string[],
  deps: {
    platform?: NodeJS.Platform;
    uid?: number;
    run?: CommandRunner;
    paths?: { envFile: string; credential: string; plist: string };
    out?: (line: string) => void;
    err?: (line: string) => void;
  } = {},
): Promise<number> {
  const out = deps.out ?? console.log;
  const err = deps.err ?? console.error;
  if ((deps.platform ?? process.platform) !== "darwin") {
    err("cloudable: enroll is for a Mac. On a cloud device, use the command Cloudable shows.");
    return 1;
  }
  const parsed = parseEnrollArgs(argv);
  if ("error" in parsed) {
    err(`cloudable: ${parsed.error}`);
    return 2;
  }
  if ((deps.uid ?? process.getuid?.() ?? -1) !== 0) {
    err(`cloudable: run it as root.\n${USAGE}`);
    return 1;
  }
  const paths = deps.paths ?? {
    envFile: MAC_ENV_FILE,
    credential: DEVICE_CREDENTIAL_PATH,
    plist: MAC_LAUNCHD_PLIST,
  };
  const { credentialRemoved } = writeEnrollment(parsed, paths);
  out(`cloudable: wrote ${paths.envFile} for ${parsed.url}.`);
  if (credentialRemoved)
    out("cloudable: removed the old device credential. The Mac enrolls again.");

  const run = deps.run ?? bunCommandRunner;
  const service = `system/${MAC_LAUNCHD_LABEL}`;
  if ((await run(["/bin/launchctl", "print", service])).code === 0) {
    const restarted = await run(["/bin/launchctl", "kickstart", "-k", service]);
    if (restarted.code !== 0) {
      err(`cloudable: could not restart the agent: ${restarted.stderr.trim()}`);
      return 1;
    }
  } else if (existsSync(paths.plist)) {
    const started = await run(["/bin/launchctl", "bootstrap", "system", paths.plist]);
    if (started.code !== 0) {
      err(`cloudable: launchd would not start the agent: ${started.stderr.trim()}`);
      return 1;
    }
  } else {
    err(`cloudable: ${paths.plist} is missing. Install the Cloudable package first.`);
    return 1;
  }
  out(
    "cloudable: enrolled. The agent checks in within a minute. Its log is /var/log/cloudable-agent.log.",
  );
  return 0;
}
