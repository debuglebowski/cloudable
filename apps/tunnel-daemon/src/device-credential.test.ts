import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chooseCredential, readStoredCredential } from "./device-credential";

const ENROLL = `cet_${"e".repeat(43)}`;
const CREDENTIAL = `cdc_${"c".repeat(43)}`;
const LEGACY = "jt.payload.signature";

test("a stored credential wins over anything in MACHINE_TOKEN", () => {
  expect(chooseCredential(ENROLL, CREDENTIAL)).toEqual({
    kind: "attest",
    method: "device_credential",
    credential: CREDENTIAL,
  });
  expect(chooseCredential(LEGACY, CREDENTIAL)).toMatchObject({ method: "device_credential" });
});

test("an enroll token without a stored credential waits for the agent, never spends it", () => {
  expect(chooseCredential(ENROLL, undefined)).toEqual({ kind: "wait_for_enrollment" });
});

test("a legacy join token is used as before", () => {
  expect(chooseCredential(LEGACY, undefined)).toEqual({
    kind: "attest",
    method: "join_token",
    credential: LEGACY,
  });
});

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

test("reads the agent's credential file; missing or garbage is undefined", () => {
  dir = mkdtempSync(join(tmpdir(), "cloudable-tunnel-credential-"));
  const path = join(dir, "device-credential");
  expect(readStoredCredential(path)).toBeUndefined();
  writeFileSync(path, "garbage\n");
  expect(readStoredCredential(path)).toBeUndefined();
  writeFileSync(path, `${CREDENTIAL}\n`);
  expect(readStoredCredential(path)).toBe(CREDENTIAL);
});
