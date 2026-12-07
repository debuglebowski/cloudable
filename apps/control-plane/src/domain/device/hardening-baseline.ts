import { devices } from "@cloudable/schema";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import type { Context } from "effect";
import type { Db } from "../../db/layer";

/**
 * Stores the baseline label a device's agent reported from its own stamp file.
 *
 * Written on every report, null included: the label is whatever the device says right
 * now, so a stamp that has gone reads as "none" instead of lingering as the last thing
 * the device claimed. A failure is logged and swallowed, because the rest of what the
 * agent reported still has to be stored.
 */
export const recordHardeningBaseline = (
  db: Context.Tag.Service<typeof Db>,
  deviceId: string,
  baseline: string | undefined,
): Effect.Effect<void> =>
  Effect.tryPromise({
    try: () =>
      db
        .update(devices)
        .set({ hardeningBaseline: baseline ?? null })
        .where(eq(devices.id, deviceId)),
    catch: (cause) => new Error(`hardening baseline update failed: ${String(cause)}`),
  }).pipe(
    Effect.asVoid,
    Effect.catchAll((error) =>
      Effect.logWarning(`report: failed to store hardening baseline: ${error.message}`),
    ),
  );
