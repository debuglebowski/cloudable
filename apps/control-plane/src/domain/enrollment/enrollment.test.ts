// Enroll token and device credential lifecycle (decision D8), against a real Postgres:
// single use, expiry, revoke, credential revoke, replacement, and that no secret is stored
// or listed. The HTTP path through `/attest` is `http/enrollment-attest.test.ts`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DEVICE_CREDENTIAL_PREFIX, ENROLL_TOKEN_PREFIX } from "@cloudable/contracts";
import * as schema from "@cloudable/schema";
import { events, deviceCredentials, devices, enrollTokens, orgs, people } from "@cloudable/schema";
import { and, eq, inArray } from "drizzle-orm";
import { type PostgresJsDatabase, drizzle } from "drizzle-orm/postgres-js";
import { Effect, Layer } from "effect";
import postgres from "postgres";
import { config } from "../../config";
import { Db } from "../../db/layer";
import type { AttestationError } from "../../services/attestation/AttestationMethod";
import {
  deviceCredentialAttestation,
  enrollTokenAttestation,
} from "../../services/attestation/EnrollTokenAttestation";
import { hashSecret } from "../../services/attestation/enroll-secrets";
import { insertCloudDevices } from "../../test-support/cloud-device";
import { isDbReachable } from "../../testing/db-reachable";
import {
  ENROLL_TOKEN_TTL_MS,
  createEnrollToken,
  enrollCommandFor,
  listEnrollment,
  macPackageEnrollmentFor,
  revokeDeviceCredential,
  revokeEnrollToken,
} from "./enrollment";

const reachable = await isDbReachable(config.databaseUrl);

describe.skipIf(!reachable)("enroll tokens and device credentials (requires Postgres)", () => {
  let sql: ReturnType<typeof postgres>;
  let db: PostgresJsDatabase<typeof schema>;
  const orgIds: string[] = [];

  const run = <A, E>(effect: Effect.Effect<A, E, Db>) =>
    Effect.runPromise(Effect.provide(effect, Layer.succeed(Db, db)));
  const fail = <A, E>(effect: Effect.Effect<A, E, Db>) => run(Effect.flip(effect));

  const enroll = (token: string) =>
    Effect.runPromise(enrollTokenAttestation(db).verifyCredential(token));
  const enrollFails = (token: string): Promise<AttestationError> =>
    Effect.runPromise(Effect.flip(enrollTokenAttestation(db).verifyCredential(token)));
  const attest = (credential: string) =>
    Effect.runPromise(deviceCredentialAttestation(db).verifyCredential(credential));
  const attestFails = (credential: string): Promise<AttestationError> =>
    Effect.runPromise(Effect.flip(deviceCredentialAttestation(db).verifyCredential(credential)));

  beforeAll(() => {
    sql = postgres(config.databaseUrl, { max: 2 });
    db = drizzle(sql, { schema });
  });
  afterAll(async () => {
    if (orgIds.length > 0) {
      await db.delete(deviceCredentials).where(inArray(deviceCredentials.orgId, orgIds));
      await db.delete(enrollTokens).where(inArray(enrollTokens.orgId, orgIds));
      await db.delete(events).where(inArray(events.orgId, orgIds));
    }
    await sql.end();
  });

  async function seed(state: "running" | "archived_restorable" = "running") {
    const [org] = await db
      .insert(orgs)
      .values({ name: `enroll-${crypto.randomUUID()}` })
      .returning();
    if (!org) throw new Error("org");
    orgIds.push(org.id);
    const [person] = await db
      .insert(people)
      .values({ orgId: org.id, email: `p-${crypto.randomUUID()}@example.com` })
      .returning();
    if (!person) throw new Error("person");
    const [device] = await insertCloudDevices(db, {
      orgId: org.id,
      ownerPersonId: person.id,
      name: `d-${crypto.randomUUID()}`,
      provider: "fake",
      sizeSku: "dev",
      image: "ubuntu-24.04",
      state,
    });
    if (!device) throw new Error("device");
    const base = { deviceId: device.id, orgId: org.id, personId: person.id };
    return { org, person, device, base };
  }

  const eventTypes = async (deviceId: string) =>
    (await db.select().from(events).where(eq(events.deviceId, deviceId))).map((e) => e.type);

  test("a token is stored hashed, shown once, and recorded", async () => {
    const { device, base } = await seed();
    const created = await run(createEnrollToken(base));

    expect(created.token.startsWith(ENROLL_TOKEN_PREFIX)).toBe(true);
    expect(created.enrollToken.status).toBe("active");
    expect(created.command).toContain(created.token);
    expect(created.command).toContain("systemctl restart cloudable-agent");

    const [row] = await db.select().from(enrollTokens).where(eq(enrollTokens.deviceId, device.id));
    expect(row?.tokenHash).toBe(hashSecret(created.token));
    expect(row?.tokenHash).not.toContain(created.token);
    const ttl = (row?.expiresAt.getTime() ?? 0) - (row?.createdAt.getTime() ?? 0);
    expect(ttl).toBe(ENROLL_TOKEN_TTL_MS);

    const [event] = await db
      .select()
      .from(events)
      .where(and(eq(events.deviceId, device.id), eq(events.type, "device.enroll_token_created")));
    expect(event?.actorType).toBe("person");
    expect(event?.actorId).toBe(base.personId);
    expect(JSON.stringify(event?.payload)).not.toContain(created.token);
  });

  test("a token works exactly once and issues a working credential", async () => {
    const { org, device, base } = await seed();
    const { token } = await run(createEnrollToken(base));

    const identity = await enroll(token);
    expect(identity.orgId).toBe(org.id);
    expect(identity.deviceId).toBe(device.id);
    const credential = identity.issuedCredential ?? "";
    expect(credential.startsWith(DEVICE_CREDENTIAL_PREFIX)).toBe(true);

    const again = await enrollFails(token);
    expect(again.reason).toBe("token_used");
    expect(again.claimedDeviceId).toBe(device.id);
    expect(again.claimedOrgId).toBe(org.id);

    expect(await attest(credential)).toEqual({ orgId: org.id, deviceId: device.id });
    const [stored] = await db
      .select()
      .from(deviceCredentials)
      .where(eq(deviceCredentials.deviceId, device.id));
    expect(stored?.credentialHash).toBe(hashSecret(credential));
    expect(stored?.lastUsedAt).not.toBeNull();

    const types = await eventTypes(device.id);
    expect(types).toContain("device.enroll_token_used");
    expect(types).toContain("device.credential_issued");
    const payloads = JSON.stringify(
      (await db.select().from(events).where(eq(events.deviceId, device.id))).map((e) => e.payload),
    );
    expect(payloads).not.toContain(credential);
    expect(payloads).not.toContain(token);
  });

  test("two racing enrolls with one token give one credential", async () => {
    const { device, base } = await seed();
    const { token } = await run(createEnrollToken(base));
    const results = await Promise.allSettled([enroll(token), enroll(token)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const issued = await db
      .select()
      .from(deviceCredentials)
      .where(eq(deviceCredentials.deviceId, device.id));
    expect(issued).toHaveLength(1);
  });

  test("an expired token is refused and stays unused", async () => {
    const { device, base } = await seed();
    const longAgo = new Date(Date.now() - ENROLL_TOKEN_TTL_MS - 60_000);
    const { token } = await run(createEnrollToken({ ...base, now: longAgo }));
    expect((await enrollFails(token)).reason).toBe("token_expired");
    const [row] = await db.select().from(enrollTokens).where(eq(enrollTokens.deviceId, device.id));
    expect(row?.usedAt).toBeNull();
    const listed = await run(listEnrollment({ deviceId: device.id }));
    expect(listed.enrollTokens[0]?.status).toBe("expired");
  });

  test("a revoked token is refused, and revoking is recorded and happens once", async () => {
    const { device, base } = await seed();
    const created = await run(createEnrollToken(base));
    const tokenId = created.enrollToken.id;

    const revoked = await run(revokeEnrollToken({ ...base, tokenId }));
    expect(revoked.status).toBe("revoked");
    expect(revoked.revokedByPersonId).toBe(base.personId);
    expect((await enrollFails(created.token)).reason).toBe("token_revoked");

    const second = await fail(revokeEnrollToken({ ...base, tokenId }));
    expect(second._tag).toBe("EnrollmentConflictError");
    expect(await eventTypes(device.id)).toContain("device.enroll_token_revoked");
  });

  test("a used token cannot be revoked; a token of another device is not found", async () => {
    const { base } = await seed();
    const created = await run(createEnrollToken(base));
    await enroll(created.token);
    const used = await fail(revokeEnrollToken({ ...base, tokenId: created.enrollToken.id }));
    expect(used._tag).toBe("EnrollmentConflictError");

    const other = await seed();
    const elsewhere = await fail(
      revokeEnrollToken({ ...other.base, tokenId: created.enrollToken.id }),
    );
    expect(elsewhere._tag).toBe("EnrollmentNotFoundError");
  });

  test("revoking a credential makes the next attest fail", async () => {
    const { device, base } = await seed();
    const { token } = await run(createEnrollToken(base));
    const credential = (await enroll(token)).issuedCredential ?? "";
    const listed = await run(listEnrollment({ deviceId: device.id }));
    const credentialId = listed.credentials[0]?.id ?? "";

    const revoked = await run(revokeDeviceCredential({ ...base, credentialId }));
    expect(revoked.status).toBe("revoked");

    const rejected = await attestFails(credential);
    expect(rejected.reason).toBe("credential_revoked");
    expect(rejected.claimedDeviceId).toBe(device.id);

    const again = await fail(revokeDeviceCredential({ ...base, credentialId }));
    expect(again._tag).toBe("EnrollmentConflictError");

    const [event] = await db
      .select()
      .from(events)
      .where(and(eq(events.deviceId, device.id), eq(events.type, "device.credential_revoked")));
    expect(event?.actorType).toBe("person");
    expect(event?.payload).toEqual({ credentialId, reason: "revoked" });
  });

  test("enrolling again replaces the old credential", async () => {
    const { device, base } = await seed();
    const first = (await enroll((await run(createEnrollToken(base))).token)).issuedCredential ?? "";
    const second =
      (await enroll((await run(createEnrollToken(base))).token)).issuedCredential ?? "";

    expect((await attestFails(first)).reason).toBe("credential_replaced");
    expect((await attest(second)).deviceId).toBe(device.id);

    const listed = await run(listEnrollment({ deviceId: device.id }));
    expect(listed.credentials.map((c) => c.status).sort()).toEqual(["active", "replaced"]);
    const replacedEvents = (await db.select().from(events).where(eq(events.deviceId, device.id)))
      .filter((e) => e.type === "device.credential_revoked")
      .map((e) => ({ actorType: e.actorType, payload: e.payload }));
    expect(replacedEvents).toEqual([
      {
        actorType: "system",
        payload: { credentialId: listed.credentials[1]?.id, reason: "replaced" },
      },
    ]);
  });

  test("an archived device cannot get a token, and its token is not spent", async () => {
    const live = await seed();
    const { token } = await run(createEnrollToken(live.base));
    await db
      .update(devices)
      .set({ state: "archived_restorable" })
      .where(eq(devices.id, live.device.id));
    expect((await enrollFails(token)).reason).toBe("device_archived");
    const [row] = await db
      .select()
      .from(enrollTokens)
      .where(eq(enrollTokens.deviceId, live.device.id));
    expect(row?.usedAt).toBeNull();

    const archived = await seed("archived_restorable");
    const refused = await fail(createEnrollToken(archived.base));
    expect(refused._tag).toBe("EnrollmentConflictError");
  });

  test("garbage and unknown secrets are refused before or at the lookup", async () => {
    expect((await enrollFails("not-a-token")).reason).toBe("malformed_credential");
    expect((await enrollFails(`${ENROLL_TOKEN_PREFIX}short`)).reason).toBe("malformed_credential");
    const unknown = await enrollFails(`${ENROLL_TOKEN_PREFIX}${"A".repeat(43)}`);
    expect(unknown.reason).toBe("unknown_token");
    expect(unknown.claimedDeviceId).toBeUndefined();
    expect((await attestFails("jt.x.y")).reason).toBe("malformed_credential");
    expect((await attestFails(`${DEVICE_CREDENTIAL_PREFIX}${"A".repeat(43)}`)).reason).toBe(
      "unknown_credential",
    );
  });

  test("listing shows no secret material", async () => {
    const { device, base } = await seed();
    const { token } = await run(createEnrollToken(base));
    const credential = (await enroll(token)).issuedCredential ?? "";
    const listed = JSON.stringify(await run(listEnrollment({ deviceId: device.id })));
    expect(listed).not.toContain(token);
    expect(listed).not.toContain(credential);
    expect(listed).not.toContain(hashSecret(token));
    expect(listed).not.toContain(hashSecret(credential));
  });
});

test("the enroll command writes the env file, drops an old credential and restarts the agent", () => {
  const command = enrollCommandFor("https://cp.example.com", "cet_abc");
  expect(command).toContain("MACHINE_TOKEN=%s");
  expect(command).toContain("'cet_abc'");
  expect(command).toContain("'https://cp.example.com'");
  expect(command).toContain("sudo rm -f /etc/cloudable/device-credential");
  expect(command.endsWith("sudo systemctl restart cloudable-agent")).toBe(true);
});

test("a Mac's enroll command runs the install script with the token", () => {
  expect(enrollCommandFor("https://cp.example.com/", "cet_abc", "physical")).toBe(
    "curl -fsSL 'https://cp.example.com/install/mac.sh' | sudo sh -s -- 'cet_abc'",
  );
});

test("a Mac's package option: the package URL and the agent's enroll command, when there is one", () => {
  expect(
    macPackageEnrollmentFor("https://cp.example.com/", "cet_abc", { notarized: true }),
  ).toEqual({
    url: "https://cp.example.com/install/mac.pkg",
    enrollCommand:
      "sudo /opt/cloudable/agent enroll --url 'https://cp.example.com' --token 'cet_abc'",
    notarized: true,
  });
  expect(macPackageEnrollmentFor("https://cp.example.com", "cet_abc", null)).toBeNull();
});
