// ---------------------------------------------------------------------------
// A Mac's software inventory, through the real entry points (Mac plan, Phase 2 step 1):
//
//   the Mac's agent reports its apps and Homebrew packages -> stored without a baseline ->
//   the packages table and the "no undeclared software" check judge it against the entries
//   that apply to a Mac -> declaring one as Allowed (on the device, or its profile) clears it.
//
// Also: a Mac agent from before inventory stores nothing; Ensure is refused for mac: and brew:
// names; Linux entries do not apply to a Mac and Mac entries do not apply to a cloud device.
//
// The same handlers the server runs, called as `Request -> Response`, against the Postgres at
// DATABASE_URL.
// ---------------------------------------------------------------------------
import { afterAll, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as schema from "@cloudable/schema";
import { events, devices, orgs, people } from "@cloudable/schema";
import { HttpApiBuilder, HttpServer } from "@effect/platform";
import { eq, inArray } from "drizzle-orm";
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

// What a Mac agent reports. oniguruma came in for jq; Safari and Xcode are Apple's.
const INSTALLED = [
  "brew:jq",
  "brew:oniguruma",
  "mac:com.apple.Safari",
  "mac:com.apple.dt.Xcode",
  "mac:com.google.Chrome",
  "mac:org.mozilla.firefox",
];
const MANUAL = [
  "brew:jq",
  "mac:com.apple.Safari",
  "mac:com.apple.dt.Xcode",
  "mac:com.google.Chrome",
  "mac:org.mozilla.firefox",
];

interface PackageRowBody {
  packageName: string;
  permission: string | null;
  installed: string;
  isBaseline: boolean;
  installedAsDependency?: boolean;
  installedVersion?: string;
}

describe.skipIf(!reachable)("a Mac's software inventory (requires Postgres)", () => {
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

  /** An org, its admin (also the Mac's owner), and an enrolled Mac with its agent's bearer. */
  async function seedMac() {
    const [org] = await db
      .insert(orgs)
      .values({ name: `mac-inventory-${crypto.randomUUID()}` })
      .returning();
    if (!org) throw new Error("org");
    orgIds.push(org.id);
    const [admin] = await db
      .insert(people)
      .values({ orgId: org.id, email: `${crypto.randomUUID()}@example.com`, role: "admin" })
      .returning();
    if (!admin) throw new Error("person");
    const adminToken = issueCliToken({ personId: admin.id });
    const added = await call("POST", "/api/v1/devices/physical", {
      bearer: adminToken,
      body: { platform: "darwin" },
    });
    expect(added.status).toBe(201);
    const deviceId = (added.body.device as { id: string }).id;
    const attested = await call("POST", "/api/v1/agent/attest", {
      body: { method: "enroll_token", credential: added.body.token },
    });
    expect(attested.status).toBe(200);
    return {
      orgId: org.id,
      adminToken,
      deviceId,
      bearer: attested.body.bearerToken as string,
    };
  }

  const report = (bearer: string, extra: Record<string, unknown>) =>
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

  const macReport = {
    installedPackages: INSTALLED,
    inventoryReported: true,
    manuallyInstalledPackages: MANUAL,
    declaredPackageVersions: { "mac:com.google.Chrome": "138.0.7204.101" },
  };

  const packagesOf = async (adminToken: string, deviceId: string) => {
    const response = await call("GET", `/api/v1/devices/${deviceId}/packages`, {
      bearer: adminToken,
    });
    expect(response.status).toBe(200);
    return response.body.items as PackageRowBody[];
  };

  const undeclaredFinding = async (adminToken: string, deviceId: string) => {
    const response = await call("GET", "/api/v1/compliance/findings", { bearer: adminToken });
    expect(response.status).toBe(200);
    const check = (
      response.body.checks as Array<{
        checkId: string;
        status: string;
        findings: Array<{ deviceId: string; detail: { undeclaredPackages?: string[] } }>;
      }>
    ).find((c) => c.checkId === "no-undeclared-software");
    return {
      status: check?.status,
      undeclared: check?.findings.find((f) => f.deviceId === deviceId)?.detail.undeclaredPackages,
    };
  };

  test("an older Mac agent stores nothing; the check does not apply yet", async () => {
    const mac = await seedMac();
    // An agent from before inventory: an empty list it never read, no flag.
    expect((await report(mac.bearer, {})).status).toBe(200);
    const [row] = await db.select().from(devices).where(eq(devices.id, mac.deviceId));
    expect(row?.installedPackages).toBeNull();
    expect((await undeclaredFinding(mac.adminToken, mac.deviceId)).status).toBe("not_applicable");
  });

  test("the inventory is stored with no baseline, and judged against what applies to a Mac", async () => {
    const mac = await seedMac();
    // An org-wide Linux entry and an org-wide Mac entry.
    const org = await call("PATCH", "/api/v1/organisation/packages", {
      bearer: mac.adminToken,
      body: { upserts: [{ packageName: "curl" }, { packageName: "mac:org.mozilla.firefox" }] },
    });
    expect(org.status).toBe(200);

    expect((await report(mac.bearer, {})).status).toBe(200); // first check-in
    expect((await report(mac.bearer, macReport)).status).toBe(200);
    const [row] = await db.select().from(devices).where(eq(devices.id, mac.deviceId));
    expect(row?.installedPackages).toEqual(INSTALLED);
    expect(row?.manuallyInstalledPackages).toEqual(MANUAL);
    // A Mac has no image: its first inventory is not a baseline.
    expect(row?.baselinePackages ?? null).toBeNull();

    // The allowed list the agent polls carries the Mac entry, not the Linux one.
    const poll = await call("GET", "/api/v1/agent/poll", { bearer: mac.bearer });
    expect(poll.body.packages).toEqual(["mac:org.mozilla.firefox"]);

    const rows = await packagesOf(mac.adminToken, mac.deviceId);
    const byName = new Map(rows.map((r) => [r.packageName, r]));
    // The Linux entry does not apply to a Mac: no "missing curl" row.
    expect(byName.has("curl")).toBe(false);
    expect(byName.get("mac:org.mozilla.firefox")).toMatchObject({
      permission: "allowed",
      installed: "installed",
    });
    expect(byName.get("mac:com.apple.dt.Xcode")?.isBaseline).toBe(true);
    expect(byName.get("brew:oniguruma")?.installedAsDependency).toBe(true);
    expect(byName.get("mac:com.google.Chrome")).toMatchObject({
      permission: null,
      installed: "installed",
      isBaseline: false,
    });

    expect(await undeclaredFinding(mac.adminToken, mac.deviceId)).toEqual({
      status: "fail",
      undeclared: ["brew:jq", "mac:com.google.Chrome"],
    });

    // A changed inventory is recorded the way a cloud device's is.
    expect(
      (
        await report(mac.bearer, {
          ...macReport,
          installedPackages: [...INSTALLED, "mac:com.spotify.client"],
        })
      ).status,
    ).toBe(200);
    const stateReported = await db
      .select({ type: events.type })
      .from(events)
      .where(eq(events.deviceId, mac.deviceId));
    expect(stateReported.map((e) => e.type)).toContain("device.state_reported");
  });

  test("Allowed on the device or its profile clears a finding; Ensure is refused", async () => {
    const mac = await seedMac();
    await report(mac.bearer, {});
    await report(mac.bearer, macReport);

    // Ensure: refused for both kinds, on the device and on the org, before anything is written.
    for (const [path, packageName] of [
      [`/api/v1/devices/${mac.deviceId}/packages`, "brew:jq"],
      ["/api/v1/organisation/packages", "mac:com.google.Chrome"],
    ] as const) {
      for (const setting of ["ensure_installed", "ensure_latest"]) {
        const refused = await call("PATCH", path, {
          bearer: mac.adminToken,
          body: { upserts: [{ packageName, setting }] },
        });
        expect(refused.status).toBe(422);
        expect((refused.body.error as { code: string }).code).toBe("invalid_ensure_setting");
      }
    }

    // Allowed on the device.
    const allowed = await call("PATCH", `/api/v1/devices/${mac.deviceId}/packages`, {
      bearer: mac.adminToken,
      body: { upserts: [{ packageName: "brew:jq", setting: "allowed" }] },
    });
    expect(allowed.status).toBe(200);
    expect((await undeclaredFinding(mac.adminToken, mac.deviceId)).undeclared).toEqual([
      "mac:com.google.Chrome",
      "mac:org.mozilla.firefox",
    ]);

    // Allowed through a profile the Mac is moved onto: Macs resolve org, profile, device.
    const profile = await call("POST", "/api/v1/profiles", {
      bearer: mac.adminToken,
      body: { name: `Mac apps ${crypto.randomUUID().slice(0, 8)}` },
    });
    expect(profile.status).toBe(201);
    const profileId = profile.body.id as string;
    const declared = await call("PATCH", `/api/v1/profiles/${profileId}/packages`, {
      bearer: mac.adminToken,
      body: {
        upserts: [
          { packageName: "mac:com.google.Chrome" },
          { packageName: "mac:org.mozilla.firefox" },
        ],
      },
    });
    expect(declared.status).toBe(200);
    const moved = await call("PUT", `/api/v1/devices/${mac.deviceId}/profile`, {
      bearer: mac.adminToken,
      body: { profileId },
    });
    expect(moved.status).toBe(200);
    expect(await undeclaredFinding(mac.adminToken, mac.deviceId)).toEqual({
      status: "pass",
      undeclared: undefined,
    });
    const chrome = (await packagesOf(mac.adminToken, mac.deviceId)).find(
      (r) => r.packageName === "mac:com.google.Chrome",
    );
    expect(chrome).toMatchObject({ permission: "allowed", installedVersion: "138.0.7204.101" });

    // Package actions stay refused on a Mac.
    const action = await call("POST", `/api/v1/devices/${mac.deviceId}/packages/brew:jq/actions`, {
      bearer: mac.adminToken,
      body: { op: "uninstall", reason: "test" },
    });
    expect(action.status).toBe(422);
  });

  test("Mac entries do not apply to a cloud device", async () => {
    const mac = await seedMac();
    await call("PATCH", "/api/v1/organisation/packages", {
      bearer: mac.adminToken,
      body: { upserts: [{ packageName: "mac:com.google.Chrome" }, { packageName: "curl" }] },
    });
    const [cloud] = await insertCloudDevices(db, {
      orgId: mac.orgId,
      name: "linux",
      provider: "fake",
      region: "eastus",
      sizeSku: "Standard_B2s",
      image: "ubuntu-24.04",
      state: "running",
    });
    if (!cloud) throw new Error("device");
    const rows = await packagesOf(mac.adminToken, cloud.id);
    expect(rows.map((r) => r.packageName)).toEqual(["curl"]);
  });
});
