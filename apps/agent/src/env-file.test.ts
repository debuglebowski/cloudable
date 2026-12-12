import { expect, test } from "bun:test";
import { ENV_FILE_VARIABLE, loadEnvFile, parseEnvFile } from "./env-file";
import { agentPlatformFor, agentTargetFor } from "./platform";

test("parses the file the Mac install script writes, and systemd's simple format", () => {
  expect(
    parseEnvFile(
      [
        "# written by install/mac.sh",
        "CONTROL_PLANE_URL='https://cp.example.test'",
        'MACHINE_TOKEN="cet_abc"',
        "export EXTRA=plain value",
        "not a line",
        "",
      ].join("\n"),
    ),
  ).toEqual({
    CONTROL_PLANE_URL: "https://cp.example.test",
    MACHINE_TOKEN: "cet_abc",
    EXTRA: "plain value",
  });
});

test("fills only what the environment lacks, and only when a file is named", () => {
  const env: Record<string, string | undefined> = {
    [ENV_FILE_VARIABLE]: "/etc/cloudable/agent.env",
    CONTROL_PLANE_URL: "https://from-env.example.test",
    MACHINE_TOKEN: "",
  };
  loadEnvFile(env, (path) => {
    expect(path).toBe("/etc/cloudable/agent.env");
    return "CONTROL_PLANE_URL=https://from-file.example.test\nMACHINE_TOKEN=cet_x\n";
  });
  expect(env.CONTROL_PLANE_URL).toBe("https://from-env.example.test");
  expect(env.MACHINE_TOKEN).toBe("cet_x");

  const untouched: Record<string, string | undefined> = {};
  loadEnvFile(untouched, () => {
    throw new Error("must not read");
  });
  expect(untouched).toEqual({});
});

test("a named file that cannot be read says so", () => {
  expect(() =>
    loadEnvFile({ [ENV_FILE_VARIABLE]: "/nope" }, () => {
      throw new Error("ENOENT");
    }),
  ).toThrow("cannot read the agent env file /nope");
});

test("a Mac runs Homebrew actions only; only Apple Silicon has a build", () => {
  expect(agentPlatformFor("darwin")).toEqual({
    packages: false,
    brewPackages: true,
    macInventory: true,
    vulnerabilityScan: "brew-vulns",
    tunnelSignal: false,
    hardeningBaseline: false,
    volumeUsage: false,
    procScans: false,
  });
  expect(agentPlatformFor("linux").packages).toBe(true);
  expect(agentPlatformFor("linux").macInventory).toBe(false);
  expect(agentPlatformFor("linux").brewPackages).toBe(false);
  expect(agentTargetFor("darwin", "arm64")).toBe("darwin-arm64");
  expect(agentTargetFor("darwin", "x64")).toBeUndefined();
  expect(agentTargetFor("linux", "x64")).toBe("linux-x64");
});
