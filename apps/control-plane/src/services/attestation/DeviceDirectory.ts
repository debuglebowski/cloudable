import { cloudDevices, devices } from "@cloudable/schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Db } from "../../db/layer";

export interface DeviceRecord {
  readonly id: string;
  readonly orgId: string;
  readonly state: string;
  /** `cloud` or `physical`. Optional so a record built by hand stays valid; absent reads as cloud. */
  readonly kind?: "cloud" | "physical";
  readonly lastVerifiedAt: Date | null;
  /** The scanner and version the agent last reported. Optional so a record built by hand stays valid. */
  readonly scanner?: string | null;
  readonly scannerVersion?: string | null;
  /** The other scan tools the agent last reported (cargo-auditable, vulnix). */
  readonly scanTools?: ReadonlyArray<{ name: string; version: string }> | null;
}

/**
 * Thin read/write wrapper around the `devices` table for the
 * agent-protocol handlers (`../../http/handlers/agent-protocol.ts`).
 * Exists so those handlers depend on a small domain service instead of the
 * raw `Db` tag directly — matching `EventBus`'s shape: `Db` is consumed
 * internally and never re-exposed, so `apps/control-plane/src/layers.ts`
 * only has to wire this `.Default` alongside `EventBus.Default`, rather
 * than threading `Db` itself through every consumer of `buildAppLive`'s
 * merged layer (which doesn't expose it — see this unit's PR description).
 *
 * Any lookup/update failure here is treated as an infra fault (`Effect.orDie`,
 * a defect rather than a typed error) — a database being unreachable isn't
 * a client-facing "this credential/session is invalid" outcome, so it
 * isn't declared on the `agent-protocol` `HttpApiEndpoint`s and instead
 * falls through to the framework's default error response.
 */
export class DeviceDirectory extends Effect.Service<DeviceDirectory>()("DeviceDirectory", {
  effect: Effect.gen(function* () {
    const db = yield* Db;

    const findById = (deviceId: string): Effect.Effect<DeviceRecord | undefined> =>
      Effect.tryPromise({
        try: () => db.select().from(devices).where(eq(devices.id, deviceId)).limit(1),
        catch: (cause) => new Error(`device lookup failed: ${String(cause)}`),
      }).pipe(
        Effect.map((rows) => rows[0]),
        Effect.orDie,
      );

    // A successful check-in is the strongest liveness signal this control plane has —
    // direct proof the OS booted, cloud-init ran, and the agent is attesting. It
    // self-heals `state`, promoting `"provisioning"` (the normal case: nothing has
    // marked this device "running" yet, see `reconcile/persist-result.ts`'s own
    // doc comment on why nothing did before this) and correcting a stale `"error"`
    // (a reconcile pass can land in the narrow window before Azure's hypervisor
    // reports the VM as powered on — see that same file's grace-period comment; this
    // is the backstop for the rare case that window still produced a false "error").
    // Keyed on the row's *current* `state`, not "is this the first check-in ever" —
    // so any later successful check-in can still correct an earlier mistake, not
    // just the first one. Deliberately excludes every archived/stopped state: a
    // check-in must never revive an archived row's displayed state. One statement,
    // not a read-then-write — same conditional-`CASE` idiom
    // `CloudCatalogService.ts`'s `upsertEntries` and `persist-result.ts` already use,
    // so there's no race between checking the current state and acting on it.
    const markVerified = (deviceId: string, at: Date): Effect.Effect<void> =>
      Effect.tryPromise({
        try: () =>
          db.transaction(async (tx) => {
            // The error the state is about to stop showing goes with it. First, while
            // `state` still says which case this is. A device that is not a cloud VM has
            // no row here, and this does nothing.
            await tx
              .update(cloudDevices)
              .set({ lastError: null })
              .where(
                inArray(
                  cloudDevices.deviceId,
                  tx
                    .select({ id: devices.id })
                    .from(devices)
                    .where(
                      and(
                        eq(devices.id, deviceId),
                        inArray(devices.state, ["provisioning", "error"]),
                      ),
                    ),
                ),
              );
            await tx
              .update(devices)
              .set({
                lastVerifiedAt: at,
                state: sql`CASE WHEN ${devices.state} IN ('provisioning', 'error') THEN 'running' ELSE ${devices.state} END`,
              })
              .where(eq(devices.id, deviceId));
          }),
        catch: (cause) => new Error(`device update failed: ${String(cause)}`),
      }).pipe(Effect.asVoid, Effect.orDie);

    /**
     * Stores the device's own measurement of its persistent volume. Cloud only: the
     * measurement lives in `cloud_devices`, and a device without a row there drops it.
     *
     * Separate from `markVerified` so that one keeps doing the single thing it does.
     * Deliberately unconditional on device state, unlike `markVerified`: a measurement
     * is an observation, not a liveness claim, and recording one can never revive an
     * archived row's displayed state the way a state change could.
     */
    const recordVolumeUsage = (
      deviceId: string,
      usage: {
        readonly persistent?:
          | { readonly usedBytes: number; readonly totalBytes: number }
          | undefined;
        readonly root?: { readonly usedBytes: number; readonly totalBytes: number } | undefined;
      },
      at: Date,
    ): Effect.Effect<void> =>
      Effect.tryPromise({
        try: () =>
          db
            .update(cloudDevices)
            .set({ volumeUsage: { ...usage, at: at.toISOString() } })
            .where(eq(cloudDevices.deviceId, deviceId)),
        catch: (cause) => new Error(`volume usage update failed: ${String(cause)}`),
      }).pipe(Effect.asVoid, Effect.orDie);

    return { findById, markVerified, recordVolumeUsage } as const;
  }),
}) {}
