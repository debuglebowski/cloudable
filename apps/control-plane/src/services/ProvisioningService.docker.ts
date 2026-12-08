// Local Docker `ProvisioningService` for dev/demo — runs the REAL compiled
// agent binary in a real container, attesting against this same
// control-plane, so the whole attest→poll→report→reconcile→tunnel loop is
// exercised against a real box instead of simulated (unlike `.fake.ts`).
// This is purely a local-dev boot-time choice (see `server.ts`'s adapter
// selection) — never a customer-facing "provider" concept; CLAUDE.md's
// "Azure only" is about the actual product, not local dev tooling.
//
// Shells out to the `docker` CLI directly via `Bun.spawn` rather than adding
// a Docker SDK dependency (`dockerode` isn't a real dependency anywhere in
// this repo today, only a transitive one via testcontainers) — consistent
// with this codebase's existing "prefer stdlib/CLI over a new npm
// dependency" precedent (see the tunnel transport unit's PTY client).
//
// Docker itself is the source of truth for device state — deliberately no
// in-memory map like `.fake.ts` has, so state survives control-plane
// restarts. Container identity is a deterministic name,
// `cloudable-machine-<deviceId>`.
import path from "node:path";
import { Effect, Layer } from "effect";
import {
  type DeviceDescriptor,
  type DeviceStatus,
  ProvisioningError,
  type ProvisioningService,
  ProvisioningServiceTag,
  type ReimageDescriptor,
} from "./ProvisioningService";
import { joinTokenAttestation } from "./attestation/JoinTokenAttestation";

/** Resolved relative to this file rather than `process.cwd()` — the control-plane's own dev
 * script runs with `--cwd apps/control-plane`, which is neither the agent's nor the tunnel
 * daemon's build directory. */
const AGENT_DIR = path.join(import.meta.dir, "../../../agent");
const TUNNEL_DAEMON_DIR = path.join(import.meta.dir, "../../../tunnel-daemon");

const CONTAINER_NAME_PREFIX = "cloudable-machine-";
// Bumped from "cloudable-local-machine" when the tunnel daemon was added to
// the image — `ensureImageBuilt` skips building whenever a tag already
// exists, so keeping the old name would have silently kept reusing a
// pre-existing cached image with no tunnel daemon in it at all.
const IMAGE_NAME = "cloudable-local-machine-v2";
const DEFAULT_UBUNTU_VERSION = "22.04";
const PACKAGES_LABEL = "cloudable.packages";

const containerName = (deviceId: string): string => `${CONTAINER_NAME_PREFIX}${deviceId}`;

/** The agent runs as root, as on a VM, and a VM's root can read its own firewall. Without
 * NET_ADMIN, `ufw status` and `iptables -S` fail inside the container and the posture
 * reports the firewall as unreadable. Scoped to the container's own network namespace. */
const DEVICE_CAPABILITIES = ["--cap-add=NET_ADMIN"] as const;

/** "ubuntu-22.04" -> "22.04". No other OS families are supported — an honest rejection rather than guessing at an unrelated base image. */
function ubuntuVersionFor(image: string | undefined): string | undefined {
  if (!image) return DEFAULT_UBUNTU_VERSION;
  const match = /^ubuntu-(\d+\.\d+)$/.exec(image);
  return match?.[1];
}

interface DockerResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function execDocker(args: ReadonlyArray<string>, cwd?: string): Promise<DockerResult> {
  const proc = Bun.spawn(["docker", ...args], {
    ...(cwd !== undefined ? { cwd } : {}),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

const runDocker = (args: ReadonlyArray<string>): Effect.Effect<string, ProvisioningError> =>
  Effect.tryPromise({
    try: () => execDocker(args),
    catch: (cause) => new ProvisioningError({ reason: "provider_error", cause }),
  }).pipe(
    Effect.flatMap((result) =>
      result.exitCode === 0
        ? Effect.succeed(result.stdout.trim())
        : Effect.fail(
            new ProvisioningError({ reason: "provider_error", cause: result.stderr.trim() }),
          ),
    ),
  );

interface ContainerObservation {
  status: string; // Docker's raw status: running / exited / created / paused / dead / restarting
  declaredPackages: ReadonlyArray<string>;
}

/** `null` when the container doesn't exist at all (never created, or removed outside Cloudable's control). */
const inspectContainer = (
  deviceId: string,
): Effect.Effect<ContainerObservation | null, ProvisioningError> =>
  Effect.gen(function* () {
    const result = yield* Effect.tryPromise({
      try: () =>
        execDocker([
          "inspect",
          "--format",
          `{{.State.Status}}|{{index .Config.Labels "${PACKAGES_LABEL}"}}`,
          containerName(deviceId),
        ]),
      catch: (cause) => new ProvisioningError({ reason: "provider_error", cause }),
    });
    if (result.exitCode !== 0) {
      if (/no such/i.test(result.stderr)) return null;
      return yield* Effect.fail(
        new ProvisioningError({ reason: "provider_error", cause: result.stderr.trim() }),
      );
    }
    const [status, packagesLabel] = result.stdout.trim().split("|");
    const declaredPackages = packagesLabel ? packagesLabel.split(",").filter(Boolean) : [];
    return { status: status ?? "", declaredPackages };
  });

/** An `exited` container is off, the way a deallocated Azure VM is: `docker stop` leaves it
 * there. Reporting it as `error` made a stopped local device look broken. */
const statusToDeviceState = (dockerStatus: string): DeviceStatus["state"] =>
  dockerStatus === "running" ? "running" : dockerStatus === "exited" ? "stopped" : "error";

/** Builds the per-Ubuntu-version image the first time it's needed; a no-op once it exists. Can
 * take ~10-30s on first use (apt-get in the build). Build context stays `apps/agent` (not the
 * monorepo root) specifically to avoid the repo root's `.dockerignore` (which excludes every
 * dist directory, top-level and nested, needed by other Dockerfiles) excluding the very
 * binaries this build needs to `COPY` — the tunnel-daemon binary is staged into
 * `apps/agent/dist/` by `ensureTunnelDaemonBinaryBuilt` before this runs, rather than moving
 * the build context and punching a hole in a shared ignore file. */
const ensureImageBuilt = (ubuntuVersion: string): Effect.Effect<string, ProvisioningError> =>
  Effect.gen(function* () {
    const tag = `${IMAGE_NAME}:${ubuntuVersion}`;
    const inspect = yield* Effect.tryPromise({
      try: () => execDocker(["image", "inspect", tag]),
      catch: (cause) => new ProvisioningError({ reason: "provider_error", cause }),
    });
    if (inspect.exitCode === 0) return tag;

    const arch = process.arch === "arm64" ? "arm64" : "x64";
    const build = yield* Effect.tryPromise({
      try: () =>
        execDocker(
          [
            "build",
            "--build-arg",
            `BASE_IMAGE=ubuntu:${ubuntuVersion}`,
            "--build-arg",
            `AGENT_BINARY=dist/cloudable-agent-linux-${arch}`,
            "--build-arg",
            `TUNNEL_DAEMON_BINARY=dist/cloudable-tunnel-daemon-linux-${arch}`,
            "-t",
            tag,
            "-f",
            "docker/local-device/Dockerfile",
            ".",
          ],
          AGENT_DIR,
        ),
      catch: (cause) => new ProvisioningError({ reason: "provider_error", cause }),
    });
    if (build.exitCode !== 0) {
      return yield* Effect.fail(
        new ProvisioningError({
          reason: "provider_error",
          cause: `docker build failed for ${tag}: ${build.stderr.trim()}`,
        }),
      );
    }
    return tag;
  });

/** `bun build --compile`s the agent binary this Ubuntu image's build needs, if it isn't already there. Rebuilding after agent source changes is a manual `bun run --cwd apps/agent build[:arm64]` — this only covers "never built yet". */
const ensureAgentBinaryBuilt = (): Effect.Effect<void, ProvisioningError> =>
  Effect.gen(function* () {
    const arch = process.arch === "arm64" ? "arm64" : "x64";
    const binaryPath = path.join(AGENT_DIR, `dist/cloudable-agent-linux-${arch}`);
    const exists = yield* Effect.tryPromise({
      try: () => Bun.file(binaryPath).exists(),
      catch: (cause) => new ProvisioningError({ reason: "provider_error", cause }),
    });
    if (exists) return;

    const buildScript = arch === "arm64" ? "build:arm64" : "build";
    const proc = Bun.spawn(["bun", "run", buildScript], {
      cwd: AGENT_DIR,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stderr, exitCode] = yield* Effect.tryPromise({
      try: async () => {
        const [, stderrText, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return [stderrText, code] as const;
      },
      catch: (cause) => new ProvisioningError({ reason: "provider_error", cause }),
    });
    if (exitCode !== 0) {
      return yield* Effect.fail(
        new ProvisioningError({
          reason: "provider_error",
          cause: `bun run ${buildScript} (apps/agent) failed: ${stderr.trim()}`,
        }),
      );
    }
  });

/** Same shape as `ensureAgentBinaryBuilt` — `bun build --compile`s the tunnel-daemon binary
 * this image's build needs, if it isn't already there, then stages a copy into
 * `apps/agent/dist/` (see `ensureImageBuilt`'s own comment on why the Docker build context
 * stays `apps/agent` rather than the monorepo root). Rebuilding after tunnel-daemon source
 * changes is a manual `bun run --cwd apps/tunnel-daemon build[:arm64]` (and re-running this,
 * which will then re-stage it) — this only covers "never built yet". */
const ensureTunnelDaemonBinaryBuilt = (): Effect.Effect<void, ProvisioningError> =>
  Effect.gen(function* () {
    const arch = process.arch === "arm64" ? "arm64" : "x64";
    const binaryName = `cloudable-tunnel-daemon-linux-${arch}`;
    const sourcePath = path.join(TUNNEL_DAEMON_DIR, `dist/${binaryName}`);
    const stagedPath = path.join(AGENT_DIR, `dist/${binaryName}`);

    const staged = yield* Effect.tryPromise({
      try: () => Bun.file(stagedPath).exists(),
      catch: (cause) => new ProvisioningError({ reason: "provider_error", cause }),
    });
    if (staged) return;

    const built = yield* Effect.tryPromise({
      try: () => Bun.file(sourcePath).exists(),
      catch: (cause) => new ProvisioningError({ reason: "provider_error", cause }),
    });
    if (!built) {
      const buildScript = arch === "arm64" ? "build:arm64" : "build";
      const proc = Bun.spawn(["bun", "run", buildScript], {
        cwd: TUNNEL_DAEMON_DIR,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stderr, exitCode] = yield* Effect.tryPromise({
        try: async () => {
          const [, stderrText, code] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
            proc.exited,
          ]);
          return [stderrText, code] as const;
        },
        catch: (cause) => new ProvisioningError({ reason: "provider_error", cause }),
      });
      if (exitCode !== 0) {
        return yield* Effect.fail(
          new ProvisioningError({
            reason: "provider_error",
            cause: `bun run ${buildScript} (apps/tunnel-daemon) failed: ${stderr.trim()}`,
          }),
        );
      }
    }

    yield* Effect.tryPromise({
      try: () => Bun.write(stagedPath, Bun.file(sourcePath)),
      catch: (cause) => new ProvisioningError({ reason: "provider_error", cause }),
    });
  });

export const makeDockerProvisioningServiceLive = (options: {
  /** e.g. "http://host.docker.internal:4780" — where the container's agent reaches this control-plane. */
  controlPlaneUrl: string;
}): Layer.Layer<ProvisioningServiceTag> =>
  Layer.succeed(ProvisioningServiceTag, {
    create: (desc: DeviceDescriptor) =>
      Effect.gen(function* () {
        const ubuntuVersion = ubuntuVersionFor(desc.image);
        if (!ubuntuVersion) {
          return yield* Effect.fail(
            new ProvisioningError({
              reason: "provider_error",
              cause: `Local Docker only supports "ubuntu-XX.YY" images, got: ${desc.image}`,
            }),
          );
        }

        yield* ensureAgentBinaryBuilt();
        yield* ensureTunnelDaemonBinaryBuilt();
        const tag = yield* ensureImageBuilt(ubuntuVersion);

        const token = yield* joinTokenAttestation.issueCredential({
          orgId: desc.orgId,
          deviceId: desc.deviceId,
        });

        const packages = desc.packages ?? [];
        const name = containerName(desc.deviceId);
        const containerId = yield* runDocker([
          "run",
          "-d",
          "--name",
          name,
          "--add-host=host.docker.internal:host-gateway",
          ...DEVICE_CAPABILITIES,
          "-e",
          `CONTROL_PLANE_URL=${options.controlPlaneUrl}`,
          "-e",
          `MACHINE_TOKEN=${token}`,
          "-e",
          "ATTESTATION_METHOD=join_token",
          "-e",
          `CLOUDABLE_PACKAGES=${packages.join(" ")}`,
          "-l",
          `${PACKAGES_LABEL}=${packages.join(",")}`,
          "-l",
          `cloudable.orgId=${desc.orgId}`,
          tag,
        ]);

        return {
          deviceId: desc.deviceId,
          state: "running",
          externalId: containerId,
          reportedPackages: packages,
        } satisfies DeviceStatus;
      }),

    archive: (deviceId: string, _provider) =>
      Effect.gen(function* () {
        const observed = yield* inspectContainer(deviceId);
        if (!observed) {
          return yield* Effect.fail(
            new ProvisioningError({
              reason: "not_found",
              cause: `unknown deviceId: ${deviceId}`,
            }),
          );
        }
        yield* runDocker(["rm", "-f", containerName(deviceId)]);
        return {
          deviceId,
          state: "archived",
          externalId: null,
        } satisfies DeviceStatus;
      }),

    reconcile: (deviceId: string, _provider) =>
      Effect.gen(function* () {
        const observed = yield* inspectContainer(deviceId);
        if (!observed) {
          return yield* Effect.fail(
            new ProvisioningError({
              reason: "not_found",
              cause: `unknown deviceId: ${deviceId}`,
            }),
          );
        }
        return {
          deviceId,
          state: statusToDeviceState(observed.status),
          externalId: containerName(deviceId),
          reportedPackages: observed.declaredPackages,
        } satisfies DeviceStatus;
      }),

    // A local container has no size to change, and no CPU credits to read.
    resize: () =>
      Effect.fail(
        new ProvisioningError({
          reason: "provider_error",
          cause: "a local Docker device cannot be resized",
        }),
      ),
    metrics: () => Effect.succeed(null),
    // `docker stop` keeps the container and its volume; `docker start` runs the same one
    // again. Both succeed on a container already in the state asked for.
    stop: ({ deviceId }) =>
      Effect.gen(function* () {
        const observed = yield* inspectContainer(deviceId);
        if (!observed) {
          return yield* Effect.fail(
            new ProvisioningError({
              reason: "not_found",
              cause: `unknown deviceId: ${deviceId}`,
            }),
          );
        }
        yield* runDocker(["stop", containerName(deviceId)]);
        return {
          deviceId,
          state: "stopped",
          externalId: containerName(deviceId),
        } satisfies DeviceStatus;
      }),
    start: ({ deviceId }) =>
      Effect.gen(function* () {
        const observed = yield* inspectContainer(deviceId);
        if (!observed) {
          return yield* Effect.fail(
            new ProvisioningError({
              reason: "not_found",
              cause: `unknown deviceId: ${deviceId}`,
            }),
          );
        }
        yield* runDocker(["start", containerName(deviceId)]);
        return {
          deviceId,
          state: "running",
          externalId: containerName(deviceId),
        } satisfies DeviceStatus;
      }),
    restart: (deviceId: string, _provider) =>
      Effect.gen(function* () {
        const observed = yield* inspectContainer(deviceId);
        if (!observed) {
          return yield* Effect.fail(
            new ProvisioningError({
              reason: "not_found",
              cause: `unknown deviceId: ${deviceId}`,
            }),
          );
        }
        yield* runDocker(["restart", containerName(deviceId)]);
        return {
          deviceId,
          state: "running",
          externalId: containerName(deviceId),
          reportedPackages: observed.declaredPackages,
        } satisfies DeviceStatus;
      }),

    reimage: (desc: ReimageDescriptor) =>
      Effect.gen(function* () {
        const ubuntuVersion = ubuntuVersionFor(desc.targetImage);
        if (!ubuntuVersion) {
          return yield* Effect.fail(
            new ProvisioningError({
              reason: "provider_error",
              cause: `Local Docker only supports "ubuntu-XX.YY" images, got: ${desc.targetImage}`,
            }),
          );
        }

        const observed = yield* inspectContainer(desc.deviceId);
        if (!observed) {
          return yield* Effect.fail(
            new ProvisioningError({
              reason: "not_found",
              cause: `unknown deviceId: ${desc.deviceId}`,
            }),
          );
        }
        // Reused, not re-declared: `ReimageDescriptor` carries no `packages`
        // field (mirrors `.fake.ts`'s own reimage, which reuses its stored
        // `declaredPackages` rather than accepting a fresh list).
        const packages = observed.declaredPackages;

        yield* runDocker(["rm", "-f", containerName(desc.deviceId)]);

        yield* ensureAgentBinaryBuilt();
        yield* ensureTunnelDaemonBinaryBuilt();
        const tag = yield* ensureImageBuilt(ubuntuVersion);
        const token = yield* joinTokenAttestation.issueCredential({
          orgId: desc.orgId,
          deviceId: desc.deviceId,
        });

        const containerId = yield* runDocker([
          "run",
          "-d",
          "--name",
          containerName(desc.deviceId),
          "--add-host=host.docker.internal:host-gateway",
          ...DEVICE_CAPABILITIES,
          "-e",
          `CONTROL_PLANE_URL=${options.controlPlaneUrl}`,
          "-e",
          `MACHINE_TOKEN=${token}`,
          "-e",
          "ATTESTATION_METHOD=join_token",
          "-e",
          `CLOUDABLE_PACKAGES=${packages.join(" ")}`,
          "-l",
          `${PACKAGES_LABEL}=${packages.join(",")}`,
          "-l",
          `cloudable.orgId=${desc.orgId}`,
          tag,
        ]);

        return {
          deviceId: desc.deviceId,
          state: "running",
          externalId: containerId,
          reportedPackages: packages,
        } satisfies DeviceStatus;
      }),
    // A container has no disks to copy. An empty capture is the honest answer, and the
    // caller records it as such: a snapshot row that names nothing, which is precisely
    // what it is. `docker commit` would produce an image, not a point-in-time copy of a
    // volume, and pretending otherwise would put the local adapter straight back into
    // the business of reporting backups that do not exist.
    snapshot: () => Effect.succeed({ disks: [], sizeBytes: 0 }),
    // Follows from `snapshot` above: this adapter never records a captured disk, so there
    // is never an id to grant read access against. `not_found` is the same answer the
    // domain already gets when a device's infrastructure is gone, and the console
    // renders it as "nothing was captured" rather than as a failure.
    grantSnapshotRead: ({ diskExternalId }) =>
      Effect.fail(
        new ProvisioningError({
          reason: "not_found",
          cause: `docker devices capture no disks; nothing to read for ${diskExternalId}`,
        }),
      ),
    revokeSnapshotRead: () => Effect.void,
    // Nothing was ever captured, so nothing can still exist. Reached only if a docker
    // device somehow has a row naming a disk, which would itself be the bug.
    snapshotDiskExists: () => Effect.succeed(false),
    // Same reasoning as `snapshotDiskExists`: a docker device captures no disks, so
    // there is never anything to destroy and "already gone" is the honest outcome.
    // Succeeding here is not the false claim it would be on azure — nothing was ever
    // created for this delete to miss.
    deleteSnapshotDisk: () => Effect.void,
    // A docker device captures no disks, so there is never a snapshot to restore from.
    // `provider_error`, not `not_found`: `not_found` is the reason callers read as "the
    // resource is already gone", which here would let a restore report success over a
    // device it never touched.
    restoreDataDisk: () =>
      Effect.fail(
        new ProvisioningError({
          reason: "provider_error",
          cause: "docker devices capture no disks; there is nothing to restore",
        }),
      ),
  } satisfies ProvisioningService);
