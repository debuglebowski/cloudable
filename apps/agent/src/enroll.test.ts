import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  envFileText,
  parseEnrollArgs,
  runEnrollCommand,
  waitForEnrollment,
  writeEnrollment,
} from "./enroll";
import { parseEnvFile } from "./env-file";
import type { CommandRunner } from "./mac-signature";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "cloudable-enroll-"));
  dirs.push(dir);
  return {
    envFile: join(dir, "etc/cloudable/agent.env"),
    credential: join(dir, "etc/cloudable/device-credential"),
    plist: join(dir, "com.cloudable.agent.plist"),
  };
}

describe("parseEnrollArgs", () => {
  test("takes --flag value and --flag=value, and drops a trailing slash", () => {
    expect(parseEnrollArgs(["--url", "https://cp.example.com/", "--token", "cet_abc-_1"])).toEqual({
      url: "https://cp.example.com",
      token: "cet_abc-_1",
    });
    expect(parseEnrollArgs(["--token=cet_x", "--url=http://127.0.0.1:4780"])).toEqual({
      url: "http://127.0.0.1:4780",
      token: "cet_x",
    });
  });

  test("refuses what cannot go into the env file", () => {
    for (const argv of [
      [],
      ["--url", "https://cp.example.com"],
      ["--url", "https://cp.example.com", "--token"],
      ["--url", "https://cp.example.com", "--token", "jt.abc"],
      ["--url", "https://cp.example.com", "--token", "cet_a'b"],
      ["--url", "https://cp.example.com/'; id #", "--token", "cet_a"],
      ["--url", "https://cp.example.com/$(id)", "--token", "cet_a"],
      ["--url", "file:///etc/passwd", "--token", "cet_a"],
      ["--url", "https://cp.example.com", "--token", "cet_a", "--extra"],
    ]) {
      expect("error" in parseEnrollArgs(argv)).toBe(true);
    }
  });
});

describe("writeEnrollment", () => {
  test("writes the same env file as the install script, root-only", () => {
    const paths = scratch();
    writeEnrollment({ url: "https://cp.example.com", token: "cet_one" }, paths);
    const text = readFileSync(paths.envFile, "utf8");
    expect(text).toBe("CONTROL_PLANE_URL='https://cp.example.com'\nMACHINE_TOKEN='cet_one'\n");
    expect(parseEnvFile(text)).toEqual({
      CONTROL_PLANE_URL: "https://cp.example.com",
      MACHINE_TOKEN: "cet_one",
    });
    expect(statSync(paths.envFile).mode & 0o777).toBe(0o600);
    expect(statSync(join(paths.envFile, "..")).mode & 0o777).toBe(0o700);
  });

  test("a new token removes the credential, the same token keeps it", () => {
    const paths = scratch();
    writeEnrollment({ url: "https://cp.example.com", token: "cet_one" }, paths);
    writeFileSync(paths.credential, "credential");
    expect(writeEnrollment({ url: "https://cp.example.com", token: "cet_one" }, paths)).toEqual({
      credentialRemoved: false,
    });
    expect(existsSync(paths.credential)).toBe(true);
    expect(writeEnrollment({ url: "https://cp.example.com", token: "cet_two" }, paths)).toEqual({
      credentialRemoved: true,
    });
    expect(existsSync(paths.credential)).toBe(false);
    expect(readFileSync(paths.envFile, "utf8")).toBe(
      envFileText({ url: "https://cp.example.com", token: "cet_two" }),
    );
  });
});

describe("waitForEnrollment", () => {
  test("returns at once without an env file variable (systemd) or with the file there", async () => {
    let slept = 0;
    const sleep = async () => {
      slept++;
    };
    await waitForEnrollment({}, { exists: () => false, sleep });
    await waitForEnrollment({ CLOUDABLE_AGENT_ENV_FILE: "/x" }, { exists: () => true, sleep });
    expect(slept).toBe(0);
  });

  test("waits, idle, until the env file appears, and says how to enroll once", async () => {
    let checks = 0;
    const lines: string[] = [];
    await waitForEnrollment(
      { CLOUDABLE_AGENT_ENV_FILE: "/etc/cloudable/agent.env" },
      { exists: () => ++checks > 3, sleep: async () => {}, log: (line) => lines.push(line) },
    );
    expect(checks).toBe(4);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("enroll --url");
  });
});

describe("runEnrollCommand", () => {
  const argv = ["--url", "https://cp.example.com", "--token", "cet_abc"];
  function recorder(loaded: boolean) {
    const calls: string[][] = [];
    const run: CommandRunner = async (command) => {
      calls.push([...command]);
      const code = command[1] === "print" && !loaded ? 113 : 0;
      return { code, stdout: "", stderr: "" };
    };
    return { calls, run };
  }
  const quiet = { out: () => {}, err: () => {} };

  test("restarts a loaded agent so it enrolls now", async () => {
    const paths = scratch();
    const { calls, run } = recorder(true);
    expect(await runEnrollCommand(argv, { platform: "darwin", uid: 0, run, paths, ...quiet })).toBe(
      0,
    );
    expect(calls).toContainEqual([
      "/bin/launchctl",
      "kickstart",
      "-k",
      "system/com.cloudable.agent",
    ]);
    expect(existsSync(paths.envFile)).toBe(true);
  });

  test("starts the LaunchDaemon when launchd does not have it", async () => {
    const paths = scratch();
    writeFileSync(paths.plist, "plist");
    const { calls, run } = recorder(false);
    expect(await runEnrollCommand(argv, { platform: "darwin", uid: 0, run, paths, ...quiet })).toBe(
      0,
    );
    expect(calls).toContainEqual(["/bin/launchctl", "bootstrap", "system", paths.plist]);
  });

  test("needs a Mac, root, and good arguments, and writes nothing otherwise", async () => {
    const paths = scratch();
    const { calls, run } = recorder(true);
    expect(await runEnrollCommand(argv, { platform: "linux", uid: 0, run, paths, ...quiet })).toBe(
      1,
    );
    expect(
      await runEnrollCommand(argv, { platform: "darwin", uid: 501, run, paths, ...quiet }),
    ).toBe(1);
    expect(
      await runEnrollCommand(["--url", "https://cp.example.com"], {
        platform: "darwin",
        uid: 0,
        run,
        paths,
        ...quiet,
      }),
    ).toBe(2);
    expect(calls).toHaveLength(0);
    expect(existsSync(paths.envFile)).toBe(false);
  });
});
