// ---------------------------------------------------------------------------
// Which secret this agent attests with, and keeping the device credential (decision D8).
//
// In order:
// 1. A device credential stored on disk: method `device_credential`.
// 2. Else, or when the control plane rejects that credential, an enroll token in
//    `MACHINE_TOKEN` (`cet_...`): method `enroll_token`. It works once. The response carries
//    the device's own credential, which is stored for every later attest.
// 3. Else the legacy stateless join token in `MACHINE_TOKEN` (`jt....`): method `join_token`,
//    exactly as before. Only when no credential is stored: a device that enrolled never falls
//    back to a join token, so revoking its credential really stops it.
//
// The credential file is root-only. The tunnel daemon reads the same file.
// ---------------------------------------------------------------------------
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DEVICE_CREDENTIAL_PREFIX, ENROLL_TOKEN_PREFIX } from "@cloudable/contracts";
import type { AttestMethod, AttestResponse } from "./wire-types";

/**
 * A specific, typed failure for a credential the control plane rejected —
 * not a generic thrown error. Distinct from a transient network/HTTP
 * failure: retrying with the *same* `MACHINE_TOKEN` will not succeed, so
 * the poll/report loop logs this loudly instead of treating it like an
 * ordinary failure to back off and silently retry (see `poll-report-loop.ts`).
 */
export class AttestationRejectedError extends Error {
  constructor(public readonly reason: string) {
    super(`attestation rejected: ${reason}`);
    this.name = "AttestationRejectedError";
  }
}

export const isEnrollToken = (value: string): boolean => value.startsWith(ENROLL_TOKEN_PREFIX);

/** The stored credential, or undefined when there is none. Any other read error throws. */
export function readStoredCredential(path: string): string | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const value = raw.trim();
  return value.startsWith(DEVICE_CREDENTIAL_PREFIX) ? value : undefined;
}

/**
 * Writes the credential so it survives a restart and only root can read it: directory 0700,
 * file 0600, written to a temp file and renamed so a crash never leaves half a credential.
 */
export function storeCredential(path: string, credential: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.tmp-${process.pid}`;
  writeFileSync(temp, `${credential}\n`, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, path);
}

export interface AttestDeps {
  /** One `POST /attest`. Throws `AttestationRejectedError` on a 401. */
  readonly post: (method: AttestMethod, credential: string) => Promise<AttestResponse>;
  readonly machineToken: string;
  readonly readStored: () => string | undefined;
  readonly store: (credential: string) => void;
  readonly log: (message: string) => void;
}

/** Attests by the rules at the top of this file. Returns the response and the method used. */
export async function attestWithDeviceSecret(
  deps: AttestDeps,
): Promise<{ response: AttestResponse; method: AttestMethod }> {
  const stored = deps.readStored();
  if (stored !== undefined) {
    try {
      return {
        response: await deps.post("device_credential", stored),
        method: "device_credential",
      };
    } catch (error) {
      if (!(error instanceof AttestationRejectedError) || !isEnrollToken(deps.machineToken)) {
        throw error;
      }
      deps.log(
        `stored device credential rejected (${error.reason}); enrolling with the enroll token in MACHINE_TOKEN`,
      );
    }
  }

  if (isEnrollToken(deps.machineToken)) {
    const response = await deps.post("enroll_token", deps.machineToken);
    if (response.deviceCredential !== undefined) {
      try {
        deps.store(response.deviceCredential);
      } catch (error) {
        // The token is spent. This process keeps the credential in memory, so it keeps
        // working until it restarts. After that the device needs a new enroll token.
        deps.log(
          `could not store the device credential: ${String(error)}. The device needs a new enroll token after a restart.`,
        );
      }
    }
    return { response, method: "enroll_token" };
  }

  return { response: await deps.post("join_token", deps.machineToken), method: "join_token" };
}
