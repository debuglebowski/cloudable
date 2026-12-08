/**
 * How posture commands run. Every command is an argv array, never a shell string, and runs
 * in the C locale so its output is in the English the parsers expect. Each one has a time
 * limit: a hung command is killed and reads as "could not read", so it never stalls a report.
 */
import type { CommandRunner } from "../installed-packages";

/** Most posture commands answer in well under a second. */
export const POSTURE_COMMAND_TIMEOUT_MS = 30_000;

/** Runs commands in the C locale, killed after `timeoutMs`. Null when one cannot start or is killed. */
export function cLocaleRunnerWithTimeout(timeoutMs: number): CommandRunner {
  return {
    async run(binary, args) {
      let proc: ReturnType<typeof Bun.spawn>;
      try {
        proc = Bun.spawn([binary, ...args], {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, LC_ALL: "C", LANG: "C" },
        });
      } catch {
        return null;
      }
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        proc.kill("SIGKILL");
      }, timeoutMs);
      try {
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout as ReadableStream).text(),
          new Response(proc.stderr as ReadableStream).text(),
          proc.exited,
        ]);
        return timedOut ? null : { stdout, stderr, exitCode };
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** The default runner for posture commands. */
export const cLocaleRunner: CommandRunner = cLocaleRunnerWithTimeout(POSTURE_COMMAND_TIMEOUT_MS);
