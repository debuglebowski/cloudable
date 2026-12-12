# syntax=docker/dockerfile:1.7
#
# apps/control-plane/Dockerfile
#
# Multi-stage build for the control plane API (docs/spec.md §25 "Packaging
# and distribution": one container image, published to GHCR).
#
# The base image tag below is pinned to an exact digest-free-but-specific
# version (never `:latest`) and rebuilt on a weekly schedule regardless of
# code changes — see .github/workflows/rebuild-base-image.yml and
# docs/spec.md §26 "Minimum internal compliance posture". Bump the tag here
# deliberately; don't let the scheduled rebuild silently drift it.
#
# Keep EXPOSE 3000 and the CMD entrypoint stable: infra/terraform/control-plane
# references this image.

# Single source of truth for the pinned base image tag — both stages
# below build FROM the same version. Redeclared after each FROM because
# ARG scope doesn't cross build stages; the top-level default is what
# actually pins the version (bump it here, deliberately, per the note
# above — not by overriding --build-arg at build time).
ARG BUN_VERSION=1.3.6

# ---- Mac agent and package (optional) -------------------------------------
# The Mac build of the agent and its installer package, made and signed on a Mac by CI
# (rebuild-base-image.yml, job mac-package; apps/agent/macos/build-pkg.sh) from this same commit.
# CI passes them in as a named build context that replaces this stage:
#   --build-context mac-agent=<dir holding mac/cloudable-agent-darwin-arm64, mac/cloudable-agent.pkg, mac/mac-build.json>
# Without it (a local build, trivy-scan.yml) this stage is empty: the builder cross-compiles the
# Mac agent itself, as before, and the image has no package. See docs/agents.md, "macOS".
FROM oven/bun:${BUN_VERSION}-slim AS mac-agent
RUN mkdir -p /mac

# ---- Builder ----------------------------------------------------------
FROM oven/bun:${BUN_VERSION}-slim AS builder
WORKDIR /app

# Install with every workspace's package.json present (Bun's workspace
# resolution needs the full set to match bun.lock) but no source yet, so
# `bun install` is cached independently of application code changes.
# tsconfig.base.json: every app's tsconfig.json extends it, but only
# console's build (`vite build`, via esbuild) actually resolves that chain —
# control-plane/agent/tunnel-daemon's own `build` scripts don't invoke `tsc`
# at all here, so this was never needed until console's build was added.
COPY package.json bun.lock bunfig.toml tsconfig.base.json ./
COPY apps/control-plane/package.json apps/control-plane/package.json
COPY apps/agent/package.json apps/agent/package.json
COPY apps/tunnel-daemon/package.json apps/tunnel-daemon/package.json
COPY apps/cli/package.json apps/cli/package.json
COPY apps/console/package.json apps/console/package.json
COPY apps/e2e/package.json apps/e2e/package.json
COPY packages/schema/package.json packages/schema/package.json
COPY packages/events/package.json packages/events/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/session-token/package.json packages/session-token/package.json
# The shared IdP role contract, an immutable vendored tarball (see vendor/README.md).
COPY vendor vendor

# --ignore-scripts: several devDependencies (e.g. @testcontainers/postgresql,
# via ssh2/cpu-features) carry optional native-binding install scripts with
# no prebuilt binary for every platform. They have pure-JS fallbacks and
# nothing this image actually runs depends on the native build succeeding,
# so lifecycle scripts are skipped outright rather than letting an optional
# accelerator's failed `node-gyp` step fail the whole install.
RUN bun install --frozen-lockfile --ignore-scripts

# Bring in source only for the control plane and the workspace deps it
# actually needs — plus apps/agent and apps/tunnel-daemon, compiled below
# into standalone binaries this image serves over HTTP (services/
# ProvisioningService.azure.ts's cloud-init curls them at VM boot: a fresh
# Ubuntu VM has no Bun/Node to run TS source with, only whatever binary it
# downloads) — and apps/console, built below into the static SPA this same
# image serves at every path `http/routes/console.ts`'s catch-all handles
# (everything outside `/api/*` and `/_internal/*`). apps/cli source is never
# copied in — its package.json above exists only so `bun install` can
# resolve the whole workspace graph.
COPY packages/contracts packages/contracts
COPY packages/events packages/events
COPY packages/schema packages/schema
COPY packages/session-token packages/session-token
COPY apps/control-plane apps/control-plane
COPY apps/agent apps/agent
COPY apps/tunnel-daemon apps/tunnel-daemon
COPY apps/console apps/console

# VITE_API_URL="" bakes an empty base URL into console's build, so its
# `fetch` calls resolve as same-origin relative paths (`/api/v1/...`) —
# correct here because this image serves both the API and the console from
# the same origin (see console.ts). Not the right default for `apps/console`
# run standalone (its own `vite dev` still defaults to
# `http://localhost:4780`, a real cross-origin API in local dev).
ENV VITE_API_URL=""

# The commit this image is built from, passed by CI (.git is in .dockerignore,
# so `git rev-parse` cannot run here). The agent reports it as its version, so
# "is this device's agent current?" is a comparison with the deployed commit.
ARG GIT_COMMIT=""

# The Mac agent and package from the mac-agent stage above, when CI made them.
COPY --from=mac-agent /mac /app/mac-in

RUN GIT_COMMIT=$GIT_COMMIT bun run --cwd packages/contracts build \
 && bun run --cwd packages/events build \
 && bun run --cwd packages/schema build \
 && bun run --cwd packages/session-token build \
 && bun run --cwd apps/control-plane build \
 && bun run --cwd apps/agent build \
 && bun run --cwd apps/agent build:arm64 \
 && if [ -f /app/mac-in/cloudable-agent-darwin-arm64 ]; then \
      want="$(printf '%s' "$GIT_COMMIT" | cut -c1-7)" \
      && grep -q "\"version\":\"$want\"" /app/mac-in/mac-build.json \
      || { echo "the Mac build is not from commit $want" >&2; exit 1; } \
      && cp /app/mac-in/cloudable-agent-darwin-arm64 /app/mac-in/cloudable-agent.pkg \
            /app/mac-in/mac-build.json apps/agent/dist/; \
    else bun run --cwd apps/agent build:darwin-arm64; fi \
 && bun run --cwd apps/tunnel-daemon build \
 && bun run --cwd apps/tunnel-daemon build:arm64 \
 && bun apps/agent/scripts-manifest.ts \
 && mkdir -p /app/mac-out \
 && if [ -f apps/agent/dist/cloudable-agent.pkg ]; then cp apps/agent/dist/cloudable-agent.pkg /app/mac-out/; fi \
 && bun run --cwd apps/console build

# Re-resolve node_modules for production only, so devDependencies
# (typescript, drizzle-kit, @testcontainers/postgresql, ...) never end up
# in the runtime image.
RUN rm -rf node_modules && bun install --frozen-lockfile --production --ignore-scripts

# ---- Scanner --------------------------------------------------------------
# The vulnerability scanner (Trivy) that devices download from this control plane after an
# admin turns scanning on. It rides in this image, next to the agent, so devices never reach
# out to GitHub for it and an org controls which version they run.
#
# Pinned by version AND by the SHA-256 of each release tarball, and `ADD --checksum` fails the
# build if a download differs. The hashes come from the release's own checksums file
# (trivy_<version>_checksums.txt), which is signed with Sigstore. To bump: change TRIVY_VERSION,
# fetch that checksums file and its .sigstore.json bundle from the release page, verify the bundle
# with `cosign verify-blob` (identity regexp ^https://github.com/aquasecurity/trivy/, issuer
# https://token.actions.githubusercontent.com), and only then copy the two hashes below. Do not
# bump by editing the hashes alone, and do not let the scheduled rebuild change them.
# .github/workflows/trivy-pin-check.yml runs the same check in CI whenever these lines change.
#
# The manifest written at the end is the only thing the control plane reads about the scanner
# (apps/control-plane/src/domain/vulnerability-scan/scanner-release.ts). The SHA-256 in it is of the
# extracted executable, which is what an agent checks after it downloads one.
ARG BUN_VERSION
FROM oven/bun:${BUN_VERSION}-slim AS scanner
ARG TRIVY_VERSION=0.75.0
ARG TRIVY_SHA256_X64=c6e65abddb348e25f10549df887045629cf28cc72453cd1c63acb717316b3f3f
ARG TRIVY_SHA256_ARM64=a1ee9f6ffb7d112b64ff726a2a0717c21175c1114361391f4a132956751a13b3
ADD --checksum=sha256:${TRIVY_SHA256_X64} \
  https://github.com/aquasecurity/trivy/releases/download/v${TRIVY_VERSION}/trivy_${TRIVY_VERSION}_Linux-64bit.tar.gz \
  /tmp/trivy-x64.tar.gz
ADD --checksum=sha256:${TRIVY_SHA256_ARM64} \
  https://github.com/aquasecurity/trivy/releases/download/v${TRIVY_VERSION}/trivy_${TRIVY_VERSION}_Linux-ARM64.tar.gz \
  /tmp/trivy-arm64.tar.gz
RUN set -eu \
 && mkdir -p /out /licenses /tmp/x64 /tmp/arm64 \
 && tar -xzf /tmp/trivy-x64.tar.gz -C /tmp/x64 trivy LICENSE \
 && tar -xzf /tmp/trivy-arm64.tar.gz -C /tmp/arm64 trivy \
 && install -m 0755 /tmp/x64/trivy /out/trivy-linux-x64 \
 && install -m 0755 /tmp/arm64/trivy /out/trivy-linux-arm64 \
 && cp /tmp/x64/LICENSE /licenses/trivy-LICENSE \
 && X64="$(sha256sum /out/trivy-linux-x64 | cut -d' ' -f1)" \
 && ARM64="$(sha256sum /out/trivy-linux-arm64 | cut -d' ' -f1)" \
 && printf '{"scanner":"trivy","version":"%s","artifacts":{"linux-x64":{"file":"trivy-linux-x64","sha256":"%s"},"linux-arm64":{"file":"trivy-linux-arm64","sha256":"%s"}}}\n' \
      "${TRIVY_VERSION}" "${X64}" "${ARM64}" > /out/scanner-manifest.json

# cargo-auditable, for scans with scope os_and_tools: Cloudable's own cargo installs go through it,
# so the binaries they build record their dependencies and Trivy can scan them. A monitoring tool on
# the closed list in docs/agents.md, delivered exactly like the scanner. The static (musl) builds,
# pinned by version and by the SHA-256 the release publishes next to each tarball
# (<tarball>.sha256). To bump: change CARGO_AUDITABLE_VERSION, check both .sha256 files from the
# release page against a fresh download, and copy the two hashes. The manifest holds the hash of
# each extracted executable, which is what an agent checks.
ARG CARGO_AUDITABLE_VERSION=0.7.7
ARG CARGO_AUDITABLE_SHA256_X64=7676443367c5e33d9fb22acef63cccb5e9202de12dae1b0579995eb3e2bc7a18
ARG CARGO_AUDITABLE_SHA256_ARM64=c324af56990601354bbf40080f582ba46f8ec8b807a1388e25bb7e429d285c18
ADD --checksum=sha256:${CARGO_AUDITABLE_SHA256_X64} \
  https://github.com/rust-secure-code/cargo-auditable/releases/download/v${CARGO_AUDITABLE_VERSION}/cargo-auditable-x86_64-unknown-linux-musl.tar.xz \
  /tmp/cargo-auditable-x64.tar.xz
ADD --checksum=sha256:${CARGO_AUDITABLE_SHA256_ARM64} \
  https://github.com/rust-secure-code/cargo-auditable/releases/download/v${CARGO_AUDITABLE_VERSION}/cargo-auditable-aarch64-unknown-linux-musl.tar.xz \
  /tmp/cargo-auditable-arm64.tar.xz
RUN set -eu \
 && apt-get update -qq && apt-get install -y -qq --no-install-recommends xz-utils >/dev/null \
 && mkdir -p /tmp/ca-x64 /tmp/ca-arm64 \
 && tar -xJf /tmp/cargo-auditable-x64.tar.xz -C /tmp/ca-x64 --strip-components=1 \
 && tar -xJf /tmp/cargo-auditable-arm64.tar.xz -C /tmp/ca-arm64 --strip-components=1 \
 && install -m 0755 /tmp/ca-x64/cargo-auditable /out/cargo-auditable-linux-x64 \
 && install -m 0755 /tmp/ca-arm64/cargo-auditable /out/cargo-auditable-linux-arm64 \
 && cp /tmp/ca-x64/LICENSE-MIT /licenses/cargo-auditable-LICENSE-MIT \
 && cp /tmp/ca-x64/LICENSE-APACHE /licenses/cargo-auditable-LICENSE-APACHE \
 && X64="$(sha256sum /out/cargo-auditable-linux-x64 | cut -d' ' -f1)" \
 && ARM64="$(sha256sum /out/cargo-auditable-linux-arm64 | cut -d' ' -f1)" \
 && printf '{"tool":"cargo-auditable","version":"%s","artifacts":{"linux-x64":{"file":"cargo-auditable-linux-x64","sha256":"%s"},"linux-arm64":{"file":"cargo-auditable-linux-arm64","sha256":"%s"}}}\n' \
      "${CARGO_AUDITABLE_VERSION}" "${X64}" "${ARM64}" > /out/cargo-auditable-manifest.json

# ---- Runtime ------------------------------------------------------------
ARG BUN_VERSION
FROM oven/bun:${BUN_VERSION}-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

# oven/bun's own image already ships a non-root `bun` user (uid/gid 1000).
# Own the copied tree by it and drop root before CMD runs — this is a
# network-facing server built on a dependency graph (Effect/drizzle/
# postgres/better-auth) processing untrusted HTTP input; there's no
# reason a bug in any of that should hand an attacker root in the
# container.
COPY --from=builder --chown=bun:bun /app/node_modules ./node_modules
COPY --from=builder --chown=bun:bun /app/package.json ./package.json
COPY --from=builder --chown=bun:bun /app/packages/contracts ./packages/contracts
COPY --from=builder --chown=bun:bun /app/packages/events ./packages/events
COPY --from=builder --chown=bun:bun /app/packages/schema ./packages/schema
COPY --from=builder --chown=bun:bun /app/packages/session-token ./packages/session-token
COPY --from=builder --chown=bun:bun /app/apps/control-plane ./apps/control-plane

# The standalone binaries GET /_internal/binaries/:target serves
# (http/routes/binaries.ts) — named exactly as that route expects, so it
# can join `AGENT_BINARY_DIR`/target straight through with no lookup table.
COPY --from=builder --chown=bun:bun /app/apps/agent/dist/agent-manifest.json /app/binaries/agent-manifest.json
COPY --from=builder --chown=bun:bun /app/apps/agent/dist/cloudable-agent-linux-x64 /app/binaries/cloudable-agent-linux-x64
COPY --from=builder --chown=bun:bun /app/apps/agent/dist/cloudable-agent-linux-arm64 /app/binaries/cloudable-agent-linux-arm64
# The Mac agent (Apple Silicon only). From the Mac CI job when there was one, else cross-compiled
# here. Signed with a Developer ID when CI had Apple's credentials. Otherwise Bun 1.3.6 leaves it
# with a code signature that does not match, and the Mac signs it ad hoc itself, after the
# checksum matched (`/install/mac.sh`, the package, and the agent's own self-update).
COPY --from=builder --chown=bun:bun /app/apps/agent/dist/cloudable-agent-darwin-arm64 /app/binaries/cloudable-agent-darwin-arm64
# The Mac installer package, served at GET /install/mac.pkg. Only in an image CI built with a Mac
# (see the mac-agent stage); the directory is empty otherwise.
COPY --from=builder --chown=bun:bun /app/mac-out/ /app/binaries/
COPY --from=builder --chown=bun:bun /app/apps/tunnel-daemon/dist/cloudable-tunnel-daemon-linux-x64 /app/binaries/cloudable-tunnel-daemon-linux-x64
COPY --from=builder --chown=bun:bun /app/apps/tunnel-daemon/dist/cloudable-tunnel-daemon-linux-arm64 /app/binaries/cloudable-tunnel-daemon-linux-arm64

# The vulnerability scanner for each CPU type and the manifest describing it, served by the same
# route (a fixed allowlist in http/routes/binaries.ts). Devices fetch it only after an admin turns
# scanning on. Trivy is Apache-2.0, so its licence text travels with it. cargo-auditable (MIT or
# Apache-2.0) comes from the same stage, with its licences.
COPY --from=scanner --chown=bun:bun /out/ /app/binaries/
COPY --from=scanner --chown=bun:bun /licenses/ /app/licenses/

# The console's static build — `http/routes/console.ts` serves it directly
# from here (CONSOLE_DIST_DIR), no separate web server/container.
COPY --from=builder --chown=bun:bun /app/apps/console/dist /app/console-dist
ENV CONSOLE_DIST_DIR=/app/console-dist

USER bun
EXPOSE 3000

WORKDIR /app/apps/control-plane
CMD ["bun", "run", "src/server.ts"]
