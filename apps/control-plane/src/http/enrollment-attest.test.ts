// ---------------------------------------------------------------------------
// Enrollment through the real entry points (decision D8): a person creates an enroll token
// over the devices API, a device spends it on `POST /api/v1/agent/attest`, then attests with
// the credential it got back. Revoking the credential over the API makes the next attest a
// 401 with `agent.attestation_failed`. A legacy `jt.` join token works until the device is
// issued its first device credential, and is refused from then on (`join_token_superseded`).
//
// The same handlers the server runs (`api-live.ts` over `buildAppLive`), called as
// `Request -> Response`, against the Postgres at DATABASE_URL.
// ---------------------------------------------------------------------------
import { afterAll, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as schema from "@cloudable/schema";
import { events, deviceCredentials, enrollTokens, orgs, people } from "@cloudable/schema";
import { HttpApiBuilder, HttpServer } from "@effect/platform";
import { and, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Effect, Layer } from "effect";
import postgres from "postgres";
import { buildAppLive } from "../layers";
import { issueCliToken } from "../services/CliToken";
import { FakeProvisioningServiceLive } from "../services/ProvisioningService.fake";
import { FakeSecretsProviderLive } from "../services/SecretsProvider.fake";
import { LocalSignerLive } from "../services/Signer.local";
import { joinTokenAttestation } from "../services/attestation/JoinTokenAttestation";
import { insertCloudDevices } from "../test-support/cloud-device";
import { isDbReachable } from "../testing/db-reachable";
import { ApiLive } from "./api-live";

const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://cloudable:cloudable@localhost:5442/cloudable";
const reachable = await isDbReachable(DATABASE_URL);

describe.skipIf(!reachable)("enrollment through POST /attest (requires Postgres)", () => {
  const sql = postgres(DATABASE_URL, { max: 4 });
  const db = drizzle(sql, { schema });
  const orgIds: string[] = [];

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
    if (orgIds.length > 0) {
      await db.delete(deviceCredentials).where(inArray(deviceCredentials.orgId, orgIds));
      await db.delete(enrollTokens).where(inArray(enrollTokens.orgId, orgIds));
      await db.delete(events).where(inArray(events.orgId, orgIds));
    }
    await sql.end();
  });

  const call = async (
    method: string,
    path: string,
    options: { bearer?: string; body?: unknown } = {},
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const response = await handler(
      new Request(`http://test${path}`, {
        method,
        headers: {
          ...(options.bearer ? { authorization: `Bearer ${options.bearer}` } : {}),
          ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      }),
    );
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : {} };
  };

  const attest = (method: string, credential: string) =>
    call("POST", "/api/v1/agent/attest", { body: { method, credential } });

  async function seed() {
    const [org] = await db
      .insert(orgs)
      .values({ name: `enroll-http-${crypto.randomUUID()}` })
      .returning();
    if (!org) throw new Error("org");
    orgIds.push(org.id);
    const person = async (role: string) => {
      const [row] = await db
        .insert(people)
        .values({ orgId: org.id, email: `${crypto.randomUUID()}@example.com`, role })
        .returning();
      if (!row) throw new Error("person");
      return row.id;
    };
    const ownerId = await person("member");
    const adminId = await person("owner");
    const otherId = await person("member");
    const [device] = await insertCloudDevices(db, {
      orgId: org.id,
      ownerPersonId: ownerId,
      name: `d-${crypto.randomUUID()}`,
      provider: "fake",
      sizeSku: "dev",
      image: "ubuntu-24.04",
      state: "running",
    });
    if (!device) throw new Error("device");
    return {
      orgId: org.id,
      deviceId: device.id,
      owner: issueCliToken({ personId: ownerId }),
      admin: issueCliToken({ personId: adminId }),
      other: issueCliToken({ personId: otherId }),
    };
  }

  const failures = async (deviceId: string) =>
    (
      await db
        .select()
        .from(events)
        .where(and(eq(events.deviceId, deviceId), eq(events.type, "agent.attestation_failed")))
    ).map((e) => e.payload);

  test("token once, then credential; revoke ends it; legacy join token stops at enrollment", async () => {
    const f = await seed();

    // Before enrollment, a legacy stateless join token attests, as before.
    const legacy = await Effect.runPromise(
      joinTokenAttestation.issueCredential({ orgId: f.orgId, deviceId: f.deviceId }),
    );
    const beforeEnroll = await attest("join_token", legacy);
    expect(beforeEnroll.status).toBe(200);
    expect(beforeEnroll.body.machineId).toBe(f.deviceId);
    expect(beforeEnroll.body.deviceCredential).toBeUndefined();

    // The owner creates a token. The plain token comes back once, with a command.
    const created = await call("POST", `/api/v1/devices/${f.deviceId}/enroll-tokens`, {
      bearer: f.owner,
    });
    expect(created.status).toBe(201);
    const token = created.body.token as string;
    expect(token.startsWith("cet_")).toBe(true);
    expect(created.body.command as string).toContain(token);

    // First attest with it: a session plus the device credential, and the old wire keys.
    const first = await attest("enroll_token", token);
    expect(first.status).toBe(200);
    expect(first.body.machineId).toBe(f.deviceId);
    expect(first.body.orgId).toBe(f.orgId);
    expect(typeof first.body.bearerToken).toBe("string");
    const credential = first.body.deviceCredential as string;
    expect(credential.startsWith("cdc_")).toBe(true);

    // The session works on /poll.
    const poll = await call("GET", "/api/v1/agent/poll", {
      bearer: first.body.bearerToken as string,
    });
    expect(poll.status).toBe(200);

    // Second attest with the same token: refused and recorded against the device.
    const second = await attest("enroll_token", token);
    expect(second.status).toBe(401);
    expect(second.body.reason).toBe("token_used");
    expect(await failures(f.deviceId)).toContainEqual({
      method: "enroll_token",
      reason: "token_used",
    });

    // The credential attests, and never gets a new credential back.
    const viaCredential = await attest("device_credential", credential);
    expect(viaCredential.status).toBe(200);
    expect(viaCredential.body.machineId).toBe(f.deviceId);
    expect(viaCredential.body.deviceCredential).toBeUndefined();

    // Listing shows no secret.
    const listed = await call("GET", `/api/v1/devices/${f.deviceId}/enrollment`, {
      bearer: f.admin,
    });
    expect(listed.status).toBe(200);
    expect(JSON.stringify(listed.body)).not.toContain(token);
    expect(JSON.stringify(listed.body)).not.toContain(credential);
    const credentialId = (listed.body.credentials as Array<{ id: string }>)[0]?.id;

    // The admin revokes the credential. The next attest with it is a 401, recorded.
    const revoked = await call(
      "POST",
      `/api/v1/devices/${f.deviceId}/credentials/${credentialId}/revoke`,
      { bearer: f.admin },
    );
    expect(revoked.status).toBe(200);
    expect(revoked.body.status).toBe("revoked");
    const afterRevoke = await attest("device_credential", credential);
    expect(afterRevoke.status).toBe(401);
    expect(afterRevoke.body.reason).toBe("credential_revoked");
    expect(await failures(f.deviceId)).toContainEqual({
      method: "device_credential",
      reason: "credential_revoked",
    });

    // The device was issued a credential, so its legacy join token no longer works, even with
    // that credential revoked: the way back in is a new enroll token. Refused and recorded.
    const viaLegacy = await attest("join_token", legacy);
    expect(viaLegacy.status).toBe(401);
    expect(viaLegacy.body.reason).toBe("join_token_superseded");
    expect(await failures(f.deviceId)).toContainEqual({
      method: "join_token",
      reason: "join_token_superseded",
    });

    const attested = (
      await db
        .select()
        .from(events)
        .where(and(eq(events.deviceId, f.deviceId), eq(events.type, "agent.attested")))
    ).map((e) => (e.payload as { method: string }).method);
    expect(attested.sort()).toEqual(["device_credential", "enroll_token", "join_token"]);
  });

  test("a revoked token cannot enroll; another member cannot touch the device", async () => {
    const f = await seed();
    const created = await call("POST", `/api/v1/devices/${f.deviceId}/enroll-tokens`, {
      bearer: f.admin,
    });
    expect(created.status).toBe(201);
    const tokenId = (created.body.enrollToken as { id: string }).id;

    const byOther = await call("POST", `/api/v1/devices/${f.deviceId}/enroll-tokens`, {
      bearer: f.other,
    });
    expect(byOther.status).toBe(404);

    const revoked = await call(
      "POST",
      `/api/v1/devices/${f.deviceId}/enroll-tokens/${tokenId}/revoke`,
      { bearer: f.owner },
    );
    expect(revoked.status).toBe(200);
    expect(revoked.body.status).toBe("revoked");

    const refused = await attest("enroll_token", created.body.token as string);
    expect(refused.status).toBe(401);
    expect(refused.body.reason).toBe("token_revoked");

    const again = await call(
      "POST",
      `/api/v1/devices/${f.deviceId}/enroll-tokens/${tokenId}/revoke`,
      { bearer: f.owner },
    );
    expect(again.status).toBe(409);
  });

  test("a join token keeps working for a device that never enrolled", async () => {
    const f = await seed();
    const legacy = await Effect.runPromise(
      joinTokenAttestation.issueCredential({ orgId: f.orgId, deviceId: f.deviceId }),
    );
    // An unused enroll token alone changes nothing: no credential was issued yet.
    const created = await call("POST", `/api/v1/devices/${f.deviceId}/enroll-tokens`, {
      bearer: f.owner,
    });
    expect(created.status).toBe(201);
    for (let i = 0; i < 2; i++) {
      const viaLegacy = await attest("join_token", legacy);
      expect(viaLegacy.status).toBe(200);
    }
  });

  test("garbage on the new methods is a 401 with an unattributed failure, not a crash", async () => {
    const enrollGarbage = await attest("enroll_token", "nonsense");
    expect(enrollGarbage.status).toBe(401);
    expect(enrollGarbage.body.reason).toBe("malformed_credential");
    const credentialGarbage = await attest("device_credential", `cdc_${"x".repeat(43)}`);
    expect(credentialGarbage.status).toBe(401);
    expect(credentialGarbage.body.reason).toBe("unknown_credential");
  });
});
