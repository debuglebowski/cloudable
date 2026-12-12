/**
 * Code signatures on the Mac agent (docs/agents.md, "Code signing").
 *
 * Apple Silicon runs only signed code. A control plane whose image was built with Apple
 * credentials serves a Mac build signed with a Developer ID (and the signed `.pkg`). One built
 * without them serves a build the Mac signs ad hoc itself. The rule for a new build, at install
 * and at self-update:
 *
 * - The running agent is signed by a Developer ID team: the new build must be signed by the same
 *   team, or it is not installed. A control plane cannot swap a signed agent for code someone
 *   else built. Going back to unsigned builds needs a reinstall.
 * - The running agent is not (ad hoc, or no agent yet): a new build that is Developer ID signed
 *   keeps its signature. Any other build is signed ad hoc, after its checksum matched.
 */

/** Apple's requirement for a Developer ID signed program, any team. */
export const DEVELOPER_ID_REQUIREMENT =
  "anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists";

/** A team id is ten capitals or digits. Checked before it goes into a requirement. */
const TEAM_ID = /^[A-Z0-9]{10}$/;

export const developerIdRequirementFor = (teamId: string): string => {
  if (!TEAM_ID.test(teamId)) throw new Error(`not a team id: ${teamId}`);
  return `${DEVELOPER_ID_REQUIREMENT} and certificate leaf[subject.OU] = "${teamId}"`;
};

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}
export type CommandRunner = (argv: readonly string[]) => Promise<CommandResult>;

export const bunCommandRunner: CommandRunner = async (argv) => {
  const proc = Bun.spawn([...argv], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout as ReadableStream).text(),
    new Response(proc.stderr as ReadableStream).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
};

const CODESIGN = "/usr/bin/codesign";

/**
 * The Developer ID team that signed this file, or null: ad hoc, unsigned, an Apple platform
 * binary, a certificate Apple did not issue, or no such file. The team id `codesign -dv`
 * prints is only trusted once the signature verifies against Apple's Developer ID requirement
 * for that team.
 */
export async function developerIdTeamOf(
  path: string,
  run: CommandRunner = bunCommandRunner,
): Promise<string | null> {
  const shown = await run([CODESIGN, "-dv", "--verbose=2", path]);
  if (shown.code !== 0) return null;
  const team = /^TeamIdentifier=(.+)$/m.exec(`${shown.stdout}\n${shown.stderr}`)?.[1]?.trim();
  if (!team || !TEAM_ID.test(team)) return null;
  const verified = await run([
    CODESIGN,
    "--verify",
    "--strict",
    `-R=${developerIdRequirementFor(team)}`,
    path,
  ]);
  return verified.code === 0 ? team : null;
}

/**
 * Makes a downloaded Mac build runnable by the rule above. `running` is the agent that runs
 * now, if any. Returns how the new build is signed. Throws when it must not be installed.
 */
export async function prepareMacBuild(
  path: string,
  running: string | undefined,
  run: CommandRunner = bunCommandRunner,
): Promise<{ signature: "developer-id"; teamId: string } | { signature: "ad-hoc" }> {
  const pinned = running ? await developerIdTeamOf(running, run) : null;
  const team = await developerIdTeamOf(path, run);
  if (pinned) {
    if (team !== pinned) {
      throw new Error(
        `the new build is not signed by Developer ID team ${pinned}, as the running agent is${
          team ? ` (it is signed by ${team})` : ""
        }`,
      );
    }
    return { signature: "developer-id", teamId: team };
  }
  if (team) return { signature: "developer-id", teamId: team };
  const signed = await run([CODESIGN, "--force", "--sign", "-", path]);
  if (signed.code !== 0) {
    throw new Error(`codesign failed (${signed.code}): ${signed.stderr.trim().slice(0, 200)}`);
  }
  return { signature: "ad-hoc" };
}
