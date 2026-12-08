// ---------------------------------------------------------------------------
// `cloudable devices enroll-tokens *` and `cloudable devices credentials *` (decision D8).
//
// An enroll token lets one device prove who it is, once. The device gets its own credential
// in exchange and uses that from then on. The owner or an admin manages both. Every change is
// recorded. The plain token is printed once, by `create`, and never listed.
//
// `cloudable devices add-mac` adds a Mac (a physical device) and its first enroll token.
// ---------------------------------------------------------------------------
import type {
  AddPhysicalDeviceResponse,
  CreateEnrollTokenResponse,
  DeviceCredentialView,
  DeviceEnrollmentResponse,
  EnrollTokenView,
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
  console.log("On the device, as an admin user, run:\n");
  console.log(`  ${created.command}\n`);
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
  console.log("This is the only time the command is shown. On the Mac, in Terminal, run:\n");
  console.log(`  ${added.command}\n`);
  console.log("It asks for the Mac user's password (sudo). The agent then checks in and");
  console.log("reports the Mac's security settings. It changes nothing on the Mac.");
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
