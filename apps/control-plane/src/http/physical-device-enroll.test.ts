// ---------------------------------------------------------------------------
// Adding a Mac, through the real entry point (Mac plan, section 2; decisions D5, D6):
//
//   a member adds a Mac for themselves -> the install script -> the Mac's agent attests with the
//   enroll token -> reports a darwin posture -> the device leaves provisioning, and
//   physical_devices holds its serial, model and OS version.
//
// Also: a member cannot add one for someone else, an admin can; the device is read-only (no
// package actions, no software inventory stored); and every step is recorded by the control
// plane, never by the agent (invariant 12).
//
// The same handlers the server runs (`api-live.ts` over `buildAppLive`, plus the raw binaries
// router), called as `Request -> Response`, against the Postgres at DATABASE_URL.
// ---------------------------------------------------------------------------
import { afterAll, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as schema from "@cloudable/schema";
import {
  events,
  devicePackageActions,
  devices,
  orgs,
  people,
  physicalDevices,
} from "@cloudable/schema";
import { HttpApiBuilder, HttpServer } from "@effect/platform";
import { asc, eq, inArray } from "drizzle-orm";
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
import { BinariesRouteLive } from "./routes/binaries";

const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://cloudable:cloudable@localhost:5442/cloudable";
const reachable = await isDbReachable(DATABASE_URL);

// What `cloudable-agent posture` printed on a real MacBook Pro (Apple Silicon), 2026-12-08.
const MAC_POSTURE = {
  collectedAt: "2026-12-08T09:30:27.074Z",
  platform: "darwin",
  diskEncrypted: true,
  firewallEnabled: true,
  autoUpdatesEnabled: true,
  sipEnabled: true,
  gatekeeperEnabled: true,
  screenLockEnabled: true,
  osName: "macOS",
  osVersion: "27.2.1",
  serialNumber: "QPC62W196N",
  model: "MacBook Pro (MacBookPro18,2)",
  pendingUpdates: 1,
  pendingSecurityUpdates: 0,
};

describe.skipIf(!reachable)("adding a Mac through the HTTP API (requires Postgres)", () => {
  const sql = postgres(DATABASE_URL, { max: 4 });
  const db = drizzle(sql, { schema });
  const orgIds: string[] = [];

  const { handler, dispose } = HttpApiBuilder.toWebHandler(
    Layer.mergeAll(ApiLive, BinariesRouteLive, HttpServer.layerContext).pipe(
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
      await db.delete(events).where(inArray(events.orgId, orgIds));
    }
    await sql.end();
  });

  const call = async (
    method: string,
    path: string,
    options: { bearer?: string; body?: unknown } = {},
  ): Promise<{ status: number; body: Record<string, unknown>; text: string }> => {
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
      // Not JSON: the install script.
    }
    return { status: response.status, body, text };
  };

  async function seed() {
    const [org] = await db
      .insert(orgs)
      .values({ name: `mac-http-${crypto.randomUUID()}` })
      .returning();
    if (!org) throw new Error("org");
    orgIds.push(org.id);
    const person = async (role: "member" | "admin") => {
      const [row] = await db
        .insert(people)
        .values({ orgId: org.id, email: `${crypto.randomUUID()}@example.com`, role })
        .returning();
      if (!row) throw new Error("person");
      return { id: row.id, token: issueCliToken({ personId: row.id }) };
    };
    return {
      orgId: org.id,
      member: await person("member"),
      other: await person("member"),
      admin: await person("admin"),
    };
  }

  const eventsOf = async (deviceId: string) =>
    db
      .select({
        type: events.type,
        actorType: events.actorType,
        actorId: events.actorId,
        payload: events.payload,
      })
      .from(events)
      .where(eq(events.deviceId, deviceId))
      .orderBy(asc(events.id));

  test("a member adds a Mac; its agent enrolls and reports; the record fills in", async () => {
    const f = await seed();

    const added = await call("POST", "/api/v1/devices/physical", {
      bearer: f.member.token,
      body: { platform: "darwin", name: "  Kalle's MacBook  " },
    });
    expect(added.status).toBe(201);
    const device = added.body.device as Record<string, unknown>;
    const deviceId = device.id as string;
    expect(device).toMatchObject({
      name: "Kalle's MacBook",
      kind: "physical",
      cloud: null,
      state: "provisioning",
      ownerPersonId: f.member.id,
      lastVerifiedAt: null,
    });
    const token = added.body.token as string;
    expect(token.startsWith("cet_")).toBe(true);
    const command = added.body.command as string;
    expect(command.startsWith("curl -fsSL 'http")).toBe(true);
    expect(command.endsWith(`/install/mac.sh' | sudo sh -s -- '${token}'`)).toBe(true);

    const [physical] = await db
      .select()
      .from(physicalDevices)
      .where(eq(physicalDevices.deviceId, deviceId));
    expect(physical).toMatchObject({
      serialNumber: null,
      model: null,
      osVersion: null,
      enrolledByPersonId: f.member.id,
      lostAt: null,
    });

    // Recorded at once, by the person: the device, its owner, its token.
    const atAdd = await eventsOf(deviceId);
    // One batch: ULIDs in the same millisecond do not keep insert order, so compare sorted.
    expect(atAdd.map((e) => e.type).sort()).toEqual([
      "device.enroll_token_created",
      "device.owner_assigned",
      "device.physical_created",
    ]);
    expect(atAdd.every((e) => e.actorType === "person" && e.actorId === f.member.id)).toBe(true);
    expect(atAdd.find((e) => e.type === "device.physical_created")?.payload).toEqual({
      name: "Kalle's MacBook",
      platform: "darwin",
    });

    // The install script, no credential needed, holding no secret.
    const script = await call("GET", "/install/mac.sh");
    expect(script.status).toBe(200);
    expect(script.text.startsWith("#!/bin/sh")).toBe(true);
    expect(script.text).not.toContain(token);
    // No package in this control plane's binaries: no package option, and a plain 404.
    expect(added.body.macPackage).toBeNull();
    const pkg = await call("GET", "/install/mac.pkg");
    expect(pkg.status).toBe(404);

    // The Mac's agent attests with the token and gets its own credential.
    const attested = await call("POST", "/api/v1/agent/attest", {
      body: { method: "enroll_token", credential: token },
    });
    expect(attested.status).toBe(200);
    expect(attested.body.machineId).toBe(deviceId);
    expect((attested.body.deviceCredential as string).startsWith("cdc_")).toBe(true);
    const bearer = attested.body.bearerToken as string;

    // It polls and reports, as the Mac agent does: no packages, a darwin posture.
    expect((await call("GET", "/api/v1/agent/poll", { bearer })).status).toBe(200);
    const reported = await call("POST", "/api/v1/agent/report", {
      bearer,
      body: {
        agentVersion: "test",
        observedAt: new Date().toISOString(),
        installedPackages: [],
        openPorts: [],
        configState: { runningAccessMethods: [] },
        posture: MAC_POSTURE,
      },
    });
    expect(reported.status).toBe(200);

    const [row] = await db.select().from(devices).where(eq(devices.id, deviceId));
    expect(row?.state).toBe("running");
    expect(row?.lastVerifiedAt).not.toBeNull();
    // No inventory stored: "never reported" stays distinct from "reported nothing".
    expect(row?.installedPackages).toBeNull();
    expect(row?.baselinePackages ?? null).toBeNull();

    const [filled] = await db
      .select()
      .from(physicalDevices)
      .where(eq(physicalDevices.deviceId, deviceId));
    expect(filled).toMatchObject({
      serialNumber: "QPC62W196N",
      model: "MacBook Pro (MacBookPro18,2)",
      osVersion: "27.2.1",
    });

    // A later report with another serial does not overwrite the first.
    await call("POST", "/api/v1/agent/report", {
      bearer,
      body: {
        agentVersion: "test",
        observedAt: new Date().toISOString(),
        installedPackages: [],
        openPorts: [],
        configState: { runningAccessMethods: [] },
        posture: { ...MAC_POSTURE, serialNumber: "OTHER", osVersion: "27.3" },
      },
    });
    const [later] = await db
      .select()
      .from(physicalDevices)
      .where(eq(physicalDevices.deviceId, deviceId));
    expect(later).toMatchObject({ serialNumber: "QPC62W196N", osVersion: "27.3" });

    // Everything after the add was derived by the control plane from what the agent said.
    const types = (await eventsOf(deviceId)).map((e) => e.type);
    for (const expected of [
      "device.enroll_token_used",
      "device.credential_issued",
      "device.first_seen",
      "device.posture_changed",
    ]) {
      expect(types).toContain(expected);
    }
    expect(types.some((t) => t.startsWith("device.package_action"))).toBe(false);

    // The owner sees it, with the posture.
    const seen = await call("GET", `/api/v1/devices/${deviceId}`, { bearer: f.member.token });
    expect(seen.status).toBe(200);
    expect(seen.body).toMatchObject({ kind: "physical", state: "running" });
  });

  test("Linux package actions on a Mac are refused and nothing is queued", async () => {
    const f = await seed();
    const added = await call("POST", "/api/v1/devices/physical", {
      bearer: f.member.token,
      body: { platform: "darwin" },
    });
    expect(added.status).toBe(201);
    const deviceId = (added.body.device as { id: string }).id;
    expect(((added.body.device as { name: string }).name ?? "").length).toBeGreaterThan(0);

    for (const op of ["install", "uninstall"] as const) {
      const refused = await call("POST", `/api/v1/devices/${deviceId}/packages/jq/actions`, {
        bearer: f.admin.token,
        body: { op, reason: "test" },
      });
      expect(refused.status).toBe(422);
      expect((refused.body.error as { code: string }).code).toBe("read_only_device");
    }
    const queued = await db
      .select()
      .from(devicePackageActions)
      .where(eq(devicePackageActions.deviceId, deviceId));
    expect(queued).toHaveLength(0);
  });

  test("a member adds only for themselves; an admin adds for anyone active", async () => {
    const f = await seed();

    const forOther = await call("POST", "/api/v1/devices/physical", {
      bearer: f.member.token,
      body: { platform: "darwin", ownerPersonId: f.other.id },
    });
    expect(forOther.status).toBe(403);

    const byAdmin = await call("POST", "/api/v1/devices/physical", {
      bearer: f.admin.token,
      body: { platform: "darwin", ownerPersonId: f.other.id },
    });
    expect(byAdmin.status).toBe(201);
    const deviceId = (byAdmin.body.device as { id: string }).id;
    expect((byAdmin.body.device as { ownerPersonId: string }).ownerPersonId).toBe(f.other.id);
    const [physical] = await db
      .select()
      .from(physicalDevices)
      .where(eq(physicalDevices.deviceId, deviceId));
    expect(physical?.enrolledByPersonId).toBe(f.admin.id);

    // A second Mac for the same person is fine: the one-device rule is for cloud devices.
    const second = await call("POST", "/api/v1/devices/physical", {
      bearer: f.admin.token,
      body: { platform: "darwin", ownerPersonId: f.other.id },
    });
    expect(second.status).toBe(201);

    // The owner must be an active person of this org.
    await db.update(people).set({ active: false }).where(eq(people.id, f.other.id));
    const inactive = await call("POST", "/api/v1/devices/physical", {
      bearer: f.admin.token,
      body: { platform: "darwin", ownerPersonId: f.other.id },
    });
    expect(inactive.status).toBe(422);
    const stranger = await call("POST", "/api/v1/devices/physical", {
      bearer: f.admin.token,
      body: { platform: "darwin", ownerPersonId: crypto.randomUUID() },
    });
    expect(stranger.status).toBe(422);

    // Only darwin.
    const linux = await call("POST", "/api/v1/devices/physical", {
      bearer: f.admin.token,
      body: { platform: "linux" },
    });
    expect(linux.status).toBe(400);
  });
});
