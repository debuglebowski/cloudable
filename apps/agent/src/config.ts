import { DEVICE_CREDENTIAL_PATH } from "@cloudable/contracts";
import { loadEnvFile } from "./env-file";

// Under launchd the agent reads its own env file (`env-file.ts`). Under systemd this does nothing.
loadEnvFile();

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing required env var: ${name}`);
  return v;
}
export const config = {
  controlPlaneUrl: required("CONTROL_PLANE_URL"),
  deviceToken: process.env.MACHINE_TOKEN ?? "",
  /** Where the device credential from enrollment is kept. Overridable for tests only. */
  credentialPath: process.env.CLOUDABLE_DEVICE_CREDENTIAL_PATH ?? DEVICE_CREDENTIAL_PATH,
  /**
   * `managed_identity` on Azure. Anything else means "use this device's own secret": a stored
   * device credential, else the enroll token or legacy join token in `MACHINE_TOKEN`.
   */
  attestationMethod: (process.env.ATTESTATION_METHOD ?? "join_token") as
    | "join_token"
    | "managed_identity",
};
