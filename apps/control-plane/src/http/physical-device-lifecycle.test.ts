// ---------------------------------------------------------------------------
// A Mac after it is added, through the real entry points (Mac plan, section 7):
//
//   - report lost: its credential and unused tokens are revoked (next attest 401, recorded),
//     the owner's sign-in, certificates and live sessions end, the device reads lost; then
//     mark found, which restores nothing.
//   - archive: the owner archives it; no snapshot; its credential stops working.
//   - offboarding the owner archives their Mac the same way it archives a cloud device.
//   - actions that make no sense for a Mac are a 422 `not_supported_for_physical_device`.
//   - the "devices are reporting" check gives a Mac 7 days, not 5 minutes.
//
// The same handlers the server runs (`api-live.ts` over `buildAppLive`), called as
// `Request -> Response`, against the Postgres at DATABASE_URL.
// ---------------------------------------------------------------------------
import { afterAll, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as schema from "@cloudable/schema";
import {
  events,
  authSession,
  authUser,
  certificates,
  deviceCredentials,
  devices,
  enrollTokens,
  integrations,
  orgs,
  people,
  physicalDevices,
  sessions,
  settingValues,
} from "@cloudable/schema";
import { HttpApiBuilder, HttpServer } from "@effect/platform";
import { and, eq, inArray } from "drizzle-orm";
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

const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://cloudable:cloudable@localhost:5442/cloudable";
const reachable = await isDbReachable(DATABASE_URL);

const DAY_MS = 86_400_000;

describe.skipIf(!reachable)("a Mac's lifecycle through the HTTP API (requires Postgres)", () => {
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
      await db.delete(sessions).where(inArray(sessions.orgId, orgIds));
      await db.delete(certificates).where(inArray(certificates.orgId, orgIds));
      await db.delete(settingValues).where(inArray(settingValues.scopeId, orgIds));
      await db.delete(integrations).where(inArray(integrations.orgId, orgIds));
      await db.delete(events).where(inArray(events.orgId, orgIds));
    }
    await sql.end();
  });

  const call = async (
    method: string,
    path: string,
    options: { bearer?: string; body?: unknown; cookie?: string } = {},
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
    let body: Record<string, unknown> = {};
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      // Not JSON.
    }
    return { status: response.status, body };
  };

  const attest = (method: string, credential: string) =>
    call("POST", "/api/v1/agent/attest", { body: { method, credential } });

  const errorCode = (body: Record<string, unknown>) => (body.error as { code?: string })?.code;

  async function seed() {
    const [org] = await db
      .insert(orgs)
      .values({ name: `mac-life-${crypto.randomUUID()}` })
      .returning();
    if (!org) throw new Error("org");
    orgIds.push(org.id);
    const person = async (role: "member" | "owner") => {
      const email = `${crypto.randomUUID()}@example.com`;
      const [row] = await db.insert(people).values({ orgId: org.id, email, role }).returning();
      if (!row) throw new Error("person");
      return { id: row.id, email, token: issueCliToken({ personId: row.id }) };
    };
    return { orgId: org.id, member: await person("member"), admin: await person("owner") };
  }

  /** Adds a Mac for `ownerId` as `bearer` and enrolls its agent. Returns its credential. */
  async function enrolledMac(bearer: string, ownerPersonId?: string) {
    const added = await call("POST", "/api/v1/devices/physical", {
      bearer,
      body: { platform: "darwin", ...(ownerPersonId ? { ownerPersonId } : {}) },
    });
    expect(added.status).toBe(201);
    const deviceId = (added.body.device as { id: string }).id;
    const attested = await attest("enroll_token", added.body.token as string);
    expect(attested.status).toBe(200);
    return { deviceId, credential: attested.body.deviceCredential as string };
  }

  const eventsOf = async (deviceId: string) =>
    db
      .select({ type: events.type, actorId: events.actorId, payload: events.payload })
      .from(events)
      .where(eq(events.deviceId, deviceId));

  test("report lost cuts the Mac and its owner off, recorded; mark found restores nothing", async () => {
    const f = await seed();
    const mac = await enrolledMac(f.member.token);

    // A spare unused token, a console session, a live certificate and an open session.
    const spare = await call("POST", `/api/v1/devices/${mac.deviceId}/enroll-tokens`, {
      bearer: f.member.token,
    });
    expect(spare.status).toBe(201);
    const userId = crypto.randomUUID();
    const now = new Date();
    await db.insert(authUser).values({
      id: userId,
      name: "member",
      email: f.member.email,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(authSession).values({
      id: crypto.randomUUID(),
      token: crypto.randomUUID(),
      userId,
      createdAt: now,
      updatedAt: now,
      expiresAt: new Date(now.getTime() + DAY_MS),
    });
    const [certificate] = await db
      .insert(certificates)
      .values({
        orgId: f.orgId,
        personId: f.member.id,
        deviceScope: "all",
        fingerprint: `SHA256:${crypto.randomUUID()}`,
        expiresAt: new Date(now.getTime() + DAY_MS),
      })
      .returning();
    const [cloud] = await insertCloudDevices(db, {
      orgId: f.orgId,
      ownerPersonId: null,
      name: `cloud-${crypto.randomUUID()}`,
      provider: "fake",
      sizeSku: "dev",
      image: "ubuntu-24.04",
      state: "running",
    });
    if (!certificate || !cloud) throw new Error("fixture");
    const [open] = await db
      .insert(sessions)
      .values({
        orgId: f.orgId,
        deviceId: cloud.id,
        personId: f.member.id,
        method: "terminal",
        osUser: "cloudable",
      })
      .returning();
    if (!open) throw new Error("session");

    // The owner reports it lost.
    const reported = await call("POST", `/api/v1/devices/${mac.deviceId}/report-lost`, {
      bearer: f.member.token,
    });
    expect(reported.status).toBe(200);
    expect(reported.body.revoked).toEqual({
      deviceCredentials: 1,
      enrollTokens: 1,
      certificates: 1,
      sessions: 1,
      signIn: true,
    });
    const device = reported.body.device as { physical: { lostAt: string | null } };
    expect(device.physical.lostAt).not.toBeNull();

    // The Mac's next attest is a 401, recorded against it.
    const refused = await attest("device_credential", mac.credential);
    expect(refused.status).toBe(401);
    expect(refused.body.reason).toBe("credential_revoked");
    const spareRefused = await attest("enroll_token", spare.body.token as string);
    expect(spareRefused.status).toBe(401);
    expect(spareRefused.body.reason).toBe("token_revoked");

    // The owner is signed out everywhere: CLI token refused, console sessions gone.
    expect((await call("GET", "/api/v1/devices", { bearer: f.member.token })).status).toBe(401);
    expect(await db.select().from(authSession).where(eq(authSession.userId, userId))).toEqual([]);
    const [cert] = await db.select().from(certificates).where(eq(certificates.id, certificate.id));
    expect(cert?.revokedAt).not.toBeNull();
    const [ended] = await db.select().from(sessions).where(eq(sessions.id, open.id));
    expect(ended?.endedAt).not.toBeNull();

    // Recorded, by the person, with the counts. No secret in any of it.
    const recorded = await eventsOf(mac.deviceId);
    const types = recorded.map((e) => e.type);
    expect(types).toContain("device.reported_lost");
    expect(types.filter((t) => t === "device.credential_revoked")).toHaveLength(1);
    expect(types.filter((t) => t === "device.enroll_token_revoked")).toHaveLength(1);
    expect(recorded.find((e) => e.type === "device.reported_lost")).toMatchObject({
      actorId: f.member.id,
      payload: {
        ownerPersonId: f.member.id,
        deviceCredentialsRevoked: 1,
        enrollTokensRevoked: 1,
        certificatesRevoked: 1,
        sessionsEnded: 1,
        signInRevoked: true,
      },
    });
    expect(JSON.stringify(recorded)).not.toContain(mac.credential);
    const orgEvents = await db
      .select({ type: events.type })
      .from(events)
      .where(and(eq(events.orgId, f.orgId), inArray(events.type, ["access.certificate_revoked"])));
    expect(orgEvents).toHaveLength(1);
    const failures = recorded.filter((e) => e.type === "agent.attestation_failed");
    expect(failures.map((e) => e.payload)).toContainEqual({
      method: "device_credential",
      reason: "credential_revoked",
    });

    // Lost everywhere: the admin's list shows it.
    const listed = await call("GET", "/api/v1/devices", { bearer: f.admin.token });
    const row = (listed.body.items as Array<{ id: string; physical: { lostAt: string } | null }>)
      .filter((item) => item.id === mac.deviceId)
      .at(0);
    expect(row?.physical?.lostAt).toBeTruthy();

    // Reported twice: 409. A new enroll token while lost: 409.
    const twice = await call("POST", `/api/v1/devices/${mac.deviceId}/report-lost`, {
      bearer: f.admin.token,
    });
    expect(twice.status).toBe(409);
    expect(errorCode(twice.body)).toBe("already_lost");
    const whileLost = await call("POST", `/api/v1/devices/${mac.deviceId}/enroll-tokens`, {
      bearer: f.admin.token,
    });
    expect(whileLost.status).toBe(409);

    // The admin marks it found. Recorded; nothing comes back.
    const found = await call("POST", `/api/v1/devices/${mac.deviceId}/mark-found`, {
      bearer: f.admin.token,
    });
    expect(found.status).toBe(200);
    expect((found.body.device as { physical: { lostAt: null } }).physical.lostAt).toBeNull();
    expect((await eventsOf(mac.deviceId)).map((e) => e.type)).toContain("device.marked_found");
    expect((await attest("device_credential", mac.credential)).status).toBe(401);
    const notLost = await call("POST", `/api/v1/devices/${mac.deviceId}/mark-found`, {
      bearer: f.admin.token,
    });
    expect(notLost.status).toBe(409);
    expect(errorCode(notLost.body)).toBe("not_lost");

    // Re-enrolling takes a new enroll token. The owner signs in again to make one.
    const freshOwner = issueCliToken({ personId: f.member.id });
    const again = await call("POST", `/api/v1/devices/${mac.deviceId}/enroll-tokens`, {
      bearer: freshOwner,
    });
    expect(again.status).toBe(201);
    expect((await attest("enroll_token", again.body.token as string)).status).toBe(200);
  });

  test("an admin reports someone else's Mac lost; a cloud device cannot be lost", async () => {
    const f = await seed();
    const mac = await enrolledMac(f.admin.token, f.member.id);
    const reported = await call("POST", `/api/v1/devices/${mac.deviceId}/report-lost`, {
      bearer: f.admin.token,
    });
    expect(reported.status).toBe(200);
    // The admin keeps working; the owner does not.
    expect((await call("GET", "/api/v1/devices", { bearer: f.admin.token })).status).toBe(200);
    expect((await call("GET", "/api/v1/devices", { bearer: f.member.token })).status).toBe(401);

    const [cloud] = await insertCloudDevices(db, {
      orgId: f.orgId,
      ownerPersonId: f.admin.id,
      name: `cloud-${crypto.randomUUID()}`,
      provider: "fake",
      sizeSku: "dev",
      image: "ubuntu-24.04",
      state: "running",
    });
    if (!cloud) throw new Error("cloud");
    const refused = await call("POST", `/api/v1/devices/${cloud.id}/report-lost`, {
      bearer: f.admin.token,
    });
    expect(refused.status).toBe(422);
    expect(errorCode(refused.body)).toBe("not_supported_for_cloud_device");
  });

  test("the owner archives a Mac: no snapshot, credential revoked, record kept", async () => {
    const f = await seed();
    const mac = await enrolledMac(f.member.token);

    // Archiving is the owner's, as for a cloud device. An admin offboards instead.
    const byAdmin = await call("POST", `/api/v1/archive/devices/${mac.deviceId}/archive`, {
      bearer: f.admin.token,
      body: {},
    });
    expect(byAdmin.status).toBe(403);

    const archived = await call("POST", `/api/v1/archive/devices/${mac.deviceId}/archive`, {
      bearer: f.member.token,
      body: {},
    });
    expect(archived.status).toBe(200);
    expect(archived.body).toEqual({
      deviceId: mac.deviceId,
      state: "archived_restorable",
      snapshotId: null,
      retentionExpiresAt: null,
    });

    const [row] = await db.select().from(devices).where(eq(devices.id, mac.deviceId));
    expect(row?.state).toBe("archived_restorable");
    expect(row?.archivedAt).not.toBeNull();
    const refused = await attest("device_credential", mac.credential);
    expect(refused.status).toBe(401);
    const types = (await eventsOf(mac.deviceId)).map((e) => e.type);
    expect(types).toContain("device.physical_archived");
    expect(types).toContain("device.credential_revoked");
    expect(types).not.toContain("device.archived");

    const twice = await call("POST", `/api/v1/archive/devices/${mac.deviceId}/archive`, {
      bearer: f.member.token,
      body: {},
    });
    expect(twice.status).toBe(409);
  });

  test("offboarding the owner archives their Mac and cuts its agent off", async () => {
    const f = await seed();
    await db.insert(settingValues).values({
      scopeType: "org",
      scopeId: f.orgId,
      key: "approval_mode:offboarding",
      value: "none",
      source: "org",
    });
    const mac = await enrolledMac(f.member.token);
    const [cloud] = await insertCloudDevices(db, {
      orgId: f.orgId,
      ownerPersonId: f.member.id,
      name: `cloud-${crypto.randomUUID()}`,
      provider: "fake",
      sizeSku: "dev",
      image: "ubuntu-24.04",
      state: "running",
    });
    if (!cloud) throw new Error("cloud");

    const offboarded = await call("POST", "/api/v1/offboarding", {
      bearer: f.admin.token,
      body: { personId: f.member.id, reason: "leaving" },
    });
    expect(offboarded.status).toBe(200);
    expect(offboarded.body.status).toBe("approved");
    expect(offboarded.body.deviceFailures).toEqual([]);
    expect((offboarded.body.devicesOffboarded as string[]).sort()).toEqual(
      [mac.deviceId, cloud.id].sort(),
    );

    const [row] = await db.select().from(devices).where(eq(devices.id, mac.deviceId));
    expect(row?.state).toBe("archived_restorable");
    expect(row?.ownerPersonId).toBeNull();
    expect((await attest("device_credential", mac.credential)).status).toBe(401);
    const recorded = await eventsOf(mac.deviceId);
    const types = recorded.map((e) => e.type);
    for (const expected of [
      "device.owner_cleared",
      "device.physical_archived",
      "device.credential_revoked",
      "device.offboarded",
    ]) {
      expect(types).toContain(expected);
    }
    expect(types).not.toContain("device.stopped");
    expect(recorded.find((e) => e.type === "device.physical_archived")?.payload).toEqual({
      trigger: "offboarding",
    });
  });

  test("a person with a Mac can still be given their one cloud device", async () => {
    const f = await seed();
    await db
      .insert(integrations)
      .values({ orgId: f.orgId, kind: "cloud", provider: "fake", identifier: "fake", config: {} });
    await enrolledMac(f.member.token);
    const create = () =>
      call("POST", "/api/v1/devices", {
        bearer: f.admin.token,
        body: {
          provider: "fake",
          sizeSku: "Standard_B2s",
          image: "ubuntu-24.04",
          ownerPersonId: f.member.id,
        },
      });
    const first = await create();
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const second = await create();
    expect(second.status).toBe(422);
    expect(JSON.stringify(second.body)).toContain("one cloud device");
  });

  test("cloud-only actions on a Mac are a 422 that says so, not a 404", async () => {
    const f = await seed();
    const mac = await enrolledMac(f.member.token);
    const id = mac.deviceId;
    const asOwner = { bearer: f.member.token };
    const cases: Array<[string, string, unknown]> = [
      ["POST", `/api/v1/devices/${id}/restart`, undefined],
      ["POST", `/api/v1/devices/${id}/stop`, undefined],
      ["POST", `/api/v1/devices/${id}/start`, undefined],
      ["POST", `/api/v1/devices/${id}/resize`, { sizeSku: "Standard_B2s", reason: "x" }],
      ["GET", `/api/v1/devices/${id}/compute`, undefined],
      [
        "POST",
        `/api/v1/devices/${id}/upgrade`,
        { targetImage: "ubuntu-24.04", snapshotScope: "shallow" },
      ],
      ["POST", `/api/v1/archive/devices/${id}/snapshots`, {}],
      ["POST", "/api/v1/access/sessions", { targetDeviceId: id, method: "terminal" }],
    ];
    for (const [method, path, body] of cases) {
      const res = await call(method, path, { ...asOwner, ...(body ? { body } : {}) });
      const detail = `${method} ${path} -> ${res.status} ${JSON.stringify(res.body)}`;
      expect(res.status, detail).toBe(422);
      expect(errorCode(res.body), detail).toBe("not_supported_for_physical_device");
      expect((res.body.error as { message: string }).message, detail).toContain("Mac");
    }
  });

  test("scan now works on a Mac: requested, carried by the poll with no scanner, answered by brew vulns", async () => {
    const f = await seed();
    const mac = await enrolledMac(f.member.token);
    const id = mac.deviceId;
    const asOwner = { bearer: f.member.token };
    await db.insert(settingValues).values({
      scopeType: "org",
      scopeId: f.orgId,
      key: "security.vulnerabilityScan.enabled",
      value: true,
      source: "org",
    });

    // Before its first check-in a Mac cannot scan yet, and says so.
    const early = await call("POST", `/api/v1/devices/${id}/scan`, asOwner);
    expect(early.status, JSON.stringify(early.body)).toBe(409);
    expect((early.body.error as { message: string }).message).toContain("not checked in");

    const bearer = (await attest("device_credential", mac.credential)).body.bearerToken as string;
    const reportBody = (extra: Record<string, unknown> = {}) => ({
      agentVersion: "test",
      observedAt: new Date().toISOString(),
      installedPackages: [],
      openPorts: [],
      configState: { runningAccessMethods: [] },
      ...extra,
    });
    expect(
      (await call("POST", "/api/v1/agent/report", { bearer, body: reportBody() })).status,
    ).toBe(200);

    const asked = await call("POST", `/api/v1/devices/${id}/scan`, asOwner);
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    const requestId = asked.body.requestId as string;

    // The poll carries the request and the schedule, and no scanner or scan tools to install.
    const poll = await call("GET", "/api/v1/agent/poll", { bearer });
    expect(poll.status).toBe(200);
    expect((poll.body.scanRequest as { id: string }).id).toBe(requestId);
    const scanConfig = (poll.body.settings as Record<string, Record<string, unknown>>)
      .vulnerabilityScan;
    expect(scanConfig?.release).toBeNull();
    expect(scanConfig).not.toHaveProperty("vulnix");

    const finishedAt = new Date().toISOString();
    const reported = await call("POST", "/api/v1/agent/report", {
      bearer,
      body: reportBody({
        vulnerabilityScan: {
          scanId: crypto.randomUUID(),
          scanner: "brew-vulns",
          scannerVersion: "7.0.17",
          scope: "os",
          startedAt: finishedAt,
          finishedAt,
          outcome: "completed",
          dbBuiltAt: finishedAt,
          truncated: false,
          findings: [
            {
              vulnerabilityId: "CVE-2026-32316",
              ecosystem: "brew",
              packageName: "brew:jq",
              installedVersion: "1.8.1",
              fixedVersion: null,
              severity: "high",
            },
          ],
          coverage: { checked: 12, skipped: 1, approximate: 0 },
          requestId,
        },
      }),
    });
    expect(reported.status, JSON.stringify(reported.body)).toBe(200);

    const view = await call("GET", `/api/v1/devices/${id}/vulnerabilities`, asOwner);
    expect(view.status).toBe(200);
    expect(view.body.deviceKind).toBe("physical");
    expect(view.body.scanRequest).toBeNull();
    expect(view.body.status).toBe("current");
    expect(view.body.lastScan).toMatchObject({
      scanner: "brew-vulns",
      coverage: { checked: 12, skipped: 1, approximate: 0 },
    });
    // Nothing was installed, so no scanner is recorded as installed.
    expect(view.body.installedScanner).toBeNull();
    const types = (
      await db.select({ type: events.type }).from(events).where(eq(events.deviceId, id))
    ).map((row) => row.type);
    expect(types).toContain("device.scan_requested");
    expect(types).toContain("device.vulnerability_scan_completed");
    expect(types).not.toContain("device.scanner_installed");
  });

  test("devices-reporting gives a Mac 7 days and skips a lost one", async () => {
    const f = await seed();
    const ago = (ms: number) => new Date(Date.now() - ms);
    const mac = async (lastVerifiedAt: Date, lostAt: Date | null) => {
      const [row] = await db
        .insert(devices)
        .values({
          orgId: f.orgId,
          ownerPersonId: f.member.id,
          name: `mac-${crypto.randomUUID()}`,
          kind: "physical",
          state: "running",
          lastVerifiedAt,
          createdAt: ago(60 * DAY_MS),
        })
        .returning();
      if (!row) throw new Error("mac");
      await db.insert(physicalDevices).values({ deviceId: row.id, lostAt });
      return row.id;
    };
    const asleep = await mac(ago(2 * DAY_MS), null);
    const gone = await mac(ago(8 * DAY_MS), null);
    const lost = await mac(ago(30 * DAY_MS), ago(29 * DAY_MS));
    const [cloud] = await insertCloudDevices(db, {
      orgId: f.orgId,
      ownerPersonId: f.admin.id,
      name: `cloud-${crypto.randomUUID()}`,
      provider: "fake",
      sizeSku: "dev",
      image: "ubuntu-24.04",
      state: "running",
      lastVerifiedAt: ago(10 * 60_000),
    });
    if (!cloud) throw new Error("cloud");

    const findings = await call("GET", "/api/v1/compliance/findings", { bearer: f.admin.token });
    expect(findings.status).toBe(200);
    const check = (
      findings.body.checks as Array<{
        checkId: string;
        findings: Array<{ deviceId: string; detail: { thresholdMinutes: number } }>;
      }>
    ).find((c) => c.checkId === "devices-reporting");
    const flagged = new Map(
      (check?.findings ?? []).map((finding) => [finding.deviceId, finding.detail.thresholdMinutes]),
    );
    expect(flagged.get(gone)).toBe(7 * 24 * 60);
    expect(flagged.get(cloud.id)).toBe(5);
    expect(flagged.has(asleep)).toBe(false);
    expect(flagged.has(lost)).toBe(false);
  });
});
