// ---------------------------------------------------------------------------
// `cloudable devices enroll-tokens *` and `cloudable devices credentials *` (decision D8).
//
// An enroll token lets one device prove who it is, once. The device gets its own credential
// in exchange and uses that from then on. The owner or an admin manages both. Every change is
// recorded. The plain token is printed once, by `create`, and never listed.
//
// `cloudable devices add-mac` adds a Mac (a physical device) and its first enroll token.
// `cloudable devices report-lost` and `mark-found` record a Mac lost or found again.
// ---------------------------------------------------------------------------
import type {
  AddPhysicalDeviceResponse,
  CreateEnrollTokenResponse,
  DeviceCredentialView,
  DeviceEnrollmentResponse,
  EnrollTokenView,
  MarkDeviceFoundResponse,
  ReportDeviceLostResponse,
} from "@cloudable/contracts";
import { parseArgs, readSpec, required } from "./args";
import { authenticatedApiRequest, postJson } from "./http-client";
import { printEmpty, printJson, printTable, shortTime } from "./output";
import { usageFor } from "./program";
import { deviceId, personId } from "./resolve";

const enrollmentOf = (id: string) =>
  authenticatedApiRequest<DeviceEnrollmentResponse>(`/api/v1/devices/${id}/enrollment`);

export async function runEnrollTokensCreateCommand(argv: ReadonlyArray<string>): Promise<void> {
  const args = parseArgs(argv, readSpec());
  const id = await deviceId(
    required(args, 0, "a device", usageFor("devices enroll-tokens create <device>")),
  );
  const created = await authenticatedApiRequest<CreateEnrollTokenResponse>(
    `/api/v1/devices/${id}/enroll-tokens`,
    postJson({}),
  );
  if (args.booleans.has("json")) {
    printJson(created);
    return;
  }
  console.log(`Enroll token ${created.enrollToken.id}`);
  console.log(`Works once, until ${shortTime(created.enrollToken.expiresAt)}.`);
  console.log("This is the only time the token is shown:\n");
  console.log(`  ${created.token}\n`);
  if (created.macPackage !== undefined) {
    printMacOptions(created);
  } else {
    console.log("On the device, as an admin user, run:\n");
    console.log(`  ${created.command}\n`);
  }
  console.log("The agent then gets its own device credential and stops needing the token.");
}

export async function runDevicesAddMacCommand(argv: ReadonlyArray<string>): Promise<void> {
  const args = parseArgs(argv, readSpec({ values: ["owner", "name"] }));
  const owner = args.flags.owner ? await personId(args.flags.owner) : undefined;
  const added = await authenticatedApiRequest<AddPhysicalDeviceResponse>(
    "/api/v1/devices/physical",
    postJson({
      platform: "darwin",
      ...(owner ? { ownerPersonId: owner } : {}),
      ...(args.flags.name ? { name: args.flags.name } : {}),
    }),
  );
  if (args.booleans.has("json")) {
    printJson(added);
    return;
  }
  console.log(`Added Mac ${added.device.name} (${added.device.id}).`);
  console.log(`Its enroll token works once, until ${shortTime(added.enrollToken.expiresAt)}.`);
  console.log("This is the only time the token is shown.\n");
  printMacOptions(added);
  console.log("The agent then checks in and reports the Mac's security settings.");
}

/** The two ways onto a Mac: the install script, or the package and then `agent enroll`. */
export function printMacOptions(
  created: Pick<CreateEnrollTokenResponse, "command" | "macPackage">,
  log: (line: string) => void = console.log,
): void {
  log("Option 1, on the Mac in Terminal (asks for the Mac user's password):\n");
  log(`  ${created.command}\n`);
  const pkg = created.macPackage;
  if (!pkg) {
    log("Option 2, the installer package: this control plane has none. See docs/agents.md,");
    log('"The installer package".\n');
    return;
  }
  log("Option 2, the installer package, for IT tools (Jamf, Kandji, Intune, ...) or by hand:");
  log(`  ${pkg.url}`);
  log(
    pkg.notarized
      ? "  Signed and notarized: Gatekeeper accepts it."
      : "  Not signed: Gatekeeper blocks it when opened by hand. sudo installer -pkg works.",
  );
  log("Install it, then enroll the Mac with:\n");
  log(`  ${pkg.enrollCommand}\n`);
}

export async function runEnrollTokensListCommand(argv: ReadonlyArray<string>): Promise<void> {
  const args = parseArgs(argv, readSpec());
  const id = await deviceId(
    required(args, 0, "a device", usageFor("devices enroll-tokens list <device>")),
  );
  const { enrollTokens } = await enrollmentOf(id);
  if (args.booleans.has("json")) {
    printJson(enrollTokens);
    return;
  }
  if (enrollTokens.length === 0) {
    printEmpty("enroll tokens");
    return;
  }
  printTable(
    ["id", "status", "created", "expires", "used", "revoked"],
    enrollTokens.map((t: EnrollTokenView) => [
      t.id,
      t.status,
      shortTime(t.createdAt),
      shortTime(t.expiresAt),
      shortTime(t.usedAt),
      shortTime(t.revokedAt),
    ]),
  );
}

export async function runEnrollTokensRevokeCommand(argv: ReadonlyArray<string>): Promise<void> {
  const usage = usageFor("devices enroll-tokens revoke <device> <token-id>");
  const args = parseArgs(argv, readSpec());
  const id = await deviceId(required(args, 0, "a device", usage));
  const tokenId = required(args, 1, "an enroll token id", usage);
  const revoked = await authenticatedApiRequest<EnrollTokenView>(
    `/api/v1/devices/${id}/enroll-tokens/${tokenId}/revoke`,
    postJson({}),
  );
  if (args.booleans.has("json")) {
    printJson(revoked);
    return;
  }
  console.log(`Enroll token ${revoked.id} is revoked. It no longer works.`);
}

export async function runCredentialsListCommand(argv: ReadonlyArray<string>): Promise<void> {
  const args = parseArgs(argv, readSpec());
  const id = await deviceId(
    required(args, 0, "a device", usageFor("devices credentials list <device>")),
  );
  const { credentials } = await enrollmentOf(id);
  if (args.booleans.has("json")) {
    printJson(credentials);
    return;
  }
  if (credentials.length === 0) {
    printEmpty("device credentials");
    return;
  }
  printTable(
    ["id", "status", "issued", "last used", "revoked"],
    credentials.map((c: DeviceCredentialView) => [
      c.id,
      c.status,
      shortTime(c.createdAt),
      shortTime(c.lastUsedAt),
      shortTime(c.revokedAt),
    ]),
  );
}

export async function runCredentialsRevokeCommand(argv: ReadonlyArray<string>): Promise<void> {
  const usage = usageFor("devices credentials revoke <device> <credential-id>");
  const args = parseArgs(argv, readSpec());
  const id = await deviceId(required(args, 0, "a device", usage));
  const credentialId = required(args, 1, "a credential id", usage);
  const revoked = await authenticatedApiRequest<DeviceCredentialView>(
    `/api/v1/devices/${id}/credentials/${credentialId}/revoke`,
    postJson({}),
  );
  if (args.booleans.has("json")) {
    printJson(revoked);
    return;
  }
  console.log(`Credential ${revoked.id} is revoked.`);
  console.log("The device's next attest fails. Its current session ends within 15 minutes.");
  console.log("To let it back in, create a new enroll token and run its command on the device.");
}

export async function runDevicesReportLostCommand(argv: ReadonlyArray<string>): Promise<void> {
  const args = parseArgs(argv, readSpec());
  const id = await deviceId(required(args, 0, "a Mac", usageFor("devices report-lost <device>")));
  const reported = await authenticatedApiRequest<ReportDeviceLostResponse>(
    `/api/v1/devices/${id}/report-lost`,
    postJson({}),
  );
  if (args.booleans.has("json")) {
    printJson(reported);
    return;
  }
  const { revoked } = reported;
  console.log(`${reported.device.name} is reported lost. Recorded.`);
  console.log(
    `Revoked: ${revoked.deviceCredentials} device credential(s), ${revoked.enrollTokens}`,
  );
  console.log(`unused enroll token(s), ${revoked.certificates} SSH certificate(s).`);
  console.log(`Ended: ${revoked.sessions} live session(s).`);
  if (revoked.signIn) {
    console.log("The owner is signed out everywhere. If that is you, run `cloudable login` again.");
  }
}

export async function runDevicesMarkFoundCommand(argv: ReadonlyArray<string>): Promise<void> {
  const args = parseArgs(argv, readSpec());
  const id = await deviceId(required(args, 0, "a Mac", usageFor("devices mark-found <device>")));
  const found = await authenticatedApiRequest<MarkDeviceFoundResponse>(
    `/api/v1/devices/${id}/mark-found`,
    postJson({}),
  );
  if (args.booleans.has("json")) {
    printJson(found);
    return;
  }
  console.log(`${found.device.name} is marked found. Recorded.`);
  console.log("Nothing is restored. To let its agent back in, create a new enroll token:");
  console.log(`  cloudable devices enroll-tokens create ${found.device.name}`);
}
