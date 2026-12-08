// The Mac install script served at GET /install/mac.sh: the URL goes in safely, the launchd
// plist in it is the agent's canonical one, and it parses as POSIX sh.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { macInstallScriptFor } from "./binaries";

const canonicalPlist = readFileSync(
  path.join(import.meta.dir, "../../../../agent/launchd/com.cloudable.agent.plist"),
  "utf8",
);

describe("macInstallScriptFor", () => {
  test("puts the control plane URL in, without a trailing slash", () => {
    const script = macInstallScriptFor("https://cp.example.com/") ?? "";
    expect(script).toContain("CONTROL_PLANE_URL='https://cp.example.com'\n");
    expect(script).not.toContain("__CLOUDABLE_CONTROL_PLANE_URL__");
  });

  test("refuses a URL that could break out of its quotes", () => {
    for (const url of [
      "https://cp.example.com/'; rm -rf / #",
      "https://cp.example.com/$(id)",
      "https://cp.example.com/`id`",
      "https://cp.example.com/a b",
      'https://cp.example.com/"',
      "https://cp.example.com/\\",
      "file:///etc/passwd",
    ]) {
      expect(macInstallScriptFor(url)).toBeNull();
    }
  });

  test("holds the agent's launchd plist exactly", () => {
    const script = macInstallScriptFor("https://cp.example.com") ?? "";
    expect(script).toContain(`<<'PLIST'\n${canonicalPlist}PLIST\n`);
  });

  test("holds no secret and runs only from main", () => {
    const script = macInstallScriptFor("https://cp.example.com") ?? "";
    expect(script).not.toMatch(/cet_[A-Za-z0-9_-]{20,}/);
    expect(script.trimEnd().endsWith('main "$@"')).toBe(true);
  });

  test("parses as POSIX sh", () => {
    const script = macInstallScriptFor("https://cp.example.com") ?? "";
    const result = Bun.spawnSync(["/bin/sh", "-n"], { stdin: Buffer.from(script) });
    expect(result.exitCode).toBe(0);
  });
});
