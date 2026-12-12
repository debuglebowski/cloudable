// ---------------------------------------------------------------------------
// SCIM provisioning, end to end, with requests shaped the way Microsoft Entra
// ID sends them: Test connection, create, match by filter, PATCH with "Replace"
// and "False" strings, DELETE, re-create over an existing email. Plus the SCIM
// token API, auth failures, read-only fields for admins, and the offboarding a
// deactivation asks for.
//
// Through the real entry points: `ApiLive` and `ScimRouteLive` over
// `buildAppLive`, against DATABASE_URL.
// ---------------------------------------------------------------------------
import { afterAll, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as schema from "@cloudable/schema";
import {
  events,
  approvals,
  certificates,
  devices,
  orgs,
  people,
  settingValues,
} from "@cloudable/schema";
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
import { insertCloudDevices } from "../test-support/cloud-device";
import { isDbReachable } from "../testing/db-reachable";
import { ApiLive } from "./api-live";
import { ScimRouteLive } from "./routes/scim";

const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://cloudable:cloudable@localhost:5442/cloudable";
const reachable = await isDbReachable(DATABASE_URL);

type Json = Record<string, unknown>;

describe.skipIf(!reachable)("SCIM provisioning from Entra (requires Postgres)", () => {
  const sql = postgres(DATABASE_URL, { max: 2 });
  const db = drizzle(sql, { schema });

  const { handler, dispose } = HttpApiBuilder.toWebHandler(
    Layer.mergeAll(ApiLive, ScimRouteLive, HttpServer.layerContext).pipe(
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

  const send = async (
    method: string,
    path: string,
    bearer: string | undefined,
    body?: unknown,
    contentType = "application/scim+json",
  ) => {
    const response = await handler(
      new Request(`http://test${path}`, {
        method,
        headers: {
          ...(bearer !== undefined ? { authorization: `Bearer ${bearer}` } : {}),
          ...(body !== undefined ? { "content-type": contentType } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
    const text = await response.text();
    return {
      status: response.status,
      contentType: response.headers.get("content-type"),
      location: response.headers.get("location"),
      body: (text ? JSON.parse(text) : {}) as Json,
    };
  };
  const api = (method: string, path: string, bearer: string, body?: unknown) =>
    send(method, path, bearer, body, "application/json");

  const seedOrg = async () => {
    const [org] = await db
      .insert(orgs)
      .values({ name: `scim-${crypto.randomUUID()}` })
      .returning();
    if (!org) throw new Error("org");
    const [admin] = await db
      .insert(people)
      .values({
        orgId: org.id,
        email: `admin-${crypto.randomUUID()}@example.com`,
        role: "admin",
        approver: true,
      })
      .returning();
    if (!admin) throw new Error("admin");
    const adminToken = issueCliToken({ personId: admin.id });
    const created = await api("POST", "/api/v1/scim/tokens", adminToken);
    expect(created.status).toBe(201);
    return {
      orgId: org.id,
      admin,
      adminToken,
      scimToken: created.body.token as string,
      tokenId: created.body.id as string,
    };
  };

  /** A user as Entra's default attribute mappings send it. */
  const entraUser = (upn: string, objectId: string, mail = upn) => ({
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
    externalId: objectId,
    userName: upn,
    active: true,
    displayName: "Ada Lovelace",
    emails: [{ primary: true, type: "work", value: mail }],
    name: { formatted: "Ada Lovelace", familyName: "Lovelace", givenName: "Ada" },
  });

  const patch = (...operations: Json[]) => ({
    schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
    Operations: operations,
  });

  const filterPath = (expression: string) =>
    `/scim/v2/Users?filter=${encodeURIComponent(expression)}`;

  const personEvents = async (orgId: string, personId: string) =>
    (await db.select().from(events).where(eq(events.orgId, orgId))).filter(
      (e) => (e.payload as Json | null)?.personId === personId,
    );

  test("token API: create shows the token once, list shows the endpoint, revoke records it", async () => {
    const f = await seedOrg();
    expect(f.scimToken.startsWith("cst_")).toBe(true);
    const listed = await api("GET", "/api/v1/scim/tokens", f.adminToken);
    expect(listed.status).toBe(200);
    expect(String(listed.body.endpoint).endsWith("/scim/v2")).toBe(true);
    const items = listed.body.items as Json[];
    expect(items).toHaveLength(1);
    expect(items[0]?.token).toBeUndefined();

    // A member may not see or create tokens.
    const [member] = await db
      .insert(people)
      .values({ orgId: f.orgId, email: `m-${crypto.randomUUID()}@example.com` })
      .returning();
    if (!member) throw new Error("member");
    const memberToken = issueCliToken({ personId: member.id });
    expect((await api("GET", "/api/v1/scim/tokens", memberToken)).status).toBe(403);
    expect((await api("POST", "/api/v1/scim/tokens", memberToken)).status).toBe(403);

    const revoked = await api("POST", `/api/v1/scim/tokens/${f.tokenId}/revoke`, f.adminToken);
    expect(revoked.status).toBe(200);
    expect(revoked.body.revokedAt).not.toBeNull();
    const types = (await db.select().from(events).where(eq(events.orgId, f.orgId))).map(
      (e) => e.type,
    );
    expect(types).toContain("org.scim_token_created");
    expect(types).toContain("org.scim_token_revoked");

    // The revoked token no longer works.
    expect((await send("GET", "/scim/v2/Users", f.scimToken)).status).toBe(401);
    expect((await api("POST", "/api/v1/scim/tokens/not-a-uuid/revoke", f.adminToken)).status).toBe(
      404,
    );
  });

  test("auth: no token, a wrong token and another org's token all fail", async () => {
    const f = await seedOrg();
    const other = await seedOrg();
    const missing = await send("GET", "/scim/v2/Users", undefined);
    expect(missing.status).toBe(401);
    expect((missing.body.schemas as string[])[0]).toBe(
      "urn:ietf:params:scim:api:messages:2.0:Error",
    );
    expect((await send("GET", "/scim/v2/Users", "cst_nope")).status).toBe(401);
    expect((await send("GET", "/scim/v2/Users", f.adminToken)).status).toBe(401);

    const upn = `ada-${crypto.randomUUID()}@example.com`;
    const created = await send("POST", "/scim/v2/Users", f.scimToken, entraUser(upn, "oid-1"));
    expect(created.status).toBe(201);
    const id = created.body.id as string;

    // The other org's token sees none of it.
    expect((await send("GET", `/scim/v2/Users/${id}`, other.scimToken)).status).toBe(404);
    const found = await send("GET", filterPath(`userName eq "${upn}"`), other.scimToken);
    expect(found.body.totalResults).toBe(0);
    expect(
      (
        await send(
          "PATCH",
          `/scim/v2/Users/${id}`,
          other.scimToken,
          patch({ op: "Replace", path: "active", value: "False" }),
        )
      ).status,
    ).toBe(404);
    expect((await send("DELETE", `/scim/v2/Users/${id}`, other.scimToken)).status).toBe(404);
    const [row] = await db.select().from(people).where(eq(people.id, id));
    expect(row?.active).toBe(true);
  });

  test("Entra's Test connection and discovery", async () => {
    const f = await seedOrg();
    const probe = await send(
      "GET",
      filterPath(`userName eq "${crypto.randomUUID()}"`),
      f.scimToken,
    );
    expect(probe.status).toBe(200);
    expect(probe.contentType).toContain("application/scim+json");
    expect(probe.body).toEqual({
      schemas: ["urn:ietf:params:scim:api:messages:2.0:ListResponse"],
      totalResults: 0,
      startIndex: 1,
      itemsPerPage: 0,
      Resources: [],
    });
    for (const path of [
      "/scim/v2/ServiceProviderConfig",
      "/scim/v2/Schemas",
      "/scim/v2/ResourceTypes",
    ]) {
      expect((await send("GET", path, f.scimToken)).status).toBe(200);
    }
    const bad = await send("GET", filterPath('displayName co "Ada"'), f.scimToken);
    expect(bad.status).toBe(400);
    expect(bad.body.scimType).toBe("invalidFilter");

    const groups = await send("GET", "/scim/v2/Groups", f.scimToken);
    expect(groups.status).toBe(200);
    expect(groups.body.totalResults).toBe(0);
    expect((await send("POST", "/scim/v2/Groups", f.scimToken, { displayName: "g" })).status).toBe(
      501,
    );
    expect((await send("GET", "/scim/v2/Nope", f.scimToken)).status).toBe(404);
  });

  test("create, match by filter, update email and name, with the identity provider as actor", async () => {
    const f = await seedOrg();
    const upn = `ada-${crypto.randomUUID()}@example.com`;
    const created = await send("POST", "/scim/v2/Users", f.scimToken, entraUser(upn, "oid-ada"));
    expect(created.status).toBe(201);
    expect(created.body.userName).toBe(upn);
    expect(created.body.externalId).toBe("oid-ada");
    expect(created.body.active).toBe(true);
    const id = created.body.id as string;
    expect(created.location).toBe((created.body.meta as Json).location as string);

    const [row] = await db.select().from(people).where(eq(people.id, id));
    expect(row?.source).toBe("scim");
    expect(row?.role).toBe("member");
    expect(row?.displayName).toBe("Ada Lovelace");

    const added = (await personEvents(f.orgId, id)).find((e) => e.type === "person.added");
    expect(added?.actorType).toBe("idp");
    expect(added?.actorId).toBe(`scim:${f.tokenId}`);
    expect((added?.payload as Json).source).toBe("scim");

    // Entra matches with the user name, any case, then reads by id.
    const byName = await send("GET", filterPath(`userName eq "${upn.toUpperCase()}"`), f.scimToken);
    expect(byName.body.totalResults).toBe(1);
    const byExternalId = await send("GET", filterPath('externalId eq "oid-ada"'), f.scimToken);
    expect((byExternalId.body.Resources as Json[])[0]?.id).toBe(id);
    expect((await send("GET", `/scim/v2/Users/${id}`, f.scimToken)).body.id).toBe(id);

    const newMail = `ada.l-${crypto.randomUUID()}@example.com`;
    const changed = await send(
      "PATCH",
      `/scim/v2/Users/${id}`,
      f.scimToken,
      patch(
        { op: "Replace", path: 'emails[type eq "work"].value', value: newMail },
        { op: "Replace", path: "displayName", value: "Ada King" },
        { op: "Replace", path: "name.familyName", value: "King" },
      ),
    );
    expect(changed.status).toBe(200);
    expect((changed.body.emails as Json[])[0]?.value).toBe(newMail);
    // The user name stays what Entra matches by.
    expect(changed.body.userName).toBe(upn);

    const [after] = await db.select().from(people).where(eq(people.id, id));
    expect(after?.email).toBe(newMail);
    expect(after?.credentialsRevokedAt).not.toBeNull();
    const recorded = await personEvents(f.orgId, id);
    const emailChanged = recorded.find((e) => e.type === "person.email_changed");
    expect(emailChanged?.actorType).toBe("idp");
    expect((emailChanged?.payload as Json).current).toBe(newMail);
    expect(recorded.find((e) => e.type === "person.name_changed")?.payload).toEqual({
      personId: id,
      previous: "Ada Lovelace",
      current: "Ada King",
    });

    // Patch without a path, as Entra sometimes sends it.
    const noPath = await send(
      "PATCH",
      `/scim/v2/Users/${id}`,
      f.scimToken,
      patch({ op: "replace", value: { displayName: "Ada", "name.givenName": "Ada" } }),
    );
    expect(noPath.body.displayName).toBe("Ada");

    // Creating the same user again is a uniqueness conflict.
    const again = await send(
      "POST",
      "/scim/v2/Users",
      f.scimToken,
      entraUser(upn, "oid-ada", newMail),
    );
    expect(again.status).toBe(409);
    expect(again.body.scimType).toBe("uniqueness");
  });

  test("synced fields are read-only to admins; role stays theirs", async () => {
    const f = await seedOrg();
    const upn = `bo-${crypto.randomUUID()}@example.com`;
    const id = (await send("POST", "/scim/v2/Users", f.scimToken, entraUser(upn, "oid-bo"))).body
      .id as string;

    const email = await api("PATCH", `/api/v1/people/${id}`, f.adminToken, {
      email: `x-${crypto.randomUUID()}@example.com`,
    });
    expect(email.status).toBe(409);
    expect(email.body.message).toBe("Managed by your identity provider (SCIM)");
    const active = await api("PATCH", `/api/v1/people/${id}/active`, f.adminToken, {
      active: false,
    });
    expect(active.status).toBe(409);
    expect(active.body.message).toBe("Managed by your identity provider (SCIM)");
    const role = await api("PATCH", `/api/v1/people/${id}`, f.adminToken, {
      role: "admin",
      approver: true,
    });
    expect(role.status).toBe(200);
    expect(role.body.role).toBe("admin");
    expect(role.body.displayName).toBe("Ada Lovelace");
    for (const fields of [{ displayName: "Local name" }, { externalId: "local-id" }]) {
      const managed = await api("PATCH", `/api/v1/people/${id}`, f.adminToken, fields);
      expect(managed.status).toBe(409);
      expect(managed.body.message).toBe("Managed by your identity provider (SCIM)");
    }
  });

  test("deactivate signs out and asks for offboarding; an approver's yes carries it out", async () => {
    const f = await seedOrg();
    await db.insert(settingValues).values({
      scopeType: "org",
      scopeId: f.orgId,
      key: "approval_mode:offboarding",
      value: "single",
      source: "org",
    });
    const upn = `cy-${crypto.randomUUID()}@example.com`;
    const id = (await send("POST", "/scim/v2/Users", f.scimToken, entraUser(upn, "oid-cy"))).body
      .id as string;
    const [device] = await insertCloudDevices(db, {
      orgId: f.orgId,
      ownerPersonId: id,
      name: `cy-${crypto.randomUUID()}`,
      provider: "fake",
      sizeSku: "dev",
      image: "ubuntu-24.04",
      state: "running",
    });
    if (!device) throw new Error("device");
    await db.insert(certificates).values({
      orgId: f.orgId,
      personId: id,
      deviceScope: "all",
      fingerprint: `SHA256:${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 3_600_000),
    });

    const disabled = await Promise.all([
      send(
        "PATCH",
        `/scim/v2/Users/${id}`,
        f.scimToken,
        patch({ op: "Replace", path: "active", value: "False" }),
      ),
      send("DELETE", `/scim/v2/Users/${id}`, f.scimToken),
    ]);
    expect(disabled.map(({ status }) => status)).toEqual([200, 204]);
    expect(disabled[0].body.active).toBe(false);

    const [row] = await db.select().from(people).where(eq(people.id, id));
    expect(row?.active).toBe(false);
    expect(row?.credentialsRevokedAt).not.toBeNull();
    const [cert] = await db.select().from(certificates).where(eq(certificates.personId, id));
    expect(cert?.revokedAt).not.toBeNull();
    const deactivations = (await personEvents(f.orgId, id)).filter(
      (e) => e.type === "person.deactivated",
    );
    expect(deactivations).toHaveLength(1);
    expect(deactivations[0]?.actorType).toBe("idp");
    expect(deactivations[0]?.payload).toMatchObject({ source: "scim", certificatesRevoked: 1 });

    // Offboarding was asked for, by the identity provider, and waits for an approver.
    const requests = await db
      .select()
      .from(approvals)
      .where(and(eq(approvals.targetPersonId, id), eq(approvals.actionType, "offboarding")));
    expect(requests).toHaveLength(1);
    const [approval] = requests;
    expect(approval?.status).toBe("pending");
    expect(approval?.requestedByPersonId).toBeNull();
    expect(approval?.payload).toEqual({
      trigger: "scim",
      actorId: `scim:${f.tokenId}`,
      deactivatedAt: row?.deactivatedAt?.toISOString(),
    });
    const requested = (await db.select().from(events).where(eq(events.orgId, f.orgId))).find(
      (e) => e.type === "approval.requested" && (e.payload as Json).actionType === "offboarding",
    );
    expect(requested?.actorType).toBe("idp");
    if (!approval) throw new Error("approval");

    const decided = await api("POST", `/api/v1/approvals/${approval.id}/decide`, f.adminToken, {
      decision: "approved",
    });
    expect(decided.status).toBe(200);
    let offboarded: typeof events.$inferSelect | undefined;
    for (let i = 0; i < 100; i++) {
      [offboarded] = await db
        .select()
        .from(events)
        .where(and(eq(events.deviceId, device.id), eq(events.type, "device.offboarded")));
      if (offboarded) break;
      await Bun.sleep(100);
    }
    expect(offboarded?.actorType).toBe("idp");
    const [archivedDevice] = await db.select().from(devices).where(eq(devices.id, device.id));
    expect(archivedDevice?.state.startsWith("archived")).toBe(true);
    expect(archivedDevice?.ownerPersonId).toBe(id);
  });

  test("an approval for a reactivated person cannot archive their device", async () => {
    const f = await seedOrg();
    const upn = `returning-${crypto.randomUUID()}@example.com`;
    const created = await send("POST", "/scim/v2/Users", f.scimToken, entraUser(upn, "returning"));
    const id = created.body.id as string;
    const [device] = await insertCloudDevices(db, {
      orgId: f.orgId,
      ownerPersonId: id,
      name: "returning-test",
      provider: "fake",
      sizeSku: "dev",
      image: "ubuntu-24.04",
      state: "running",
    });
    if (!device) throw new Error("device");
    const path = `/scim/v2/Users/${id}`;
    expect((await send("DELETE", path, f.scimToken)).status).toBe(204);
    const [request] = await db.select().from(approvals).where(eq(approvals.targetPersonId, id));
    if (!request) throw new Error("approval");
    const active = await send(
      "PATCH",
      path,
      f.scimToken,
      patch({ op: "replace", path: "active", value: true }),
    );
    expect(active.body.active).toBe(true);
    const decided = await api("POST", `/api/v1/approvals/${request.id}/decide`, f.adminToken, {
      decision: "approved",
    });
    expect(decided.status).toBe(200);
    const sync = await api("POST", `/api/v1/offboarding/${request.id}/sync`, f.adminToken);
    expect(sync.status).toBe(200);
    expect(sync.body.devicesOffboarded).toEqual([]);
    const [current] = await db.select().from(devices).where(eq(devices.id, device.id));
    expect(current?.state).toBe("running");
  });

  test("DELETE deactivates; the user stays readable; active True brings them back", async () => {
    const f = await seedOrg();
    const upn = `di-${crypto.randomUUID()}@example.com`;
    const id = (await send("POST", "/scim/v2/Users", f.scimToken, entraUser(upn, "oid-di"))).body
      .id as string;
    expect((await send("DELETE", `/scim/v2/Users/${id}`, f.scimToken)).status).toBe(204);
    const read = await send("GET", `/scim/v2/Users/${id}`, f.scimToken);
    expect(read.status).toBe(200);
    expect(read.body.active).toBe(false);
    // Owns no device, so nothing to offboard.
    expect(await db.select().from(approvals).where(eq(approvals.targetPersonId, id))).toHaveLength(
      0,
    );

    const back = await send(
      "PATCH",
      `/scim/v2/Users/${id}`,
      f.scimToken,
      patch({ op: "Replace", path: "active", value: true }),
    );
    expect(back.body.active).toBe(true);
    const types = (await personEvents(f.orgId, id)).map((e) => e.type);
    expect(types).toContain("person.deactivated");
    expect(types).toContain("person.activated");
  });

  test("create over an existing email takes the person over", async () => {
    const f = await seedOrg();
    const email = `ed-${crypto.randomUUID()}@example.com`;
    const added = await api("POST", "/api/v1/people", f.adminToken, { email, role: "member" });
    expect(added.status).toBe(201);
    const id = added.body.id as string;

    const created = await send("POST", "/scim/v2/Users", f.scimToken, entraUser(email, "oid-ed"));
    expect(created.status).toBe(201);
    expect(created.body.id).toBe(id);
    const [row] = await db.select().from(people).where(eq(people.id, id));
    expect(row?.source).toBe("scim");
    expect(row?.externalId).toBe("oid-ed");
    const linked = (await personEvents(f.orgId, id)).find((e) => e.type === "person.scim_linked");
    expect(linked?.actorType).toBe("idp");
    expect(linked?.payload).toMatchObject({ previousSource: "manual", externalId: "oid-ed" });

    // An email in another org is not this org's to take.
    const other = await seedOrg();
    const clash = await send("POST", "/scim/v2/Users", other.scimToken, entraUser(email, "x"));
    expect(clash.status).toBe(409);
  });

  test("paging with startIndex and count", async () => {
    const f = await seedOrg();
    for (const n of [1, 2, 3]) {
      await send(
        "POST",
        "/scim/v2/Users",
        f.scimToken,
        entraUser(`p${n}-${crypto.randomUUID()}@example.com`, `oid-p${n}`),
      );
    }
    // The admin is a person too: four in all.
    const page = await send("GET", "/scim/v2/Users?startIndex=2&count=2", f.scimToken);
    expect(page.body.totalResults).toBe(4);
    expect(page.body.startIndex).toBe(2);
    expect(page.body.itemsPerPage).toBe(2);
    const none = await send("GET", "/scim/v2/Users?count=0", f.scimToken);
    expect(none.body.totalResults).toBe(4);
    expect(none.body.Resources).toEqual([]);
  });

  test("an admin's deactivation now signs the person out too", async () => {
    const f = await seedOrg();
    const added = await api("POST", "/api/v1/people", f.adminToken, {
      email: `fi-${crypto.randomUUID()}@example.com`,
      role: "member",
    });
    const id = added.body.id as string;
    await db.insert(certificates).values({
      orgId: f.orgId,
      personId: id,
      deviceScope: "all",
      fingerprint: `SHA256:${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    const off = await api("PATCH", `/api/v1/people/${id}/active`, f.adminToken, { active: false });
    expect(off.status).toBe(200);
    const [cert] = await db.select().from(certificates).where(eq(certificates.personId, id));
    expect(cert?.revokedAt).not.toBeNull();
    const [row] = await db.select().from(people).where(eq(people.id, id));
    expect(row?.credentialsRevokedAt).not.toBeNull();
    const deactivated = (await personEvents(f.orgId, id)).find(
      (e) => e.type === "person.deactivated",
    );
    expect(deactivated?.actorType).toBe("person");
    expect(deactivated?.payload).toMatchObject({ certificatesRevoked: 1, sessionsEnded: 0 });
  });
});
