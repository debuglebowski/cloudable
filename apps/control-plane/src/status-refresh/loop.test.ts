import { describe, expect, test } from "bun:test";
import { Effect, Fiber, Ref } from "effect";
import type { DeviceStatus } from "../services/ProvisioningService";
import { makeFakeProvisioningServiceLive } from "../services/ProvisioningService.fake";
import { refreshAllOnce, runStatusRefreshLoop } from "./loop";
import type { DesiredDeviceState } from "./types";

const deviceA: DesiredDeviceState = {
  deviceId: "m-a",
  orgId: "org-1",
  provider: "fake",
  region: "eastus",
  sizeSku: "Standard_B2s",
  lifecycle: "live",
};

const deviceB: DesiredDeviceState = {
  deviceId: "m-b",
  orgId: "org-1",
  provider: "fake",
  region: "eastus",
  sizeSku: "Standard_B2s",
  lifecycle: "live",
};

describe("refreshAllOnce", () => {
  test("reconciles every device in one pass", async () => {
    const layer = makeFakeProvisioningServiceLive();

    const program = Effect.gen(function* () {
      const results = yield* Ref.make<string[]>([]);
      const errors = yield* Ref.make<string[]>([]);

      yield* refreshAllOnce({
        listDevices: Effect.succeed([
          { desired: deviceA, lastKnown: null },
          { desired: deviceB, lastKnown: null },
        ]),
        interval: "1 second",
        onResult: (result) =>
          Ref.update(results, (xs) => [...xs, `${result.deviceId}:${result.action.kind}`]),
        onError: (deviceId) => Ref.update(errors, (xs) => [...xs, deviceId]),
      });

      return { results: yield* Ref.get(results), errors: yield* Ref.get(errors) };
    });

    const { results, errors } = await Effect.runPromise(Effect.provide(program, layer));

    expect(results.sort()).toEqual(["m-a:created", "m-b:created"]);
    expect(errors).toEqual([]);
  });

  test("one device's failure doesn't block the rest of the pass", async () => {
    const layer = makeFakeProvisioningServiceLive();
    // Desired "live" but last-known "archived" makes reconcile-device refuse
    // to silently revive it (see reconcile-device.test.ts) — a convenient,
    // already-covered way to exercise a per-device failure here.
    const archivedButDesiredLive: DeviceStatus = {
      deviceId: "m-broken",
      state: "archived",
      externalId: null,
    };

    const program = Effect.gen(function* () {
      const results = yield* Ref.make<string[]>([]);
      const errors = yield* Ref.make<string[]>([]);

      yield* refreshAllOnce({
        listDevices: Effect.succeed([
          { desired: deviceA, lastKnown: null },
          { desired: { ...deviceB, deviceId: "m-broken" }, lastKnown: archivedButDesiredLive },
        ]),
        interval: "1 second",
        onResult: (result) => Ref.update(results, (xs) => [...xs, result.deviceId]),
        onError: (deviceId) => Ref.update(errors, (xs) => [...xs, deviceId]),
      });

      return { results: yield* Ref.get(results), errors: yield* Ref.get(errors) };
    });

    const { results, errors } = await Effect.runPromise(Effect.provide(program, layer));

    expect(results).toEqual(["m-a"]);
    expect(errors).toEqual(["m-broken"]);
  });
});

describe("runStatusRefreshLoop", () => {
  test("repeats reconcile passes on the given interval until interrupted", async () => {
    const layer = makeFakeProvisioningServiceLive();

    const program = Effect.gen(function* () {
      const passes = yield* Ref.make(0);

      const loop = runStatusRefreshLoop({
        listDevices: Ref.update(passes, (n) => n + 1).pipe(
          Effect.as([{ desired: deviceA, lastKnown: null }]),
        ),
        interval: "5 millis",
      });

      const fiber = yield* Effect.fork(loop);
      yield* Effect.sleep("60 millis");
      yield* Fiber.interrupt(fiber);

      return yield* Ref.get(passes);
    });

    const passCount = await Effect.runPromise(Effect.provide(program, layer));

    // At >10x the interval, several passes must have run — this is the
    // "it's an actually-repeating Schedule" assertion, not a precise count.
    expect(passCount).toBeGreaterThanOrEqual(2);
  });
});
