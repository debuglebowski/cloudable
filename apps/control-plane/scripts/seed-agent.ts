#!/usr/bin/env bun
import * as schema from "@cloudable/schema";
import { drizzle } from "drizzle-orm/postgres-js";
/**
 * Dev-only helper: seeds one org + one device row and mints a join token
 * for it, so a real agent has something to attest against locally (see
 * docs/agents.md's E2E walkthrough). No unit in this build creates
 * `devices` rows yet — provisioning is out of this unit's scope — so this
 * script stands in for that step for local testing only. Not wired into
 * any production path.
 *
 * Usage: bun run apps/control-plane/scripts/seed-agent.ts
 */
import { Effect } from "effect";
import postgres from "postgres";
import { config } from "../src/config";
import { AttestationMethodTag } from "../src/services/attestation/AttestationMethod";
import { JoinTokenAttestationLive } from "../src/services/attestation/JoinTokenAttestation";

const sql = postgres(config.databaseUrl);
const db = drizzle(sql, { schema });

const [org] = await db.insert(schema.orgs).values({ name: "dev-seed-org" }).returning();
if (!org) throw new Error("failed to insert seed org");

const [device] = await db
  .insert(schema.devices)
  .values({
    orgId: org.id,
    name: "dev-seed-device",
    kind: "cloud",
  })
  .returning();
if (!device) throw new Error("failed to insert seed device");
await db.insert(schema.cloudDevices).values({
  deviceId: device.id,
  provider: "fake",
  region: null,
  sizeSku: "dev",
  image: "dev",
});

const token = await Effect.runPromise(
  Effect.gen(function* () {
    const attestation = yield* AttestationMethodTag;
    return yield* attestation.issueCredential({ orgId: org.id, deviceId: device.id });
  }).pipe(Effect.provide(JoinTokenAttestationLive)),
);

console.log(`orgId=${org.id}`);
console.log(`deviceId=${device.id}`);
console.log(`MACHINE_TOKEN=${token}`);

await sql.end();
