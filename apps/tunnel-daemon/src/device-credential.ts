// ---------------------------------------------------------------------------
// Which secret this daemon attests with (decision D8). Adapted from
// `apps/agent/src/device-credential.ts`, not imported: the two daemons stay independent.
//
// The daemon never enrolls. The control agent does, once, and stores the device credential
// in a root-only file. This daemon reads that same file:
// 1. A stored device credential: method `device_credential`.
// 2. Else, if `MACHINE_TOKEN` is an enroll token, wait for the agent to enroll. Spending the
//    token here would race the agent for a key that works once.
// 3. Else the legacy join token in `MACHINE_TOKEN`: method `join_token`, as before.
// ---------------------------------------------------------------------------
import { readFileSync } from "node:fs";
import { DEVICE_CREDENTIAL_PREFIX, ENROLL_TOKEN_PREFIX } from "@cloudable/contracts";
import type { AttestMethod } from "./wire-types";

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

export type CredentialChoice =
  | { readonly kind: "attest"; readonly method: AttestMethod; readonly credential: string }
  | { readonly kind: "wait_for_enrollment" };

export function chooseCredential(
  machineToken: string,
  stored: string | undefined,
): CredentialChoice {
  if (stored !== undefined) {
    return { kind: "attest", method: "device_credential", credential: stored };
  }
  if (machineToken.startsWith(ENROLL_TOKEN_PREFIX)) return { kind: "wait_for_enrollment" };
  return { kind: "attest", method: "join_token", credential: machineToken };
}
