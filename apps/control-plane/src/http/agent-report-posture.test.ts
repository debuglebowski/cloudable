// ---------------------------------------------------------------------------
// Device posture through the real entry point (decision D9): an agent attests, sends
// `POST /api/v1/agent/report` with a posture, and the control plane stores it, records
// `device.posture_changed` on change only, and serves it on `GET /api/v1/devices/:id`.
//
// Also the wire compatibility both ways: a report without `posture` (an older agent) is
// accepted and leaves the stored posture alone, and a report with keys the schema does not
// know is accepted too. The second is what an older control plane does with a newer agent's
// `posture`: the payload decoder drops unknown keys, and that code path did not change.
//
// The same handlers the server runs (`api-live.ts` over `buildAppLive`), called as
// `Request -> Response`, against the Postgres at DATABASE_URL.
// ---------------------------------------------------------------------------
import { afterAll, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as schema from "@cloudable/schema";
import { events, devices, orgs, people } from "@cloudable/schema";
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

const POSTURE = {
  collectedAt: "2026-12-08T10:00:00.000Z",
  platform: "linux",
  osName: "Ubuntu",
  osVersion: "24.04",
  diskEncrypted: null,
  firewallEnabled: false,
  pendingUpdates: 4,
  pendingSecurityUpdates: 0,
  autoUpdatesEnabled: true,
  sipEnabled: null,
  gatekeeperEnabled: null,
  screenLockEnabled: null,
  serialNumber: null,
  model: null,
};

describe.skipIf(!reachable)("posture through POST /report (requires Postgres)", () => {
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

  async function seed(provider: "azure" | "docker") {
    const [org] = await db
      .insert(orgs)
      .values({ name: `posture-http-${crypto.randomUUID()}` })
      .returning();
    if (!org) throw new Error("org");
    orgIds.push(org.id);
    const [owner] = await db
      .insert(people)
      .values({ orgId: org.id, email: `${crypto.randomUUID()}@example.com`, role: "member" })
      .returning();
    if (!owner) throw new Error("person");
    const [device] = await insertCloudDevices(db, {
      orgId: org.id,
      ownerPersonId: owner.id,
      name: `d-${crypto.randomUUID()}`,
      provider,
      sizeSku: "dev",
      image: "ubuntu-24.04",
      state: "running",
    });
    if (!device) throw new Error("device");
    const credential = await Effect.runPromise(
      joinTokenAttestation.issueCredential({ orgId: org.id, deviceId: device.id }),
    );
    const attested = await call("POST", "/api/v1/agent/attest", {
      body: { method: "join_token", credential },
    });
    expect(attested.status).toBe(200);
    return {
      deviceId: device.id,
      bearer: attested.body.bearerToken as string,
      owner: issueCliToken({ personId: owner.id }),
    };
  }

  const report = (bearer: string, extra: Record<string, unknown> = {}) =>
    call("POST", "/api/v1/agent/report", {
      bearer,
      body: {
        agentVersion: "test",
        observedAt: new Date().toISOString(),
        installedPackages: [],
        openPorts: [],
        configState: { runningAccessMethods: [] },
        ...extra,
      },
    });

  const postureEvents = async (deviceId: string) =>
    (
      await db
        .select()
        .from(events)
        .where(and(eq(events.deviceId, deviceId), eq(events.type, "device.posture_changed")))
        .orderBy(events.id)
    ).map((e) => ({ actorType: e.actorType, payload: e.payload }));

  const stored = async (deviceId: string) => {
    const [row] = await db
      .select({
        posture: devices.posture,
        postureReportedAt: devices.postureReportedAt,
        since: devices.securityUpdatesPendingSince,
      })
      .from(devices)
      .where(eq(devices.id, deviceId));
    return row;
  };

  test("stored, recorded on change only, kept by an older agent, served to the owner", async () => {
    const f = await seed("azure");

    // First posture: stored, one event marked initial.
    expect((await report(f.bearer, { posture: POSTURE })).status).toBe(200);
    // An agent from before the kernel was reported: stored as not read.
    expect((await stored(f.deviceId))?.posture).toEqual({
      ...POSTURE,
      kernelRelease: null,
    } as never);
    let recorded = await postureEvents(f.deviceId);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.actorType).toBe("agent");
    expect(recorded[0]?.payload).toMatchObject({
      initial: true,
      changes: {
        firewallEnabled: { from: null, to: false },
        osVersion: { from: null, to: "24.04" },
      },
    });

    // The same facts again, with a new total and collection time: nothing recorded.
    expect(
      (
        await report(f.bearer, {
          posture: { ...POSTURE, collectedAt: "2026-12-08T10:10:00.000Z", pendingUpdates: 9 },
        })
      ).status,
    ).toBe(200);
    expect(await postureEvents(f.deviceId)).toHaveLength(1);

    // Security updates appear and the firewall goes on: one event, the clock starts.
    expect(
      (
        await report(f.bearer, {
          posture: { ...POSTURE, firewallEnabled: true, pendingSecurityUpdates: 3 },
        })
      ).status,
    ).toBe(200);
    recorded = await postureEvents(f.deviceId);
    expect(recorded).toHaveLength(2);
    expect(recorded[1]?.payload).toEqual({
      initial: false,
      changes: {
        firewallEnabled: { from: false, to: true },
        pendingSecurityUpdates: { from: 0, to: 3 },
      },
    });
    const since = (await stored(f.deviceId))?.since;
    expect(since).toBeInstanceOf(Date);

    // A newer agent names the running kernel: stored and recorded, so a reboot into another
    // kernel is evidence too.
    expect(
      (
        await report(f.bearer, {
          posture: {
            ...POSTURE,
            firewallEnabled: true,
            pendingSecurityUpdates: 3,
            kernelRelease: "7.0.0-1020-azure",
          },
        })
      ).status,
    ).toBe(200);
    recorded = await postureEvents(f.deviceId);
    expect(recorded).toHaveLength(3);
    expect(recorded[2]?.payload).toEqual({
      initial: false,
      changes: { kernelRelease: { from: null, to: "7.0.0-1020-azure" } },
    });

    // An older agent sends no posture: accepted, and the stored posture is left alone.
    expect((await report(f.bearer)).status).toBe(200);
    const kept = await stored(f.deviceId);
    expect(kept?.posture?.pendingSecurityUpdates).toBe(3);
    expect(kept?.since).toEqual(since ?? null);

    // The owner sees it, with Azure's encryption and network security group filled in.
    const detail = await call("GET", `/api/v1/devices/${f.deviceId}`, { bearer: f.owner });
    expect(detail.status).toBe(200);
    const view = detail.body.posture as Record<string, unknown>;
    expect(view.diskEncrypted).toEqual({ value: true, source: "azure_platform" });
    expect(view.firewallEnabled).toEqual({ value: true, source: "agent" });
    expect((view.reported as Record<string, unknown>).osName).toBe("Ubuntu");
    expect((view.reported as Record<string, unknown>).kernelRelease).toBe("7.0.0-1020-azure");
    expect(view.securityUpdatesPendingSince).toBe(since?.toISOString());

    const list = await call("GET", "/api/v1/devices", { bearer: f.owner });
    expect(list.status).toBe(200);
    const item = (list.body.items as Array<Record<string, unknown>>).find(
      (d) => d.id === f.deviceId,
    );
    expect((item?.posture as Record<string, unknown>).reportedAt).toBeString();
    // The raw column never reaches the wire under its own shape.
    expect(JSON.stringify(item)).not.toContain('"postureReportedAt"');
  });

  test("unknown keys are dropped, not rejected: what an older control plane does with posture", async () => {
    const f = await seed("docker");
    const response = await report(f.bearer, {
      somethingFromTheFuture: { nested: true },
      posture: { ...POSTURE, laterFact: "ignored", sipEnabled: undefined },
    });
    expect(response.status).toBe(200);
    const row = await stored(f.deviceId);
    expect(row?.posture).not.toHaveProperty("laterFact");
    expect(row?.posture?.sipEnabled).toBeNull();
  });

  test("a posture outside the bounds fails the report; the agent sanitises before sending", async () => {
    const f = await seed("docker");
    const response = await report(f.bearer, { posture: { ...POSTURE, pendingUpdates: -1 } });
    expect(response.status).toBe(400);
    expect((await stored(f.deviceId))?.posture).toBeNull();
  });
});
