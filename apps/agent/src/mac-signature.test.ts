import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CommandRunner,
  developerIdRequirementFor,
  developerIdTeamOf,
  prepareMacBuild,
} from "./mac-signature";

/** A fake codesign: `teams` maps a path to the Developer ID team it is signed by. */
function fakeCodesign(teams: Record<string, string | undefined>, adHocFails = false) {
  const calls: string[][] = [];
  const run: CommandRunner = async (argv) => {
    calls.push([...argv]);
    const path = argv[argv.length - 1] ?? "";
    const team = teams[path];
    if (argv[1] === "-dv") {
      if (path.endsWith("missing")) return { code: 1, stdout: "", stderr: "No such file" };
      const shown = team ? `TeamIdentifier=${team}` : "Signature=adhoc\nTeamIdentifier=not set";
      return { code: 0, stdout: "", stderr: `Executable=${path}\n${shown}\n` };
    }
    if (argv[1] === "--verify") {
      const wanted = argv.find((a) => a.startsWith("-R="));
      return { code: team && wanted?.includes(`"${team}"`) ? 0 : 3, stdout: "", stderr: "" };
    }
    if (argv[1] === "--force") return { code: adHocFails ? 1 : 0, stdout: "", stderr: "boom" };
    return { code: 1, stdout: "", stderr: "unexpected" };
  };
  return { calls, run };
}
const adHocSigned = (calls: string[][]) => calls.some((c) => c[1] === "--force");

describe("developerIdRequirementFor", () => {
  test("pins the team and refuses anything that is not a team id", () => {
    expect(developerIdRequirementFor("ABCDE12345")).toContain(
      'certificate leaf[subject.OU] = "ABCDE12345"',
    );
    for (const bad of ['ABCDE1234"', "abcde12345", "ABCDE123456", "", "ABC DE1234"]) {
      expect(() => developerIdRequirementFor(bad)).toThrow();
    }
  });
});

describe("developerIdTeamOf", () => {
  test("trusts the printed team only once the signature verifies for it", async () => {
    expect(await developerIdTeamOf("/a", fakeCodesign({ "/a": "ABCDE12345" }).run)).toBe(
      "ABCDE12345",
    );
    expect(await developerIdTeamOf("/b", fakeCodesign({}).run)).toBeNull();
    expect(await developerIdTeamOf("/missing", fakeCodesign({}).run)).toBeNull();
    // Prints a team, but the signature does not verify as Developer ID (a self-signed cert).
    const run: CommandRunner = async (argv) =>
      argv[1] === "-dv"
        ? { code: 0, stdout: "", stderr: "TeamIdentifier=ABCDE12345\n" }
        : { code: 3, stdout: "", stderr: "" };
    expect(await developerIdTeamOf("/c", run)).toBeNull();
  });
});

describe("prepareMacBuild", () => {
  test("no Developer ID anywhere: signs ad hoc, as before", async () => {
    const { calls, run } = fakeCodesign({});
    expect(await prepareMacBuild("/new", "/old", run)).toEqual({ signature: "ad-hoc" });
    expect(calls).toContainEqual(["/usr/bin/codesign", "--force", "--sign", "-", "/new"]);
  });

  test("a Developer ID signed build keeps its signature", async () => {
    const { calls, run } = fakeCodesign({ "/new": "ABCDE12345" });
    expect(await prepareMacBuild("/new", undefined, run)).toEqual({
      signature: "developer-id",
      teamId: "ABCDE12345",
    });
    expect(adHocSigned(calls)).toBe(false);
  });

  test("a Developer ID agent takes only a build from its own team", async () => {
    const same = fakeCodesign({ "/old": "ABCDE12345", "/new": "ABCDE12345" });
    expect(await prepareMacBuild("/new", "/old", same.run)).toEqual({
      signature: "developer-id",
      teamId: "ABCDE12345",
    });
    const other = fakeCodesign({ "/old": "ABCDE12345", "/new": "ZZZZZ99999" });
    await expect(prepareMacBuild("/new", "/old", other.run)).rejects.toThrow("ZZZZZ99999");
    const unsigned = fakeCodesign({ "/old": "ABCDE12345" });
    await expect(prepareMacBuild("/new", "/old", unsigned.run)).rejects.toThrow("ABCDE12345");
    expect(adHocSigned(other.calls) || adHocSigned(unsigned.calls)).toBe(false);
  });

  test("a failed ad hoc signature throws", async () => {
    await expect(prepareMacBuild("/new", "/old", fakeCodesign({}, true).run)).rejects.toThrow(
      "codesign failed",
    );
  });
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.if(process.platform === "darwin")("on a real Mac", () => {
  test("an Apple platform binary and an ad hoc one are not Developer ID", async () => {
    expect(await developerIdTeamOf("/usr/bin/true")).toBeNull();
    const dir = mkdtempSync(join(tmpdir(), "cloudable-signature-"));
    dirs.push(dir);
    const copy = join(dir, "true");
    writeFileSync(copy, readFileSync("/usr/bin/true"), { mode: 0o755 });
    expect(await prepareMacBuild(copy, "/usr/bin/true")).toEqual({ signature: "ad-hoc" });
    expect(await developerIdTeamOf(copy)).toBeNull();
    expect(Bun.spawnSync(["/usr/bin/codesign", "--verify", copy]).exitCode).toBe(0);
  });
});
