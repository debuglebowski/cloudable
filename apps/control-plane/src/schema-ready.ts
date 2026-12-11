import { Effect } from "effect";

/**
 * Resolves once `migrateOnBoot` has finished. The HTTP listener starts before migrations (see
 * `server.ts`), and so did the background daemons. On the 0038 deploy the status-refresh daemon
 * queried the renamed `devices` table 4 seconds before its migration ran, and failed once. The
 * daemons now wait for this first.
 */
let markReady: () => void = () => {};
export const schemaReady: Promise<void> = new Promise((resolve) => {
  markReady = resolve;
});

/** Called by `server.ts` after migrations succeed. */
export const markSchemaReady = (): void => markReady();

/** Runs `effect` only after the schema is migrated. */
export const afterSchemaReady = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.zipRight(
    Effect.promise(() => schemaReady),
    effect,
  );
