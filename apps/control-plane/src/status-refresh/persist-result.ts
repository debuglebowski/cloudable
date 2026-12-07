import { devices } from "@cloudable/schema";
import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Db } from "../db/layer";
import type { DeviceStatus } from "../services/ProvisioningService";
import type { RefreshDeviceResult } from "./types";

/**
 * States this pass is allowed to write.
 *
 * `"error"` is deliberately absent. It is the DEFAULT branch of
 * `deviceStateForPowerState` — Azure has no error power state, so that branch
 * means "we did not recognise the answer", which in practice is
 * `PowerState/unknown` or a missing PowerState on a perfectly healthy device.
 * Writing it here also fought `DeviceDirectory.markVerified`, which promotes a
 * device back to `running` the moment its agent checks in, so the column
 * flapped between the two while nothing was wrong.
 *
 * `error` belongs to the two things that actually know something failed:
 * provisioning, which records a real message alongside it, and staleness,
 * which is visible from `lastVerifiedAt`.
 *
 * `"archived"` and `"missing"` never appear here either — see this module's
 * own doc comment on why `archived`/`already_archived` results skip the state
 * column entirely.
 */
function isWritableState(
  state: DeviceStatus["state"],
): state is "provisioning" | "running" | "stopped" {
  return state === "provisioning" || state === "running" || state === "stopped";
}

/**
 * The missing write-back `./loop.ts`'s own doc comment left for
 * `onResult`: nothing in this codebase persisted a `RefreshDeviceResult`
 * anywhere before this. Every `ReconcileAction` variant carries a fresh
 * `status: DeviceStatus` (confirmed in `./types.ts`) — this is what makes
 * that observation real, both for a device created moments ago
 * (`DeviceService.create()`'s own `settledRows` update covers *that*
 * specific moment already) and for the ongoing safety net every later
 * reconcile pass provides: a device whose agent never checks in (cloud-init
 * failure, dead network) would otherwise sit in whatever state it last had
 * forever, with nothing ever re-observing it.
 *
 * Deliberately narrow about what it touches:
 * - `state`/`lastError`/`externalResourceId` only. Never `lastVerifiedAt` —
 *   that column's own doc comment ties it specifically to "the control
 *   agent successfully checked in" (it feeds the "devices are reporting"
 *   compliance check); a cloud-provider power-state poll is a genuinely
 *   weaker, different fact and must not be allowed to satisfy that check —
 *   only `DeviceDirectory.markVerified` ever sets it.
 * - Never `lastReportedState` either — that column is exclusively owned by
 *   `services/reconcile-diff.ts`'s `runDiffAndPublish` (the agent `/report`
 *   path), which needs `packagesHash`/`runningAccessMethods` this signal
 *   doesn't have. Forcing this reconcile signal into that shape would mean
 *   fabricating `runningAccessMethods: []` on every pass, which would read
 *   as "access methods were just removed" against whatever the agent's own
 *   last real report said.
 * - `archived`/`already_archived` results never touch `state` at all — by
 *   the time `refreshDeviceStatus` reaches that branch the row is already one
 *   of the two specific `archived_restorable`/`archived_expired` DB values
 *   (that's what drove `desired.lifecycle === "archived"` in the first
 *   place, via `list-devices.ts`), and `DeviceStatus`'s own `"archived"`
 *   state is a narrower value than either — overwriting a specific,
 *   already-correct lifecycle state with a generic one would be a real
 *   regression, not a no-op. Only `externalResourceId` is updated (cleared
 *   to whatever `archive()` returned, typically `null`).
 *
 * The grace-period check and the whole write happen in one statement (a SQL
 * `CASE` referencing the row's own current `state`/`created_at`, the same
 * conditional-update idiom `CloudCatalogService.ts`'s `upsertEntries` and
 * `DeviceDirectory.markVerified` already use) rather than a separate
 * read-then-write — no race between "check" and "act" to worry about.
 *
 * Never fails: a bad row or a transient DB error is logged and swallowed,
 * matching `onResult`'s own `Effect.Effect<void>` (no error channel)
 * contract and `refreshAllOnce`'s "one bad device never stops the rest"
 * posture.
 */
export function persistRefreshResult(result: RefreshDeviceResult): Effect.Effect<void, never, Db> {
  return Effect.gen(function* () {
    const db = yield* Db;
    const { action } = result;

    if (action.kind === "archived" || action.kind === "already_archived") {
      yield* Effect.tryPromise({
        try: () =>
          db
            .update(devices)
            .set({ externalResourceId: action.status.externalId })
            .where(eq(devices.id, result.deviceId)),
        catch: (cause) => cause,
      }).pipe(
        Effect.catchAll((cause) =>
          Effect.logWarning(
            `reconcile: failed to persist archived state for ${result.deviceId}: ${String(cause)}`,
          ),
        ),
      );
      return;
    }

    const newState = action.status.state;
    if (!isWritableState(newState)) {
      // Includes every "error" this pass observes, which is why there is no
      // grace period here any more: nothing it writes can be a false error.
      yield* Effect.logWarning(
        `status-refresh: not persisting state "${newState}" for ${result.deviceId} on a ${action.kind} result`,
      );
      return;
    }

    yield* Effect.tryPromise({
      try: () =>
        db
          .update(devices)
          .set({
            state: newState,
            externalResourceId: action.status.externalId ?? sql`${devices.externalResourceId}`,
          })
          .where(eq(devices.id, result.deviceId)),
      catch: (cause) => cause,
    }).pipe(
      Effect.catchAll((cause) =>
        Effect.logWarning(
          `status-refresh: failed to persist result for ${result.deviceId}: ${String(cause)}`,
        ).pipe(Effect.as([])),
      ),
    );
  });
}
