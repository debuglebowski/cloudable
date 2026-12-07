import { Effect, Layer, Ref } from "effect";
import {
  type CapturedDisk,
  type DeviceDescriptor,
  type DeviceStatus,
  ProvisioningError,
  type ProvisioningService,
  ProvisioningServiceTag,
  type ReimageDescriptor,
  type SnapshotReadGrant,
  type SnapshotResult,
} from "./ProvisioningService";

interface FakeDeviceEntry {
  status: DeviceStatus;
  /** Declared at `create()` time — see `DeviceDescriptor.packages`. */
  declaredPackages: ReadonlyArray<string>;
  /** The snapshot disk this device was last restored from, if ever. Exposed so a test can
   * assert the restore used the snapshot it was asked for, not merely that one happened. */
  restoredFromDiskId?: string;
}

export interface FakeProvisioningOptions {
  /**
   * Extra "installed" software to report on every subsequent `reconcile()`
   * call for a given device id, standing in for what a real control agent
   * would observe running on the box (see `docs/agents.md`). This is how
   * tests and demos give the reconciliation loop (and, later, compliance
   * checks) real drift to detect — the fake never installs anything itself
   * (invariants #4, #5); it only ever reports what reconcile() would find.
   */
  simulatedExtraPackages?: ReadonlyMap<string, ReadonlyArray<string>>;
  /**
   * Absolute paths to real disk images, keyed by `CapturedDisk.externalId`, returned by
   * `grantSnapshotRead` as `file://` URLs.
   *
   * This is what lets snapshot inspection be tested end to end — HTTP route, access gate,
   * session lifecycle, ext4 reader — against a genuine filesystem image with no cloud
   * account. A fake that returned invented directory listings would test the plumbing
   * against itself and prove nothing about whether the reader can read a real ext4.
   */
  snapshotImages?: ReadonlyMap<string, string>;
  /**
   * Served for ANY disk id, when no per-id entry matches. `config.fakeSnapshotImagePath`
   * sets it for local development, where there is otherwise no readable snapshot to look
   * at — the docker provider captures no disks.
   */
  fallbackSnapshotImage?: string | null;
}

/**
 * Dev/test-only sentinel `targetImage`: reimaging to this value (via unit
 * 18's `upgradeDevice`) lands the fake device in `"error"` state instead
 * of `"running"`, so the subsequent `reconcile()` call — the "verify
 * declared state" step — reports a mismatch. This is how the transactional
 * upgrade rollback path is exercised end-to-end (unit tests and manual
 * `curl` verification) without a real Azure account. It is not a real image
 * name and `ProvisioningService.azure.ts` has no matching behavior.
 */
export const FAKE_VERIFICATION_FAILURE_IMAGE = "cloudable/dev-force-verification-failure";

/**
 * Dev/test-only sentinel `image`: creating a fake device with this value
 * makes `create()` fail with a `ProvisioningError` instead of settling on
 * "running", so `DeviceService.create`'s error path (persisting
 * `devices.lastError` and emitting `device.provisioning_failed`) can be
 * exercised end-to-end without a real Azure account. Not a real image name
 * and `ProvisioningService.azure.ts` has no matching behavior.
 */
export const FAKE_CREATE_FAILURE_IMAGE = "cloudable/dev-force-create-failure";

/**
 * In-memory `ProvisioningService` for dev/test — no real Azure account
 * exists in this build (see `ProvisioningService.azure.ts`). `create` moves
 * a device through "provisioning" then "running" synchronously; `archive`
 * flips it to "archived"; `reconcile` only ever reports the device's
 * current status plus its currently-observed packages (invariants #4, #5 —
 * never installs, never auto-corrects; see `src/reconcile/reconcile-device.ts`
 * for the code that decides what counts as drift); `reimage` (unit 18) moves
 * it through "provisioning" then back to "running" — unless `targetImage` is
 * `FAKE_VERIFICATION_FAILURE_IMAGE`, in which case it settles on "error" to
 * simulate a device that came up broken/drifted post-reimage.
 */
export const makeFakeProvisioningServiceLive = (
  options: FakeProvisioningOptions = {},
): Layer.Layer<ProvisioningServiceTag> =>
  Layer.effect(
    ProvisioningServiceTag,
    Effect.gen(function* () {
      const state = yield* Ref.make(new Map<string, FakeDeviceEntry>());
      // Disk ids destroyed by `deleteSnapshotDisk`. Tracked rather than ignored so a
      // test can assert that expiry actually deleted something: the bug this whole path
      // exists to close was a sweep that reported deletion and performed none, which a
      // no-op fake would reproduce exactly.
      const deletedDisks = yield* Ref.make(new Set<string>());

      const require = (deviceId: string): Effect.Effect<FakeDeviceEntry, ProvisioningError> =>
        Effect.gen(function* () {
          const current = yield* Ref.get(state);
          const existing = current.get(deviceId);
          if (!existing) {
            return yield* Effect.fail(
              new ProvisioningError({
                reason: "not_found",
                cause: `unknown deviceId: ${deviceId}`,
              }),
            );
          }
          return existing;
        });

      const reportedPackagesFor = (deviceId: string, declaredPackages: ReadonlyArray<string>) => [
        ...declaredPackages,
        ...(options.simulatedExtraPackages?.get(deviceId) ?? []),
      ];

      const create: ProvisioningService["create"] = (desc: DeviceDescriptor) =>
        Effect.gen(function* () {
          if (desc.image === FAKE_CREATE_FAILURE_IMAGE) {
            return yield* Effect.fail(
              new ProvisioningError({
                reason: "provider_error",
                cause: "simulated create failure (dev sentinel image)",
              }),
            );
          }

          const declaredPackages = desc.packages ?? [];

          const provisioning: FakeDeviceEntry = {
            status: { deviceId: desc.deviceId, state: "provisioning", externalId: null },
            declaredPackages,
          };
          yield* Ref.update(state, (map) => new Map(map).set(desc.deviceId, provisioning));

          const running: FakeDeviceEntry = {
            status: {
              deviceId: desc.deviceId,
              state: "running",
              externalId: `fake-${desc.deviceId}`,
              reportedPackages: reportedPackagesFor(desc.deviceId, declaredPackages),
            },
            declaredPackages,
          };
          yield* Ref.update(state, (map) => new Map(map).set(desc.deviceId, running));

          return running.status;
        });

      // Reports a plausible capture rather than an empty one, so a test can tell the
      // difference between "the snapshot port was called" and "nothing happened". The
      // sizes are arbitrary but DIFFER per disk and per device, deliberately: the bug
      // this port exists to fix was every snapshot in the system reporting one hardcoded
      // size, and a fake returning a constant would reproduce it in every test.
      const snapshot: ProvisioningService["snapshot"] = (desc) =>
        Effect.gen(function* () {
          const existing = yield* require(desc.deviceId);
          const seed = desc.deviceId.length * 1_000_000;
          const disks: CapturedDisk[] = [];
          // "shallow" omits the OS disk, the same way the azure adapter does.
          if (desc.scope === "full") {
            disks.push({
              kind: "os",
              externalId: `fake-snap-os-${existing.status.deviceId}-${desc.snapshotId}`,
              sizeBytes: 30 * 1024 * 1024 * 1024 + seed,
            });
          }
          disks.push({
            kind: "data",
            externalId: `fake-snap-data-${existing.status.deviceId}-${desc.snapshotId}`,
            sizeBytes: 64 * 1024 * 1024 * 1024 + seed,
          });
          return {
            disks,
            sizeBytes: disks.reduce((total, disk) => total + disk.sizeBytes, 0),
          } satisfies SnapshotResult;
        });

      const grantSnapshotRead: ProvisioningService["grantSnapshotRead"] = ({
        diskExternalId,
        durationSeconds,
      }) =>
        Effect.gen(function* () {
          const path =
            options.snapshotImages?.get(diskExternalId) ?? options.fallbackSnapshotImage ?? null;
          if (!path) {
            // Deliberately `not_found` rather than a stub URL: a test that forgot to
            // register an image should fail where the image is missing, not later with an
            // unreadable superblock.
            return yield* Effect.fail(
              new ProvisioningError({
                reason: "not_found",
                cause: `no fake snapshot image registered for ${diskExternalId}`,
              }),
            );
          }
          return {
            readUrl: `file://${path}`,
            expiresAt: new Date(Date.now() + durationSeconds * 1000),
          } satisfies SnapshotReadGrant;
        });

      // Nothing to release for a local file. Still a real no-op rather than a failure:
      // every close path calls this, including for disks that were never granted.
      const revokeSnapshotRead: ProvisioningService["revokeSnapshotRead"] = () => Effect.void;

      const snapshotDiskExists: ProvisioningService["snapshotDiskExists"] = ({ diskExternalId }) =>
        Effect.gen(function* () {
          // A deleted disk is gone, whatever image the options still map it to — expiry
          // and the integrity sweep read the same provider, so they have to agree.
          if ((yield* Ref.get(deletedDisks)).has(diskExternalId)) return false;
          return (
            options.snapshotImages?.has(diskExternalId) === true ||
            options.fallbackSnapshotImage != null
          );
        });

      const deleteSnapshotDisk: ProvisioningService["deleteSnapshotDisk"] = ({ diskExternalId }) =>
        Ref.update(deletedDisks, (ids) => new Set(ids).add(diskExternalId));

      const archive: ProvisioningService["archive"] = (deviceId: string, _provider) =>
        Effect.gen(function* () {
          const existing = yield* require(deviceId);
          const archived: FakeDeviceEntry = {
            ...existing,
            status: { ...existing.status, state: "archived" },
          };
          yield* Ref.update(state, (map) => new Map(map).set(deviceId, archived));
          return archived.status;
        });

      const reconcile: ProvisioningService["reconcile"] = (deviceId: string, _provider) =>
        Effect.gen(function* () {
          const existing = yield* require(deviceId);
          if (existing.status.state === "archived") {
            // Nothing to observe on an archived device — report as-is.
            return existing.status;
          }
          return {
            ...existing.status,
            reportedPackages: reportedPackagesFor(deviceId, existing.declaredPackages),
          } satisfies DeviceStatus;
        });

      const reimage: ProvisioningService["reimage"] = (desc: ReimageDescriptor) =>
        Effect.gen(function* () {
          const existing = yield* require(desc.deviceId);

          const provisioning: FakeDeviceEntry = {
            ...existing,
            status: { ...existing.status, state: "provisioning" },
          };
          yield* Ref.update(state, (map) => new Map(map).set(desc.deviceId, provisioning));

          const finalState: DeviceStatus["state"] =
            desc.targetImage === FAKE_VERIFICATION_FAILURE_IMAGE ? "error" : "running";
          const settled: FakeDeviceEntry = {
            ...existing,
            status: {
              ...existing.status,
              state: finalState,
              reportedPackages: reportedPackagesFor(desc.deviceId, existing.declaredPackages),
            },
          };
          yield* Ref.update(state, (map) => new Map(map).set(desc.deviceId, settled));

          return settled.status;
        });

      const restoreDataDisk: ProvisioningService["restoreDataDisk"] = (desc) =>
        Effect.gen(function* () {
          // Deliberately does NOT require the device to already be known. Restoring onto
          // an archived device is the main case, and an archived device has no
          // infrastructure left at all — the real adapter rebuilds it from nothing. A
          // fake that insisted on a prior entry would fail exactly the case that matters.
          const existing = (yield* Ref.get(state)).get(desc.deviceId);
          // Records WHICH snapshot disk it was asked for. A fake that ignored it would
          // pass a test that restored entirely the wrong snapshot — the same reason
          // `snapshot` above returns sizes that differ per disk instead of a constant.
          const restored: FakeDeviceEntry = {
            declaredPackages: existing?.declaredPackages ?? [],
            status: {
              deviceId: desc.deviceId,
              state: "provisioning",
              externalId: existing?.status.externalId ?? `fake-${desc.deviceId}`,
            },
            restoredFromDiskId: desc.dataDiskSnapshotId,
          };
          yield* Ref.update(state, (map) => new Map(map).set(desc.deviceId, restored));
          return restored.status;
        });

      const restart: ProvisioningService["restart"] = (deviceId: string, _provider) =>
        Effect.gen(function* () {
          const existing = yield* require(deviceId);
          const restarted: FakeDeviceEntry = {
            ...existing,
            status: { ...existing.status, state: "running" },
          };
          yield* Ref.update(state, (map) => new Map(map).set(deviceId, restarted));
          return restarted.status;
        });

      const resize: ProvisioningService["resize"] = (input) =>
        Effect.gen(function* () {
          const existing = yield* require(input.deviceId);
          return existing.status;
        });

      const metrics: ProvisioningService["metrics"] = () => Effect.succeed(null);

      const setPower =
        (to: "stopped" | "running") =>
        (input: { deviceId: string }): Effect.Effect<DeviceStatus, ProvisioningError> =>
          Effect.gen(function* () {
            const existing = yield* require(input.deviceId);
            const next: FakeDeviceEntry = {
              ...existing,
              status: { ...existing.status, state: to },
            };
            yield* Ref.update(state, (map) => new Map(map).set(input.deviceId, next));
            return next.status;
          });
      const stop: ProvisioningService["stop"] = setPower("stopped");
      const start: ProvisioningService["start"] = setPower("running");

      return {
        resize,
        metrics,
        stop,
        start,
        create,
        snapshot,
        grantSnapshotRead,
        revokeSnapshotRead,
        snapshotDiskExists,
        deleteSnapshotDisk,
        restoreDataDisk,
        archive,
        reconcile,
        reimage,
        restart,
      } satisfies ProvisioningService;
    }),
  );

export const FakeProvisioningServiceLive = makeFakeProvisioningServiceLive();
