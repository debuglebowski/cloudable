// ---------------------------------------------------------------------------
// Secret stores are refused until secret injection is built. A connect with `kind:
// "secret_store"` answers 409 `secret_stores_not_available`, and nothing is written. A row
// connected before keeps reading fine.
//
// Through the real handlers (`api-live.ts` over `buildAppLive`), against DATABASE_URL.
// ---------------------------------------------------------------------------
import { afterAll, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as schema from "@cloudable/schema";
import { integrations, orgs, people } from "@cloudable/schema";
import { HttpApiBuilder, HttpServer } from "@effect/platform";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Layer } from "effect";
import postgres from "postgres";
import { buildAppLive } from "../layers";
import { issueCliToken } from "../services/CliToken";
import { FakeProvisioningServiceLive } from "../services/ProvisioningService.fake";
import { FakeSecretsProviderLive } from "../services/SecretsProvider.fake";
import { LocalSignerLive } from "../services/Signer.local";
import { isDbReachable } from "../testing/db-reachable";
import { ApiLive } from "./api-live";

const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://cloudable:cloudable@localhost:5442/cloudable";
const reachable = await isDbReachable(DATABASE_URL);

describe.skipIf(!reachable)("secret stores are not available yet (requires Postgres)", () => {
  const sql = postgres(DATABASE_URL, { max: 2 });
  const db = drizzle(sql, { schema });

  const { handler, dispose } = HttpApiBuilder.toWebHandler(
    Layer.mergeAll(ApiLive, HttpServer.layerContext).pipe(
      Layer.provide(
        buildAppLive({
          provisioning: FakeProvisioningServiceLive,
          signer: LocalSignerLive,
          secrets: FakeSecretsProviderLive,
        }),
      ),
    ),
  );

  afterAll(async () => {
    await dispose();
    await sql.end();
  });

  const seed = async () => {
    const [org] = await db
      .insert(orgs)
      .values({ name: `secret-store-${crypto.randomUUID()}` })
      .returning();
    if (!org) throw new Error("org");
    const [admin] = await db
      .insert(people)
      .values({ orgId: org.id, email: `${crypto.randomUUID()}@example.com`, role: "admin" })
      .returning();
    if (!admin) throw new Error("admin");
    return { orgId: org.id, token: issueCliToken({ personId: admin.id }) };
  };

  const call = async (method: string, path: string, token: string, body?: unknown) => {
    const response = await handler(
      new Request(`http://test${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
    const text = await response.text();
    const parsed = (text ? JSON.parse(text) : {}) as {
      code?: string;
      message?: string;
      items?: { kind: string }[];
    };
    return { status: response.status, body: parsed };
  };

  test("connecting a secret store answers 409 and writes nothing", async () => {
    const { orgId, token } = await seed();
    const res = await call("POST", "/api/v1/integrations", token, {
      kind: "secret_store",
      identifier: "vault",
      config: { provider: "azure_key_vault", vaultUrl: "https://example.vault.azure.net" },
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("secret_stores_not_available");
    expect(res.body.message).toBe("Secret stores are not available yet.");
    const rows = await db
      .select()
      .from(integrations)
      .where(and(eq(integrations.orgId, orgId), eq(integrations.kind, "secret_store")));
    expect(rows).toHaveLength(0);
  });

  test("a secret store connected before still lists, and a cloud provider still connects", async () => {
    const { orgId, token } = await seed();
    await db.insert(integrations).values({
      orgId,
      kind: "secret_store",
      identifier: "old-vault",
      config: { provider: "azure_key_vault", vaultUrl: "https://old.vault.azure.net" },
    });
    const listed = await call("GET", "/api/v1/integrations", token);
    expect(listed.status).toBe(200);
    expect(listed.body.items?.map((i) => i.kind)).toContain("secret_store");

    const cloud = await call("POST", "/api/v1/integrations", token, {
      kind: "cloud",
      provider: "fake",
      identifier: "fake",
      config: {},
    });
    expect(cloud.status).toBe(201);
  });
});
