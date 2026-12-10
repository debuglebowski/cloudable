import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import type postgres from "postgres";
import { ulid } from "ulid";
import { issueCliToken } from "../../src/services/CliToken";
import { joinTokenAttestation } from "../../src/services/attestation/JoinTokenAttestation";
import { AgentClient, ApiClient, waitFor } from "./http";

/**
 * Fills a database through the OLD control plane (built from the last commit before the
 * machine -> device rename), over its real HTTP API, the way people and agents did in
 * production. The old server is already running and has migrated the database to 0037.
 *
 * Token formats (CLI bearer, `jt.` join token) did not change in the rename, so this
 * commit's code mints them with the secrets the old server was started with.
 */

export const OLD_SECRETS = {
  JOIN_TOKEN_SECRET: "migration-upgrade-check",
  CLI_TOKEN_SECRET: "migration-upgrade-check",
  // Lets the seed record an elevation. Production runs `never`; the rows look the same.
  ADMIN_ACCESS_POLICY: "with_approval",
} as const;

export interface SeededDevice {
  readonly id: string;
  readonly orgId: string;
  readonly name: string;
  readonly joinToken: string;
}

export interface SeedResult {
  readonly orgIds: readonly string[];
  /** Every org's owner token, by org id. */
  readonly ownerTokens: Readonly<Record<string, string>>;
  readonly devices: readonly SeededDevice[];
  /** Event types this seed wrote with SQL, because no API call produces them on a test rig. */
  readonly synthesizedTypes: readonly string[];
  /** Steps that the old API refused or that failed, with why. Printed, not fatal. */
  readonly skipped: readonly string[];
}

/**
 * An `AGENT_BINARIES_DIR` for the old server holding only a scanner release, so an admin can
 * turn vulnerability scanning on. The "binaries" are placeholders: no agent downloads them.
 */
export function writeOldBinariesDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const artifacts: Record<string, { file: string; sha256: string }> = {};
  for (const target of ["linux-x64", "linux-arm64"]) {
    const file = `trivy-${target}`;
    const content = `placeholder ${file}\n`;
    writeFileSync(join(dir, file), content);
    artifacts[target] = { file, sha256: createHash("sha256").update(content).digest("hex") };
  }
  writeFileSync(
    join(dir, "scanner-manifest.json"),
    JSON.stringify({ scanner: "trivy", version: "0.58.1", artifacts }),
  );
}

/** A fresh Ed25519 public key, as the CLI sends it: the raw 32-byte point, base64. */
const sshPublicKeyBase64 = (): string => {
  const { publicKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ format: "der", type: "spki" });
  return der.subarray(der.length - 32).toString("base64");
};

const cliToken = (personId: string): string => {
  process.env.CLI_TOKEN_SECRET = OLD_SECRETS.CLI_TOKEN_SECRET;
  return issueCliToken({ personId });
};

const joinToken = (orgId: string, deviceId: string): string => {
  process.env.JOIN_TOKEN_SECRET = OLD_SECRETS.JOIN_TOKEN_SECRET;
  return Effect.runSync(joinTokenAttestation.issueCredential({ orgId, deviceId }));
};

/** What an old agent reports: packages, volume usage, hardening, scanner, apt sources. */
function agentReport(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agentVersion: "7a44aa5",
    observedAt: new Date().toISOString(),
    installedPackages: ["bash", "coreutils", "curl", "git", "jq", "openssh-server", "netcat"],
    manuallyInstalledPackages: ["netcat"],
    declaredPackageVersions: { curl: "8.5.0-2ubuntu10", git: "1:2.43.0-1ubuntu7", jq: "1.7.1-3" },
    availablePackageVersions: { curl: "8.5.0-2ubuntu10.1", git: "1:2.43.0-1ubuntu7.1" },
    openPorts: [22],
    configState: { runningAccessMethods: ["webTerminal", "ssh"] },
    volumeUsage: {
      persistent: { usedBytes: 3_221_225_472, totalBytes: 34_359_738_368 },
      root: { usedBytes: 6_442_450_944, totalBytes: 32_212_254_720 },
    },
    hardeningBaseline: "cloudable-ubuntu-24.04-v1",
    aptSources: [
      { file: "/etc/apt/sources.list.d/ubuntu.sources", uri: "http://archive.ubuntu.com/ubuntu" },
    ],
    aptRepositories: [],
    scanner: { name: "trivy", version: "0.58.1" },
    scanTools: [{ name: "cargo-auditable", version: "0.6.6" }],
    ...extra,
  };
}

/** An event as the old `buildEvent` wrote it. */
export interface OldEvent {
  readonly orgId: string;
  readonly machineId: string | null;
  readonly type: string;
  readonly payload: Record<string, unknown>;
  readonly actorType?: "person" | "system" | "agent" | "idp";
  readonly actorId?: string;
}

/** Inserts events exactly as the old `buildEvent` + `EventBus` did: ULID id, schema version 1. */
export async function insertOldEvents(sql: postgres.Sql, events: readonly OldEvent[]) {
  for (const event of events) {
    await sql`
      insert into events (id, type, occurred_at, org_id, actor_type, actor_id, machine_id,
        correlation_id, schema_version, payload)
      values (${ulid()}, ${event.type}, now(), ${event.orgId}, ${event.actorType ?? "system"},
        ${event.actorId ?? "system"}, ${event.machineId}, ${ulid()}, 1,
        ${sql.json(event.payload as postgres.JSONValue)})`;
  }
}

export async function seedOld(opts: {
  readonly baseUrl: string;
  readonly sql: postgres.Sql;
  readonly ownerEmail: string;
}): Promise<SeedResult> {
  const { baseUrl, sql } = opts;
  const skipped: string[] = [];
  const devices: SeededDevice[] = [];
  const ownerTokens: Record<string, string> = {};
  /** Events written with SQL at the end, in the old envelope (see `insertOldEvents`). */
  const synthesized: OldEvent[] = [];

  /** Runs a step; a refusal from the old API is recorded and the seed goes on. */
  const step = async <T>(name: string, fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (error) {
      skipped.push(`${name}: ${String(error).slice(0, 400)}`);
      return undefined;
    }
  };

  // --- Org A: the bootstrapped default org, as a first deploy creates it ---------------
  const [ownerRow] = await sql<{ id: string; org_id: string }[]>`
    select id, org_id from people where email = ${opts.ownerEmail}`;
  if (!ownerRow) throw new Error("the old server did not bootstrap its default admin");
  const orgA = ownerRow.org_id;
  const owner = new ApiClient(baseUrl, cliToken(ownerRow.id));
  ownerTokens[orgA] = owner.token;

  const person = async (email: string, role = "member") => {
    const created = await owner.ok("POST", "/api/v1/people", { email, role });
    return { id: created.id as string, client: new ApiClient(baseUrl, cliToken(created.id)) };
  };
  const alice = await person("alice@a.example");
  const bob = await person("bob@a.example");
  const carol = await person("carol@a.example");
  const dave = await person("dave@a.example");
  const erin = await person("erin@a.example");
  const frank = await person("frank@a.example");
  const gina = await person("gina@a.example", "admin");
  await owner.ok("PATCH", `/api/v1/people/${carol.id}`, { approver: true });
  await owner.ok("PATCH", `/api/v1/people/${gina.id}`, { approver: true });
  await owner.ok("PATCH", `/api/v1/people/${ownerRow.id}`, { approver: true });
  await owner.ok("PATCH", `/api/v1/people/${erin.id}`, { email: "erin.new@a.example" });
  await owner.ok("PATCH", `/api/v1/people/${bob.id}`, { role: "admin" });
  await owner.ok("PATCH", `/api/v1/people/${bob.id}`, { role: "member" });
  await owner.ok("PATCH", `/api/v1/people/${frank.id}/active`, { active: false });
  await owner.ok("PATCH", `/api/v1/people/${erin.id}/active`, { active: false });
  await owner.ok("PATCH", `/api/v1/people/${erin.id}/active`, { active: true });

  // --- Org settings, including the keys and action types 0038 renames ------------------
  await step("org settings", () =>
    owner.ok("PATCH", "/api/v1/organisation", {
      loggingTier: 2,
      retentionDefaultDays: 45,
      eventRetentionDays: 400,
      ensureRetryHours: 12,
    }),
  );
  // Every approval the seed asks for is decided by the approvers, as people would.
  const approve = async (approvalId: string) => {
    for (const approver of [carol, gina, { client: owner }]) {
      const current = await owner.ok("GET", `/api/v1/approvals/${approvalId}`);
      if (current.status !== "pending") return current;
      await approver.client.call("POST", `/api/v1/approvals/${approvalId}/decide`, {
        decision: "approved",
        reason: "looks right",
      });
    }
    return owner.ok("GET", `/api/v1/approvals/${approvalId}`);
  };
  // A resize then needs two approvers. The approval's payload carries `machine_resize` as a
  // key, and the org's stored mode is `approval_mode:machine_resize`: both are renamed.
  await step("approval modes", async () => {
    const res = await owner.ok("POST", "/api/v1/organisation/approval-modes", {
      approvalModes: { machine_resize: "dual", break_glass: "dual" },
      reason: "two people for resizes",
    });
    return approve(res.id ?? res.approvalId);
  });
  for (const [key, value] of [
    ["machine.persistentPaths", ["/home", "/srv/data"]],
    [
      "machine.accessMethodsEnabled",
      { webTerminal: true, ssh: true, files: true, snapshotInspect: true },
    ],
  ] as const) {
    await step(`org setting ${key}`, () =>
      owner.ok("PATCH", "/api/v1/config/settings", { scopeType: "org", scopeId: orgA, key, value }),
    );
  }
  await step("vulnerability scan settings", () =>
    owner.ok("PATCH", "/api/v1/vulnerability-scan", {
      enabled: true,
      scope: "os_and_tools",
      scanDays: ["sun", "wed"],
      scanTimeUtc: "03:00",
      remediationDays: { critical: 7, high: 30 },
    }),
  );
  // The fake provider, as a test rig's cloud. Docker is connected and removed again.
  await owner.ok("POST", "/api/v1/integrations", {
    kind: "cloud",
    provider: "fake",
    identifier: "fake-cloud",
    config: {},
  });
  await step("integration docker connect and remove", async () => {
    const docker = await owner.ok("POST", "/api/v1/integrations", {
      kind: "cloud",
      provider: "docker",
      identifier: "local-docker",
      config: {},
    });
    await owner.ok("POST", `/api/v1/integrations/${docker.id}/disconnect`);
  });

  // --- Profiles ------------------------------------------------------------------------
  const base = await step("profile base", () =>
    owner.ok("POST", "/api/v1/profiles", {
      name: "Base",
      description: "What every device has",
    }),
  );
  const backend = await step("profile backend", () =>
    owner.ok("POST", "/api/v1/profiles", {
      name: "Backend",
      description: "Backend engineers",
      baseProfileId: base?.id ?? null,
      provider: "fake",
      sizeSku: "dev",
      image: "ubuntu-24.04",
    }),
  );
  const retired = await step("profile retired", () =>
    owner.ok("POST", "/api/v1/profiles", { name: "Retired", description: "Old" }),
  );
  if (backend) {
    await step("profile update", () =>
      owner.ok("PATCH", `/api/v1/profiles/${backend.id}`, { description: "Backend team" }),
    );
    await step("profile setting", () =>
      owner.ok("PATCH", "/api/v1/config/settings", {
        scopeType: "profile",
        scopeId: backend.id,
        key: "machine.accessMethodsEnabled",
        value: { webTerminal: true, ssh: true, files: false, snapshotInspect: true },
        locked: true,
      }),
    );
    await step("profile packages", () =>
      owner.ok("PATCH", `/api/v1/profiles/${backend.id}/packages`, {
        upserts: [{ packageName: "postgresql-client" }, { packageName: "npm:typescript" }],
      }),
    );
  }
  if (retired) {
    await step("profile base change", () =>
      owner.ok("PUT", `/api/v1/profiles/${retired.id}/base`, { baseProfileId: base?.id ?? null }),
    );
    await step("profile archive", () => owner.ok("POST", `/api/v1/profiles/${retired.id}/archive`));
  }

  // --- Org packages: allowed, and an Ensure installed that waits for its approval ------
  await step("org packages", async () => {
    const res = await owner.ok("PATCH", "/api/v1/organisation/packages", {
      upserts: [
        { packageName: "curl" },
        { packageName: "jq", versionPin: "1.7.1-3" },
        { packageName: "git", setting: "ensure_installed" },
      ],
    });
    for (const ensure of res?.ensureApprovals ?? []) await approve(ensure.approvalId);
    return res;
  });

  // --- Devices (machines, in the old words) ---------------------------------------------
  const createMachine = async (
    name: string,
    ownerId: string,
    profileId: string | null = null,
  ): Promise<SeededDevice> => {
    const created = await owner.ok("POST", "/api/v1/machines", {
      name,
      provider: "fake",
      sizeSku: "Standard_D2s_v5",
      image: "ubuntu-24.04",
      ownerPersonId: ownerId,
      profileId,
    });
    const device = {
      id: created.id,
      orgId: created.orgId,
      name,
      joinToken: joinToken(created.orgId, created.id),
    };
    devices.push(device);
    return device;
  };
  const aliceDev = await createMachine("alice-dev", alice.id, backend?.id ?? null);
  const bobDev = await createMachine("bob-dev", bob.id);
  const carolDev = await createMachine("carol-dev", carol.id, backend?.id ?? null);
  const daveDev = await createMachine("dave-dev", dave.id);
  const worker = await createMachine("batch-worker", gina.id);
  const idle = await createMachine("idle-box", erin.id);

  // Every device's agent attests with its join token and reports, as deployed agents do.
  const agents = new Map<string, AgentClient>();
  for (const device of devices) {
    const agent = new AgentClient(baseUrl, device.joinToken);
    const attested = await agent.attest();
    if (attested.status !== 200)
      throw new Error(`attest ${device.name}: ${JSON.stringify(attested.body)}`);
    await agent.poll();
    await agent.report(agentReport());
    agents.set(device.id, agent);
  }
  const agentOf = (device: SeededDevice) => {
    const agent = agents.get(device.id);
    if (!agent) throw new Error(`no agent for ${device.name}`);
    return agent;
  };

  // A later report with a change: an undeclared package appears (drift), a port opens, the
  // agent records an update it ran, and a vulnerability scan comes in.
  await step("second reports", async () => {
    for (const device of [aliceDev, bobDev, carolDev]) {
      const agent = agentOf(device);
      await agent.poll();
      await agent.report(
        agentReport({
          installedPackages: [
            "bash",
            "coreutils",
            "curl",
            "git",
            "jq",
            "openssh-server",
            "netcat",
            "nmap",
          ],
          openPorts: [22, 8080],
          agentUpdate: {
            installedVersion: "7a44aa5",
            desiredVersion: "7a44aa5",
            releaseId: "rel-7a44aa5",
            status: "succeeded",
            observations: [
              {
                id: crypto.randomUUID(),
                observedAt: new Date().toISOString(),
                releaseId: "rel-7a44aa5",
                oldVersion: "6bd4e78",
                newVersion: "7a44aa5",
                status: "succeeded",
              },
            ],
          },
          vulnerabilityScan: {
            scanId: crypto.randomUUID(),
            scanner: "trivy",
            scannerVersion: "0.58.1",
            scope: "os_and_tools",
            startedAt: new Date(Date.now() - 60_000).toISOString(),
            finishedAt: new Date().toISOString(),
            outcome: "completed",
            dbBuiltAt: new Date(Date.now() - 3_600_000).toISOString(),
            findings: [
              {
                vulnerabilityId: "CVE-2024-6387",
                ecosystem: "os",
                packageName: "openssh-server",
                installedVersion: "1:9.6p1-3ubuntu13",
                fixedVersion: "1:9.6p1-3ubuntu13.3",
                severity: "critical",
              },
              {
                vulnerabilityId: "CVE-2024-2398",
                ecosystem: "os",
                packageName: "curl",
                installedVersion: "8.5.0-2ubuntu10",
                fixedVersion: "8.5.0-2ubuntu10.1",
                severity: "medium",
              },
            ],
          },
        }),
      );
    }
    // One scan that failed.
    const agent = agentOf(daveDev);
    await agent.report(
      agentReport({
        vulnerabilityScan: {
          scanId: crypto.randomUUID(),
          scanner: "trivy",
          scannerVersion: "0.58.1",
          scope: "os",
          startedAt: new Date(Date.now() - 60_000).toISOString(),
          finishedAt: new Date().toISOString(),
          outcome: "failed",
          failureReason: "db_unavailable",
        },
      }),
    );
  });

  // Device-level settings: a `machine` scope row with a `machine.*` key.
  await step("device setting", () =>
    owner.ok("PATCH", "/api/v1/config/settings", {
      scopeType: "machine",
      scopeId: bobDev.id,
      key: "machine.persistentPaths",
      value: ["/home", "/opt/tools"],
    }),
  );
  await step("device profile move", () =>
    owner.ok("PUT", `/api/v1/machines/${bobDev.id}/profile`, { profileId: backend?.id ?? null }),
  );

  // Device packages: an admin pins one and ensures another, which waits for an approval
  // whose payload holds `{ scope: "machine", machineId, edit }`.
  await step("device packages", async () => {
    const res = await owner.ok("PATCH", `/api/v1/machines/${carolDev.id}/packages`, {
      upserts: [
        { packageName: "htop", versionPin: "3.3.0-4build1" },
        { packageName: "ripgrep", setting: "ensure_latest" },
      ],
    });
    for (const ensure of res?.ensureApprovals ?? []) await approve(ensure.approvalId);
  });

  // A member asks for a package; an approver grants it; the agent runs it and reports.
  await step("package install request", async () => {
    const res = await alice.client.ok(
      "POST",
      `/api/v1/machines/${aliceDev.id}/packages/tree/actions`,
      { op: "install", reason: "need it to read the repo layout" },
    );
    if (res.approval) await approve(res.approval.id);
  });
  await step("package uninstall request", async () => {
    const res = await alice.client.ok(
      "POST",
      `/api/v1/machines/${aliceDev.id}/packages/nmap/actions`,
      { op: "uninstall", reason: "not needed" },
    );
    if (res.approval) await approve(res.approval.id);
  });
  await step("package actions run", async () => {
    // Alice's install succeeds; Carol's Ensure installs fail.
    for (const [device, outcome] of [
      [aliceDev, "succeeded"],
      [carolDev, "failed"],
    ] as const) {
      const agent = agentOf(device);
      // A report first: the control plane queues Ensure installs from it.
      await agent.report(agentReport());
      const desired = await agent.poll();
      const actions = (desired.pendingActions ?? []) as { id: string; packageName: string }[];
      await agent.report(
        agentReport({
          actionResults: actions.map((action) =>
            outcome === "succeeded"
              ? { id: action.id, outcome, installedVersion: "2.1.1-2" }
              : { id: action.id, outcome, detail: "E: Unable to locate package" },
          ),
        }),
      );
    }
  });

  // A resize, approved by two people, carried out by the fake provider.
  await step("resize", async () => {
    const res = await alice.client.ok("POST", `/api/v1/machines/${aliceDev.id}/resize`, {
      sizeSku: "Standard_D4s_v5",
      reason: "builds are slow",
    });
    await approve(res.approvalId ?? res.approval?.id ?? res.id);
    await waitFor("the resize", 30_000, async () => {
      const [row] = await sql`select count(*)::int n from events where machine_id = ${aliceDev.id}
        and type in ('machine.resized', 'machine.resize_failed')`;
      return (row?.n ?? 0) > 0 || undefined;
    });
  });

  // Stop and start.
  // A stop and a restart end the live sessions with `machine_stopped` / `machine_restarted`.
  await step("stop and start", async () => {
    await bob.client.ok("POST", "/api/v1/access/sessions", {
      targetMachineId: bobDev.id,
      method: "terminal",
    });
    await bob.client.ok("POST", `/api/v1/machines/${bobDev.id}/stop`);
    await waitFor("stopped", 30_000, async () => {
      const [row] = await sql`select state from machines where id = ${bobDev.id}`;
      return row?.state === "stopped" || undefined;
    });
    await bob.client.ok("POST", `/api/v1/machines/${bobDev.id}/start`);
  });
  await step("restart with a live session", async () => {
    await carol.client.ok("POST", "/api/v1/access/sessions", {
      targetMachineId: carolDev.id,
      method: "terminal",
    });
    await carol.client.ok("POST", `/api/v1/machines/${carolDev.id}/restart`);
  });
  await step("idle box stays stopped", async () => {
    await owner.ok("POST", `/api/v1/machines/${idle.id}/stop`);
  });

  // Access: certificates and sessions.
  const certificateFor = async (who: { client: ApiClient }, scope: "all" | string[]) => {
    const { code } = await who.client.ok("POST", "/api/v1/cli-auth/code");
    return who.client.ok("POST", "/api/v1/access/certificates", {
      code,
      osUser: "cloudable",
      machineScope: scope,
      publicKeyBase64: sshPublicKeyBase64(),
    });
  };
  await step("certificate alice", () => certificateFor(alice, [aliceDev.id]));
  await step("certificate dave", () => certificateFor(dave, "all"));
  await step("certificate revoked", async () => {
    const cert = await certificateFor(bob, [bobDev.id]);
    await owner.ok("POST", "/api/v1/access/certificates/revoke", {
      certificateId: cert.certificateId,
      reason: "laptop lost",
    });
  });
  await step("sessions", async () => {
    const first = await alice.client.ok("POST", "/api/v1/access/sessions", {
      targetMachineId: aliceDev.id,
      method: "terminal",
    });
    await alice.client.ok("POST", "/api/v1/access/sessions/end", { sessionId: first.sessionId });
    await alice.client.ok("POST", "/api/v1/access/sessions", {
      targetMachineId: aliceDev.id,
      method: "ssh",
    });
    await dave.client.ok("POST", "/api/v1/access/sessions", {
      targetMachineId: daveDev.id,
      method: "terminal",
    });
  });
  await step("session denied", () =>
    bob.client.call("POST", "/api/v1/access/sessions", {
      targetMachineId: aliceDev.id,
      method: "terminal",
    }),
  );
  await step("session on stopped device denied", () =>
    owner.call("POST", "/api/v1/access/sessions", {
      targetMachineId: idle.id,
      method: "terminal",
    }),
  );

  // An elevation, granted and expired.
  await step("elevation", async () => {
    const res = await gina.client.ok("POST", "/api/v1/elevations", {
      machineId: carolDev.id,
      level: "file_recovery",
      reason: "debug a stuck service",
    });
    const id = res.id ?? res.elevation?.id;
    if (res.approvalId) await approve(res.approvalId);
    await gina.client.ok("POST", `/api/v1/elevations/${id}/sync`);
  });

  // Snapshots, legal hold, archive, restore to a new device.
  await step("snapshot and archive", async () => {
    const snap = await owner.ok("POST", `/api/v1/archive/machines/${worker.id}/snapshots`, {
      scope: "full",
    });
    const snapshotId = snap.snapshotId ?? snap.id;
    await owner.ok("POST", `/api/v1/archive/snapshots/${snapshotId}/legal-hold`, {
      reason: "litigation hold LH-12",
    });
    await owner.ok("POST", `/api/v1/archive/snapshots/${snapshotId}/legal-hold/clear`, {
      reason: "hold lifted by counsel",
    });
    await gina.client.ok("POST", `/api/v1/archive/machines/${worker.id}/archive`, {});
  });
  // Restores. The old code refuses one from a fake device (it captures no disks), so the
  // rows a restore leaves are written with SQL, in the shape `restore.ts` and
  // `ApprovalService.request` write them: a `snapshot_restore` approval, a `restore_requests`
  // row per target kind, and `snapshot.restored` for the one that completed.
  await step("restore requests (SQL)", async () => {
    const [snapshot] = await sql<{ id: string }[]>`
      select id from snapshots where machine_id = ${worker.id} order by created_at desc limit 1`;
    if (!snapshot) throw new Error("no snapshot of the archived device");
    const restore = async (kind: "new_machine" | "existing_machine", completed: boolean) => {
      const [approval] = await sql<{ id: string }[]>`
        insert into approvals (org_id, action_type, mode, status, requested_by_person_id,
          target_machine_id, reason, required_approvals, expires_at, decided_at)
        values (${orgA}, 'snapshot_restore', 'single', ${completed ? "approved" : "pending"},
          ${ownerRow.id}, ${kind === "existing_machine" ? idle.id : null},
          'restore the batch data', 1, now() + interval '7 days',
          ${completed ? new Date() : null})
        returning id`;
      if (!approval) throw new Error("no approval row");
      await sql`
        insert into restore_requests (approval_id, snapshot_id, target_machine_id, mode,
          confirm_secret_bindings, requested_by_person_id, reason, target_kind, owner_person_id,
          new_machine_name, confirm_destroys_data, completed_at)
        values (${approval.id}, ${snapshot.id}, ${kind === "existing_machine" ? idle.id : null},
          'data', false, ${ownerRow.id}, 'restore the batch data', ${kind},
          ${kind === "new_machine" ? gina.id : null},
          ${kind === "new_machine" ? "batch-worker-restored" : null},
          ${kind === "existing_machine"}, ${completed ? new Date() : null})`;
      return approval.id;
    };
    await restore("new_machine", false);
    const approvalId = await restore("existing_machine", true);
    synthesized.push({
      orgId: orgA,
      machineId: idle.id,
      type: "snapshot.restored",
      payload: {
        mode: "data",
        targetMachineId: idle.id,
        approvalId,
        createdNewMachine: false,
      },
    });
  });

  // Offboarding Dave: his device is stopped, unowned and archived, his access revoked.
  await step("offboarding", async () => {
    const res = await owner.ok("POST", "/api/v1/offboarding", {
      personId: dave.id,
      reason: "left the company",
    });
    await approve(res.approvalId);
    await owner.ok("POST", `/api/v1/offboarding/${res.approvalId}/sync`);
  });

  // An apt repository, approved, then removed.
  await step("apt repository", async () => {
    const signingKey = await Bun.file(
      new URL("../../src/domain/organisation/__fixtures__/nodesource-repo.asc", import.meta.url),
    ).text();
    const res = await owner.ok("POST", "/api/v1/organisation/apt-repositories", {
      name: "nodesource",
      url: "https://deb.nodesource.com/node_20.x",
      suite: "nodistro",
      components: ["main"],
      signingKey,
      reason: "node 20 for the frontend team",
    });
    if (res.approvalId ?? res.id) await approve(res.approvalId ?? res.id);
    const repos = await owner.ok("GET", "/api/v1/organisation/apt-repositories");
    const repo = (repos.items ?? []).find((r: { name: string }) => r.name === "nodesource");
    if (repo) {
      const agent = agentOf(aliceDev);
      await agent.poll();
      await agent.report(agentReport({ aptRepositories: [repo.id] }));
      const removal = await owner.ok(
        "POST",
        `/api/v1/organisation/apt-repositories/${repo.id}/remove`,
        { reason: "no longer needed" },
      );
      if (removal.approvalId ?? removal.id) await approve(removal.approvalId ?? removal.id);
      await agent.report(agentReport({ aptRepositories: [] }));
    }
  });

  // A request an approver turns down.
  await step("rejected request", async () => {
    const res = await bob.client.ok("POST", `/api/v1/machines/${bobDev.id}/packages/john/actions`, {
      op: "install",
      reason: "password audit",
    });
    await carol.client.ok("POST", `/api/v1/approvals/${res.approval.id}/decide`, {
      decision: "rejected",
      reason: "not on a dev box",
    });
  });

  // A device whose provisioning failed: state `error`, with its `last_error`.
  await step("failed provisioning", () =>
    owner.ok("POST", "/api/v1/machines", {
      name: "broken-box",
      provider: "fake",
      sizeSku: "Standard_D2s_v5",
      image: "cloudable/dev-force-create-failure",
      ownerPersonId: ownerRow.id,
    }),
  );

  // Compliance: an evaluation stores finding state; an admin overrides one control.
  // Carol's device went quiet three days ago, so `machines-reporting` stores a finding.
  await sql`update machines set last_verified_at = now() - interval '3 days' where id = ${carolDev.id}`;
  await step("compliance findings", () => owner.ok("GET", "/api/v1/compliance/findings"));
  await step("notifications", async () => {
    const list = await alice.client.ok("GET", "/api/v1/notifications");
    const ids = (list.items ?? []).map((n: { id: string }) => n.id);
    if (ids.length > 0) await alice.client.ok("POST", "/api/v1/notifications/read", { ids });
  });

  // --- Org B: a second org, inserted the way `bootstrapDefaultAdmin` inserts one --------
  const orgB = await sqlOrg(sql, "Second Org", "owner@b.example");
  const ownerB = new ApiClient(baseUrl, cliToken(orgB.ownerId));
  ownerTokens[orgB.orgId] = ownerB.token;
  await ownerB.ok("POST", "/api/v1/integrations", {
    kind: "cloud",
    provider: "fake",
    identifier: "fake-cloud",
    config: {},
  });
  const hana = await ownerB.ok("POST", "/api/v1/people", {
    email: "hana@b.example",
    role: "member",
  });
  const hanaClient = new ApiClient(baseUrl, cliToken(hana.id));
  const created = await ownerB.ok("POST", "/api/v1/machines", {
    name: "hana-dev",
    provider: "fake",
    sizeSku: "Standard_D2s_v5",
    image: "ubuntu-24.04",
    ownerPersonId: hana.id,
  });
  const hanaDev = {
    id: created.id,
    orgId: orgB.orgId,
    name: "hana-dev",
    joinToken: joinToken(orgB.orgId, created.id),
  };
  devices.push(hanaDev);
  {
    const agent = new AgentClient(baseUrl, hanaDev.joinToken);
    await agent.attest();
    await agent.poll();
    await agent.report(agentReport());
    await agent.report(agentReport({ openPorts: [22, 3000] }));
  }
  await step("org B session", async () => {
    const session = await hanaClient.ok("POST", "/api/v1/access/sessions", {
      targetMachineId: hanaDev.id,
      method: "terminal",
    });
    await hanaClient.ok("POST", "/api/v1/access/sessions/end", { sessionId: session.sessionId });
  });
  // An attest with a token for a device that does not exist.
  await new AgentClient(baseUrl, joinToken(orgB.orgId, crypto.randomUUID())).attest();

  // --- Org C: people only. No event names a device, so 0038 must leave it untouched. ----
  const orgC = await sqlOrg(sql, "People Only Org", "owner@c.example");
  const ownerC = new ApiClient(baseUrl, cliToken(orgC.ownerId));
  ownerTokens[orgC.orgId] = ownerC.token;
  await ownerC.ok("POST", "/api/v1/people", { email: "ivan@c.example", role: "member" });

  // --- The archived device, as it looks in production: an Azure VM ----------------------
  // The fake provider has no region or ARM id. Production's devices are Azure VMs, so the
  // archived one (no daemon touches it) gets the Azure shape, to carry real values into
  // `cloud_devices`.
  await sql`
    update machines set provider = 'azure', region = 'swedencentral',
      external_resource_id = ${`/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/cloudable-machines/providers/Microsoft.Compute/virtualMachines/cloudable-${worker.id}`}
    where id = ${worker.id}`;
  // Its archive snapshot expired: `archived_expired`, as the expiry sweep leaves it.
  await sql`update machines set state = 'archived_expired' where id = ${daveDev.id}`;
  await sql`update snapshots set expired_at = now() where machine_id = ${daveDev.id}`;
  synthesized.push({
    orgId: orgA,
    machineId: daveDev.id,
    type: "snapshot.expired",
    payload: { createdAt: new Date().toISOString(), retentionDays: 45, deletedDiskExternalIds: [] },
  });

  // --- Events 0038 rewrites in special ways, with the exact shapes the old code wrote ------
  synthesized.push(
    // Session end codes the control plane wrote, and one free-text reason that must stay.
    {
      orgId: orgA,
      machineId: bobDev.id,
      type: "access.session_ended",
      payload: { durationSeconds: 61, reason: "machine_stopped" },
    },
    {
      orgId: orgA,
      machineId: bobDev.id,
      type: "access.session_ended",
      payload: { durationSeconds: 5, reason: "machine_restarted" },
    },
    {
      orgId: orgA,
      machineId: bobDev.id,
      type: "access.session_ended",
      payload: { durationSeconds: 9, reason: "the machine went away" },
    },
    {
      orgId: orgA,
      machineId: idle.id,
      type: "access.session_denied",
      payload: { reason: "machine_not_running", method: "terminal" },
    },
    {
      orgId: orgB.orgId,
      machineId: null,
      type: "agent.attestation_failed",
      payload: { method: "join_token", reason: "unknown_machine" },
    },
    {
      orgId: orgB.orgId,
      machineId: hanaDev.id,
      type: "agent.attestation_failed",
      payload: { method: "managed_identity", reason: "wrong_machine" },
    },
    // A setting change at device level, and the resize approval mode as an org setting.
    {
      orgId: orgA,
      machineId: null,
      type: "org.setting_changed",
      actorType: "person",
      actorId: ownerRow.id,
      payload: {
        key: "approval_mode:machine_resize",
        previous: "single",
        current: "dual",
        level: "org",
      },
    },
    {
      orgId: orgA,
      machineId: bobDev.id,
      type: "machine.setting_changed",
      actorType: "person",
      actorId: ownerRow.id,
      payload: {
        key: "machine.accessMethodsEnabled",
        previous: null,
        current: { webTerminal: true, ssh: false, files: true, snapshotInspect: true },
        overridesLevel: "machine",
      },
    },
    // Nested keys are user data: `changes.machineId` here must stay as it is.
    {
      orgId: orgA,
      machineId: aliceDev.id,
      type: "machine.reconciled",
      payload: { changes: { machineId: aliceDev.id, removed: ["nmap"] } },
    },
    // A device whose name says machine: names are free text and stay.
    {
      orgId: orgA,
      machineId: aliceDev.id,
      type: "machine.reimaged",
      payload: { previousImage: "ubuntu-22.04", currentImage: "ubuntu-24.04" },
    },
  );

  // --- Every old event type at least once ----------------------------------------------
  // What the API did not produce on this rig is written with SQL, payloads in the old
  // catalogue's shapes (`packages/events/src/domains/*.ts` at the old commit).
  const now = new Date().toISOString();
  const fill: Record<string, Omit<OldEvent, "type">> = {
    "access.elevation_requested": {
      orgId: orgA,
      machineId: carolDev.id,
      payload: {
        level: "file_recovery",
        reason: "restore a deleted file",
        approvalId: crypto.randomUUID(),
      },
    },
    "access.elevation_granted": {
      orgId: orgA,
      machineId: carolDev.id,
      payload: { level: "file_recovery", expiresAt: now, approvalId: crypto.randomUUID() },
    },
    "access.elevation_expired": {
      orgId: orgA,
      machineId: carolDev.id,
      payload: { level: "file_recovery" },
    },
    "agent.attestation_failed": {
      orgId: orgA,
      machineId: null,
      payload: { method: "join_token", reason: "invalid_signature" },
    },
    "approval.denied": {
      orgId: orgA,
      machineId: bobDev.id,
      payload: {
        approverIds: [carol.id],
        actionType: "package_install",
        reason: "not on a dev box",
      },
    },
    "approval.expired": {
      orgId: orgA,
      machineId: aliceDev.id,
      payload: { actionType: "machine_resize" },
    },
    "cloud.credential_federated": {
      orgId: orgA,
      machineId: null,
      payload: {
        subject: "system:serviceaccount:cloudable",
        subscriptionId: "00000000-0000-0000-0000-000000000000",
      },
    },
    "cloud.credential_rejected": {
      orgId: orgA,
      machineId: null,
      payload: { subject: "system:serviceaccount:other", reason: "audience mismatch" },
    },
    "cloud.resource_created": {
      orgId: orgA,
      machineId: worker.id,
      payload: { kind: "virtual_machine", resourceId: `cloudable-${worker.id}` },
    },
    "cloud.resource_deleted": {
      orgId: orgA,
      machineId: worker.id,
      payload: { kind: "virtual_machine", resourceId: `cloudable-${worker.id}` },
    },
    "machine.drift_detected": {
      orgId: orgA,
      machineId: aliceDev.id,
      payload: { undeclaredPackages: ["nmap"], undeclaredPorts: [8080], undeclaredAptSources: [] },
    },
    "machine.drift_resolved": {
      orgId: orgA,
      machineId: aliceDev.id,
      payload: { removed: ["nmap"], approvalId: null, removedAptSources: [] },
    },
    "machine.first_seen": {
      orgId: orgA,
      machineId: aliceDev.id,
      payload: { agentVersion: "6bd4e78" },
    },
    "machine.provisioned": {
      orgId: orgA,
      machineId: aliceDev.id,
      payload: { cloudResourceId: `fake-${aliceDev.id}` },
    },
    "machine.provisioning_failed": {
      orgId: orgA,
      machineId: null,
      payload: { error: "simulated create failure", stage: "create" },
    },
    "machine.resize_failed": {
      orgId: orgA,
      machineId: aliceDev.id,
      payload: {
        fromSize: "Standard_D4s_v5",
        toSize: "Standard_D8s_v5",
        approvalId: crypto.randomUUID(),
        reason: "SkuNotAvailable",
      },
    },
    "machine.start_failed": {
      orgId: orgA,
      machineId: bobDev.id,
      payload: { reason: "provider_error" },
    },
    "machine.stop_failed": {
      orgId: orgA,
      machineId: bobDev.id,
      payload: { reason: "provider_error" },
    },
    "org.apt_repository_removed": {
      orgId: orgA,
      machineId: null,
      payload: {
        repositoryId: crypto.randomUUID(),
        name: "nodesource",
        fingerprint: "6F71F525282841EEDAF851B42F59B5F99B1BE0B4",
        approvalId: crypto.randomUUID(),
      },
    },
    "org.created": { orgId: orgB.orgId, machineId: null, payload: { name: "Second Org" } },
    "org.events_expired": {
      orgId: orgA,
      machineId: null,
      payload: { cutoff: now, retentionDays: 400, deletedCount: 0 },
    },
    "org.integration_removed": {
      orgId: orgA,
      machineId: null,
      payload: { kind: "cloud", identifier: "local-docker" },
    },
    "org.integration_connected": {
      orgId: orgA,
      machineId: null,
      payload: { kind: "cloud", identifier: "fake-cloud" },
    },
    // Below: types the API calls above produce. Kept so the seed still covers them when a
    // step was refused (each refusal is listed in `skipped`).
    "machine.package_action_failed": {
      orgId: orgA,
      machineId: carolDev.id,
      payload: {
        actionId: crypto.randomUUID(),
        packageName: "ripgrep",
        op: "install",
        reason: "E: Unable to locate package",
        expired: false,
      },
    },
    "machine.package_action_completed": {
      orgId: orgA,
      machineId: aliceDev.id,
      payload: {
        actionId: crypto.randomUUID(),
        packageName: "tree",
        op: "install",
        installedVersion: "2.1.1-2",
      },
    },
    "machine.package_action_requested": {
      orgId: orgA,
      machineId: aliceDev.id,
      payload: {
        actionId: crypto.randomUUID(),
        packageName: "tree",
        op: "install",
        versionPin: null,
        trigger: "person",
      },
    },
    "machine.resized": {
      orgId: orgA,
      machineId: aliceDev.id,
      payload: {
        fromSize: "Standard_D2s_v5",
        toSize: "Standard_D4s_v5",
        approvalId: crypto.randomUUID(),
      },
    },
    "machine.archived": {
      orgId: orgA,
      machineId: worker.id,
      payload: { snapshotId: crypto.randomUUID(), retentionExpiresAt: now },
    },
    "machine.offboarded": {
      orgId: orgA,
      machineId: daveDev.id,
      payload: { previousOwnerId: dave.id, approvalId: crypto.randomUUID() },
    },
    "machine.owner_cleared": {
      orgId: orgA,
      machineId: daveDev.id,
      payload: { previousPersonId: dave.id },
    },
    "machine.profile_assigned": {
      orgId: orgA,
      machineId: bobDev.id,
      payload: { profileId: null, previousProfileId: null },
    },
    "machine.stopped": { orgId: orgA, machineId: bobDev.id, payload: { initiator: "user" } },
    "machine.started": { orgId: orgA, machineId: bobDev.id, payload: {} },
    "machine.state_reported": {
      orgId: orgA,
      machineId: bobDev.id,
      payload: { changes: { openPorts: [22, 8080] } },
    },
    "machine.agent_update": {
      orgId: orgA,
      machineId: bobDev.id,
      payload: {
        releaseId: "rel-7a44aa5",
        oldVersion: "6bd4e78",
        newVersion: "7a44aa5",
        status: "succeeded",
        installedVersion: "7a44aa5",
        desiredVersion: "7a44aa5",
        detail: null,
      },
    },
    "machine.apt_repository_configured": {
      orgId: orgA,
      machineId: aliceDev.id,
      payload: { repositoryId: crypto.randomUUID() },
    },
    "machine.apt_repository_removed": {
      orgId: orgA,
      machineId: aliceDev.id,
      payload: { repositoryId: crypto.randomUUID() },
    },
    "machine.setting_changed": {
      orgId: orgA,
      machineId: bobDev.id,
      payload: {
        key: "machine.persistentPaths",
        previous: null,
        current: ["/home"],
        overridesLevel: "org",
      },
    },
    "machine.vulnerability_scan_completed": {
      orgId: orgA,
      machineId: aliceDev.id,
      payload: {
        scanId: crypto.randomUUID(),
        scanner: "trivy",
        scannerVersion: "0.58.1",
        dbBuiltAt: null,
        counts: { critical: 1, high: 0, medium: 1, low: 0, unknown: 0 },
        newFindings: 2,
        resolvedFindings: 0,
        truncated: false,
        newCriticalAndHigh: ["CVE-2024-6387"],
      },
    },
    "machine.vulnerability_scan_failed": {
      orgId: orgA,
      machineId: daveDev.id,
      payload: {
        scanId: crypto.randomUUID(),
        scanner: "trivy",
        scannerVersion: "0.58.1",
        reason: "db_unavailable",
      },
    },
    "access.certificate_issued": {
      orgId: orgA,
      machineId: null,
      payload: { principal: "cloudable", expiresAt: now, machineScope: "all" },
    },
    "access.certificate_revoked": {
      orgId: orgA,
      machineId: null,
      payload: { certificateId: crypto.randomUUID(), reason: "laptop lost" },
    },
    "access.session_started": {
      orgId: orgA,
      machineId: aliceDev.id,
      payload: { method: "terminal", osUser: "cloudable" },
    },
    "access.session_denied": {
      orgId: orgA,
      machineId: aliceDev.id,
      payload: { reason: "not_owner", method: "terminal" },
    },
    "approval.requested": {
      orgId: orgA,
      machineId: aliceDev.id,
      payload: {
        actionType: "machine_resize",
        actionRef: crypto.randomUUID(),
        reason: "builds are slow",
        mode: "dual",
      },
    },
    "approval.granted": {
      orgId: orgA,
      machineId: aliceDev.id,
      payload: { approverIds: [carol.id, gina.id], actionType: "machine_resize" },
    },
    "org.apt_repository_added": {
      orgId: orgA,
      machineId: null,
      payload: {
        repositoryId: crypto.randomUUID(),
        name: "nodesource",
        url: "https://deb.nodesource.com/node_20.x",
        suite: "nodistro",
        components: ["main"],
        fingerprint: "6F71F525282841EEDAF851B42F59B5F99B1BE0B4",
        approvalId: crypto.randomUUID(),
      },
    },
    "snapshot.created": {
      orgId: orgA,
      machineId: worker.id,
      payload: { trigger: "manual", region: null, sizeBytes: 0, scope: "full" },
    },
    "snapshot.legal_hold_set": {
      orgId: orgA,
      machineId: worker.id,
      payload: { reason: "litigation hold" },
    },
    "snapshot.legal_hold_cleared": {
      orgId: orgA,
      machineId: worker.id,
      payload: { reason: "hold lifted" },
    },
    "snapshot.data_missing": {
      orgId: orgA,
      machineId: worker.id,
      payload: { missingDiskExternalIds: ["disk-1"], recordedDiskCount: 2, expiresAt: now },
    },
  };
  for (const type of ["granted", "denied", "revalidated", "local_change_refused", "activation"]) {
    fill[`idp_roles.${type}`] = {
      orgId: orgA,
      machineId: null,
      actorType: "idp",
      actorId: "entra",
      payload: {
        service: "cloudable",
        actor: "entra",
        subject: alice.id,
        source: "saml",
        previousGrants: [],
        newGrants: ["member"],
        reason: "role claim",
      },
    };
  }
  const [present] = await sql<{ types: string[] }[]>`
    select coalesce(array_agg(distinct type), '{}') as types from events`;
  const have = new Set([...(present?.types ?? []), ...synthesized.map((e) => e.type)]);
  const synthesizedTypes: string[] = [];
  for (const type of OLD_EVENT_TYPES) {
    if (have.has(type)) continue;
    const event = fill[type];
    if (!event) {
      throw new Error(
        `no API call or SQL fill for old event type ${type}; skipped steps: ${skipped.join("\n")}`,
      );
    }
    synthesized.push({ ...event, type });
    synthesizedTypes.push(type);
  }
  await insertOldEvents(sql, synthesized);

  return {
    orgIds: [orgA, orgB.orgId, orgC.orgId],
    ownerTokens,
    devices,
    synthesizedTypes,
    skipped,
  };
}

/** An org and its owner, inserted the way the old `bootstrapDefaultAdmin` inserts them. */
async function sqlOrg(sql: postgres.Sql, name: string, ownerEmail: string) {
  const [org] = await sql<{ id: string }[]>`insert into orgs (name) values (${name}) returning id`;
  if (!org) throw new Error("no org");
  const [owner] = await sql<{ id: string }[]>`
    insert into people (org_id, email, source, active, role)
    values (${org.id}, ${ownerEmail}, 'manual', true, 'owner') returning id`;
  if (!owner) throw new Error("no owner");
  return { orgId: org.id, ownerId: owner.id };
}

/** The old catalogue, from `packages/events` at the old commit (its snapshot test). */
export const OLD_EVENT_TYPES = [
  "access.certificate_issued",
  "access.certificate_revoked",
  "access.elevation_expired",
  "access.elevation_granted",
  "access.elevation_requested",
  "access.session_denied",
  "access.session_ended",
  "access.session_started",
  "agent.attestation_failed",
  "agent.attested",
  "approval.denied",
  "approval.expired",
  "approval.granted",
  "approval.requested",
  "cloud.credential_federated",
  "cloud.credential_rejected",
  "cloud.resource_created",
  "cloud.resource_deleted",
  "idp_roles.activation",
  "idp_roles.denied",
  "idp_roles.granted",
  "idp_roles.local_change_refused",
  "idp_roles.revalidated",
  "machine.agent_update",
  "machine.apt_repository_configured",
  "machine.apt_repository_removed",
  "machine.archived",
  "machine.created",
  "machine.drift_detected",
  "machine.drift_resolved",
  "machine.first_seen",
  "machine.offboarded",
  "machine.owner_assigned",
  "machine.owner_cleared",
  "machine.package_action_completed",
  "machine.package_action_failed",
  "machine.package_action_requested",
  "machine.profile_assigned",
  "machine.provisioned",
  "machine.provisioning_failed",
  "machine.reconciled",
  "machine.reimaged",
  "machine.resize_failed",
  "machine.resized",
  "machine.scanner_installed",
  "machine.setting_changed",
  "machine.start_failed",
  "machine.started",
  "machine.state_reported",
  "machine.stop_failed",
  "machine.stopped",
  "machine.vulnerability_scan_completed",
  "machine.vulnerability_scan_failed",
  "org.apt_repository_added",
  "org.apt_repository_removed",
  "org.created",
  "org.events_expired",
  "org.integration_connected",
  "org.integration_removed",
  "org.setting_changed",
  "person.activated",
  "person.added",
  "person.approver_changed",
  "person.deactivated",
  "person.email_changed",
  "person.role_changed",
  "profile.archived",
  "profile.base_changed",
  "profile.created",
  "profile.setting_changed",
  "profile.updated",
  "snapshot.created",
  "snapshot.data_missing",
  "snapshot.expired",
  "snapshot.legal_hold_cleared",
  "snapshot.legal_hold_set",
  "snapshot.restored",
] as const;
