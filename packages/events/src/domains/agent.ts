import type { EventEnvelope } from "../envelope";

/**
 * Agent events: attestation of the control agent running on a device.
 *
 * The agent never submits audit events — it reports state, and the control
 * plane derives events/checks from that state. These two
 * events describe the agent's own attestation handshake with the control
 * plane, not device state it observed.
 */
export type AgentEvent =
  | (EventEnvelope & {
      type: "agent.attested";
      /** `enroll_token` and `device_credential` were added later; `join_token` is the legacy stateless key. */
      payload: { method: "join_token" | "managed_identity" | "enroll_token" | "device_credential" };
    })
  | (EventEnvelope & {
      type: "agent.attestation_failed";
      payload: { method: string; reason: string };
    });
