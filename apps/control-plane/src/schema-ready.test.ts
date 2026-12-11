import { expect, test } from "bun:test";
import { Effect, Fiber } from "effect";
import { afterSchemaReady, markSchemaReady } from "./schema-ready";

test("a daemon wrapped in afterSchemaReady starts only after migrations are done", async () => {
  let started = false;
  const fiber = Effect.runFork(
    afterSchemaReady(
      Effect.sync(() => {
        started = true;
      }),
    ),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(started).toBe(false);

  markSchemaReady();
  await Effect.runPromise(Fiber.join(fiber));
  expect(started).toBe(true);
});
