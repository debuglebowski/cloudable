// ---------------------------------------------------------------------------
// Wire names deployed agents and tunnel daemons depend on. They kept the old word "machine"
// in the 2026-12 rename (docs/spec.md, "Machine becomes device"). A future rename must fail
// here, loudly, not ship and strand every device in the field.
//
// Pinned elsewhere, not repeated here:
// - the agent bearer token body key `machineId`: `services/attestation/AgentSessionToken.test.ts`
// - the attach reason `wrong_machine`: `apps/tunnel-daemon/src/session-manager.test.ts`
//
// The end-to-end proof, old binaries against this control plane, is
// `test/agent-compat.integration-check.ts`.
// ---------------------------------------------------------------------------
import { afterEach, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { AttestSuccess } from "./http/routes/agent-protocol";
import { LocalSignerLive } from "./services/Signer.local";
import { joinTokenAttestation } from "./services/attestation/JoinTokenAttestation";
import { mintSessionToken } from "./tunnel/session-token";

const decodeSegment = (segment: string | undefined): Record<string, unknown> =>
  JSON.parse(Buffer.from(segment ?? "", "base64url").toString("utf8"));

describe("kept wire names", () => {
  const savedSecret = process.env.JOIN_TOKEN_SECRET;
  afterEach(() => {
    if (savedSecret === undefined) Reflect.deleteProperty(process.env, "JOIN_TOKEN_SECRET");
    else process.env.JOIN_TOKEN_SECRET = savedSecret;
  });

  test("the attest response carries machineId, which deployed agents read", () => {
    expect(Object.keys(AttestSuccess.fields)).toContain("machineId");
    expect(Object.keys(AttestSuccess.fields)).not.toContain("deviceId");
  });

  test("a join token minted before the rename still verifies", async () => {
    // Literal, made the way the pre-rename control plane made them: payload key `machineId`,
    // HMAC-SHA256 over `jt.<payload>` with JOIN_TOKEN_SECRET.
    process.env.JOIN_TOKEN_SECRET = "kept-wire-names";
    const issuedBeforeRename =
      "jt.eyJwdXJwb3NlIjoianQiLCJvcmdJZCI6Im9yZy0xIiwibWFjaGluZUlkIjoiZGV2aWNlLTEiLCJpYXQiOjE3NjQ1NDcyMDAwMDB9.7y_AyEJe8Pf4wbGkBpFIwvVsrPlhlUHWvIBIaOxWp_Y";
    const identity = await Effect.runPromise(
      joinTokenAttestation.verifyCredential(issuedBeforeRename),
    );
    expect(identity).toEqual({ orgId: "org-1", deviceId: "device-1" });
  });

  test("a join token minted now keeps the payload key machineId", async () => {
    process.env.JOIN_TOKEN_SECRET = "kept-wire-names";
    const token = await Effect.runPromise(
      joinTokenAttestation.issueCredential({ orgId: "org-1", deviceId: "device-1" }),
    );
    const payload = decodeSegment(token.split(".")[1]);
    expect(payload.machineId).toBe("device-1");
    expect(payload.deviceId).toBeUndefined();
  });

  test("a session token's claims keep targetMachineId, which deployed tunnel daemons check", async () => {
    const minted = await Effect.runPromise(
      Effect.provide(
        mintSessionToken({
          idpIdentity: "person@example.com",
          targetDeviceId: "device-1",
          targetOsUser: "cloudable",
          method: "terminal",
        }),
        LocalSignerLive,
      ),
    );
    const claims = decodeSegment(minted.token.split(".")[0]);
    expect(claims.targetMachineId).toBe("device-1");
    expect(claims.targetDeviceId).toBeUndefined();
  });
});
