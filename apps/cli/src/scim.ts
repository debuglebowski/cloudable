// ---------------------------------------------------------------------------
// `cloudable scim token *`: the bearer token Microsoft Entra ID uses to
// provision people into this org over SCIM. Admins only.
//
// The token is printed once, when it is created. Cloudable keeps a hash. It is
// not a cloud credential: it only lets the identity provider say who joined,
// changed or left. See docs/access.md, "SCIM provisioning".
// ---------------------------------------------------------------------------
import type {
  CreateScimTokenResponse,
  ListScimTokensResponse,
  ScimToken,
} from "@cloudable/contracts";
import { parseArgs, readSpec, required } from "./args";
import { authenticatedApiRequest, postJson } from "./http-client";
import { printEmpty, printFields, printJson, printTable, shortTime } from "./output";
import { usageFor } from "./program";

export async function runScimTokenListCommand(argv: ReadonlyArray<string>): Promise<void> {
  const args = parseArgs(argv, readSpec());
  const res = await authenticatedApiRequest<ListScimTokensResponse>("/api/v1/scim/tokens");
  if (args.booleans.has("json")) {
    printJson(res);
    return;
  }
  console.log(`Tenant URL: ${res.endpoint}\n`);
  if (res.items.length === 0) {
    printEmpty("SCIM tokens");
    return;
  }
  printTable(
    ["id", "created", "last used", "revoked"],
    res.items.map((t: ScimToken) => [
      t.id,
      shortTime(t.createdAt),
      shortTime(t.lastUsedAt),
      shortTime(t.revokedAt),
    ]),
  );
}

export async function runScimTokenCreateCommand(argv: ReadonlyArray<string>): Promise<void> {
  const args = parseArgs(argv, readSpec());
  const created = await authenticatedApiRequest<CreateScimTokenResponse>(
    "/api/v1/scim/tokens",
    postJson({}),
  );
  if (args.booleans.has("json")) {
    printJson(created);
    return;
  }
  console.log(`SCIM token ${created.id}`);
  console.log("This is the only time the token is shown:\n");
  console.log(`  ${created.token}\n`);
  console.log("In Entra, on the enterprise app's Provisioning page, paste:");
  console.log(`  Tenant URL:   ${created.endpoint}`);
  console.log("  Secret Token: the token above");
}

export async function runScimTokenRevokeCommand(argv: ReadonlyArray<string>): Promise<void> {
  const args = parseArgs(argv, readSpec());
  const id = required(args, 0, "a token id", usageFor("scim token revoke <token-id>"));
  const revoked = await authenticatedApiRequest<ScimToken>(
    `/api/v1/scim/tokens/${encodeURIComponent(id)}/revoke`,
    postJson({}),
  );
  if (args.booleans.has("json")) {
    printJson(revoked);
    return;
  }
  printFields([
    ["id", revoked.id],
    ["revoked", shortTime(revoked.revokedAt)],
  ]);
  console.log("\nEntra can no longer provision with this token.");
}
