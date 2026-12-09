import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AttestDeps,
  AttestationRejectedError,
  attestWithDeviceSecret,
  readStoredCredential,
  storeCredential,
} from "./device-credential";
import type { AttestMethod, AttestResponse } from "./wire-types";

const ENROLL = `cet_${"e".repeat(43)}`;
const CREDENTIAL = `cdc_${"c".repeat(43)}`;
const LEGACY = "jt.payload.signature";

const response = (extra: Partial<AttestResponse> = {}): AttestResponse => ({
  bearerToken: "bearer",
  expiresAt: new Date(Date.now() + 900_000).toISOString(),
  orgId: "org-1",
  machineId: "device-1",
  ...extra,
});

/** Fake control plane: answers per method, records every call, and a fake credential file. */
function harness(options: {
  machineToken: string;
  stored?: string;
  answer: (method: AttestMethod, credential: string) => AttestResponse;
  storeFails?: boolean;
}) {
  const calls: Array<[AttestMethod, string]> = [];
  const logs: string[] = [];
  const spent = new Set<string>();
  let stored = options.stored;
  const deps: AttestDeps = {
    machineToken: options.machineToken,
    post: async (method, credential) => {
      calls.push([method, credential]);
      return options.answer(method, credential);
    },
    readStored: () => stored,
    store: (credential) => {
      if (options.storeFails) throw new Error("read-only file system");
      stored = credential;
    },
    isSpent: (token) => spent.has(token),
    markSpent: (token) => {
      spent.add(token);
    },
    log: (message) => logs.push(message),
  };
  return { deps, calls, logs, stored: () => stored };
}

describe("attestWithDeviceSecret", () => {
  test("legacy join token: unchanged, method join_token, nothing stored", async () => {
    const h = harness({ machineToken: LEGACY, answer: () => response() });
    const result = await attestWithDeviceSecret(h.deps);
    expect(result.method).toBe("join_token");
    expect(h.calls).toEqual([["join_token", LEGACY]]);
    expect(h.stored()).toBeUndefined();
  });

  test("enroll token: enrolls once, stores the credential, then uses only the credential", async () => {
    const h = harness({
      machineToken: ENROLL,
      answer: (method) =>
        method === "enroll_token" ? response({ deviceCredential: CREDENTIAL }) : response(),
    });
    expect((await attestWithDeviceSecret(h.deps)).method).toBe("enroll_token");
    expect(h.stored()).toBe(CREDENTIAL);
    expect((await attestWithDeviceSecret(h.deps)).method).toBe("device_credential");
    expect(h.calls).toEqual([
      ["enroll_token", ENROLL],
      ["device_credential", CREDENTIAL],
    ]);
  });

  test("a revoked credential falls back to a new enroll token in MACHINE_TOKEN", async () => {
    const h = harness({
      machineToken: ENROLL,
      stored: `cdc_${"o".repeat(43)}`,
      answer: (method) => {
        if (method === "device_credential")
          throw new AttestationRejectedError("credential_revoked");
        return response({ deviceCredential: CREDENTIAL });
      },
    });
    expect((await attestWithDeviceSecret(h.deps)).method).toBe("enroll_token");
    expect(h.stored()).toBe(CREDENTIAL);
    expect(h.logs.join("\n")).toContain("credential_revoked");
  });

  test("a revoked credential does not re-send the enroll token it was issued for", async () => {
    let enrolls = 0;
    const h = harness({
      machineToken: ENROLL,
      answer: (method) => {
        if (method === "enroll_token") {
          enrolls += 1;
          if (enrolls > 1) throw new AttestationRejectedError("enroll_token_used");
          return response({ deviceCredential: CREDENTIAL });
        }
        throw new AttestationRejectedError("credential_revoked");
      },
    });
    expect((await attestWithDeviceSecret(h.deps)).method).toBe("enroll_token");
    // Lost: the credential is revoked. Every retry sends the credential only, never the token.
    for (let i = 0; i < 3; i++) {
      await expect(attestWithDeviceSecret(h.deps)).rejects.toBeInstanceOf(AttestationRejectedError);
    }
    expect(h.calls.map(([method]) => method)).toEqual([
      "enroll_token",
      "device_credential",
      "device_credential",
      "device_credential",
    ]);
  });

  test("a refused enroll token is not sent again", async () => {
    const h = harness({
      machineToken: ENROLL,
      answer: () => {
        throw new AttestationRejectedError("enroll_token_revoked");
      },
    });
    await expect(attestWithDeviceSecret(h.deps)).rejects.toBeInstanceOf(AttestationRejectedError);
    await expect(attestWithDeviceSecret(h.deps)).rejects.toThrow("enroll_token_spent");
    expect(h.calls).toEqual([["enroll_token", ENROLL]]);
  });

  test("a network failure during enroll does not mark the token spent", async () => {
    let attempts = 0;
    const h = harness({
      machineToken: ENROLL,
      answer: () => {
        attempts += 1;
        if (attempts === 1) throw new Error("ECONNREFUSED");
        return response({ deviceCredential: CREDENTIAL });
      },
    });
    await expect(attestWithDeviceSecret(h.deps)).rejects.toThrow("ECONNREFUSED");
    expect((await attestWithDeviceSecret(h.deps)).method).toBe("enroll_token");
  });

  test("a revoked credential never falls back to a legacy join token", async () => {
    const h = harness({
      machineToken: LEGACY,
      stored: CREDENTIAL,
      answer: (method) => {
        if (method === "device_credential")
          throw new AttestationRejectedError("credential_revoked");
        return response();
      },
    });
    await expect(attestWithDeviceSecret(h.deps)).rejects.toBeInstanceOf(AttestationRejectedError);
    expect(h.calls.map(([method]) => method)).toEqual(["device_credential"]);
  });

  test("a network failure with a stored credential is not a reason to spend the enroll token", async () => {
    const h = harness({
      machineToken: ENROLL,
      stored: CREDENTIAL,
      answer: () => {
        throw new Error("ECONNREFUSED");
      },
    });
    await expect(attestWithDeviceSecret(h.deps)).rejects.toThrow("ECONNREFUSED");
    expect(h.calls.map(([method]) => method)).toEqual(["device_credential"]);
  });

  test("a failed write is logged; the enroll still succeeds", async () => {
    const h = harness({
      machineToken: ENROLL,
      storeFails: true,
      answer: () => response({ deviceCredential: CREDENTIAL }),
    });
    expect((await attestWithDeviceSecret(h.deps)).method).toBe("enroll_token");
    expect(h.logs.join("\n")).toContain("could not store the device credential");
  });
});

describe("credential file", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  test("stored root-only, read back, missing file is undefined", () => {
    dir = mkdtempSync(join(tmpdir(), "cloudable-credential-"));
    const path = join(dir, "etc", "device-credential");
    expect(readStoredCredential(path)).toBeUndefined();

    storeCredential(path, CREDENTIAL);
    expect(readStoredCredential(path)).toBe(CREDENTIAL);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "etc")).mode & 0o777).toBe(0o700);
  });

  test("a file without the credential prefix is ignored", () => {
    dir = mkdtempSync(join(tmpdir(), "cloudable-credential-"));
    const path = join(dir, "device-credential");
    writeFileSync(path, "garbage\n");
    expect(readStoredCredential(path)).toBeUndefined();
  });
});
