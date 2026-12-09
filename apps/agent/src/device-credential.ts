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
// An enroll token works once. Once spent (or refused), the agent remembers it, by hash, next to
// the credential file and never presents it again. Without that, a lost Mac that stays online
// would send its old token on every retry and add a second failure event each time.
//
// The credential file is root-only. The tunnel daemon reads the same file.
// ---------------------------------------------------------------------------
import { createHash } from "node:crypto";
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

/** Where the agent keeps the hash of the last enroll token it spent. Beside the credential. */
export const spentTokenPath = (credentialPath: string): string => `${credentialPath}.spent-token`;

/** The hash the spent-token file holds. Never the token itself. */
export const tokenHash = (token: string): string =>
  createHash("sha256").update(token).digest("hex");

/** Whether `token` is the enroll token recorded as spent. A missing or unreadable file means no. */
export function isSpentToken(path: string, token: string): boolean {
  try {
    return readFileSync(path, "utf8").trim() === tokenHash(token);
  } catch {
    return false;
  }
}

/** Records `token` as spent, root-only, the same way as the credential. */
export function storeSpentToken(path: string, token: string): void {
  storeCredential(path, tokenHash(token));
}

export interface AttestDeps {
  /** One `POST /attest`. Throws `AttestationRejectedError` on a 401. */
  readonly post: (method: AttestMethod, credential: string) => Promise<AttestResponse>;
  readonly machineToken: string;
  readonly readStored: () => string | undefined;
  readonly store: (credential: string) => void;
  /** Whether this enroll token was already spent or refused. */
  readonly isSpent: (token: string) => boolean;
  /** Remembers an enroll token as spent or refused. May throw; the caller only logs it. */
  readonly markSpent: (token: string) => void;
  readonly log: (message: string) => void;
}

/** Marks the token spent, logging rather than failing if that cannot be written. */
function markSpentSafely(deps: AttestDeps, token: string): void {
  try {
    deps.markSpent(token);
  } catch (error) {
    deps.log(`could not record the spent enroll token: ${String(error)}`);
  }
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
      if (
        !(error instanceof AttestationRejectedError) ||
        !isEnrollToken(deps.machineToken) ||
        deps.isSpent(deps.machineToken)
      ) {
        throw error;
      }
      deps.log(
        `stored device credential rejected (${error.reason}); enrolling with the enroll token in MACHINE_TOKEN`,
      );
    }
  }

  if (isEnrollToken(deps.machineToken)) {
    if (deps.isSpent(deps.machineToken)) {
      // Spent or refused before. Asking again only adds a failure event on the control plane.
      throw new AttestationRejectedError("enroll_token_spent");
    }
    let response: AttestResponse;
    try {
      response = await deps.post("enroll_token", deps.machineToken);
    } catch (error) {
      if (error instanceof AttestationRejectedError) markSpentSafely(deps, deps.machineToken);
      throw error;
    }
    markSpentSafely(deps, deps.machineToken);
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
