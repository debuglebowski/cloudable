import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
function buildCommit(): string {
  if (process.env.GIT_COMMIT) return process.env.GIT_COMMIT;
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown";
  }
}
const commit = buildCommit();
const artifacts = Object.fromEntries(
  // darwin-arm64 is the Mac agent (decision D7). The control plane treats it as optional, but
  // every image build makes it, so a missing file here is a build error.
  ["linux-x64", "linux-arm64", "darwin-arm64"].map((target) => {
    const file = `cloudable-agent-${target}`;
    return [
      target,
      {
        file,
        sha256: createHash("sha256")
          .update(readFileSync(join(import.meta.dir, "dist", file)))
          .digest("hex"),
      },
    ];
  }),
);
// The tunnel daemon from the same commit. The agent installs it once it runs this release
// (docs/agents.md, "The tunnel daemon is updated with the agent"). The image build makes both
// before this runs. Left out when they are not built (the Mac install check builds only the
// agent): a release without it updates agents as before.
const daemonDist = join(import.meta.dir, "../tunnel-daemon/dist");
const daemonTargets = ["linux-x64", "linux-arm64"];
const tunnelDaemon = daemonTargets.every((target) =>
  existsSync(join(daemonDist, `cloudable-tunnel-daemon-${target}`)),
)
  ? Object.fromEntries(
      daemonTargets.map((target) => {
        const file = `cloudable-tunnel-daemon-${target}`;
        return [
          target,
          {
            file,
            sha256: createHash("sha256")
              .update(readFileSync(join(daemonDist, file)))
              .digest("hex"),
          },
        ];
      }),
    )
  : undefined;
if (!tunnelDaemon) console.warn("agent manifest: no tunnel daemon builds, leaving them out");
// The Mac installer package (docs/agents.md, "The installer package"), when a Mac built it from
// this same agent (apps/agent/macos/build-pkg.sh, run by CI before the image build). The
// control plane serves it at /install/mac.pkg. Absent from a build without a Mac.
const macBuild = join(import.meta.dir, "dist/mac-build.json");
const macPackageFile = "cloudable-agent.pkg";
const macPackage = existsSync(join(import.meta.dir, "dist", macPackageFile))
  ? (() => {
      const built = existsSync(macBuild)
        ? (JSON.parse(readFileSync(macBuild, "utf8")) as Record<string, unknown>)
        : {};
      return {
        file: macPackageFile,
        sha256: createHash("sha256")
          .update(readFileSync(join(import.meta.dir, "dist", macPackageFile)))
          .digest("hex"),
        signed: built.packageSigned === true,
        notarized: built.notarized === true,
        teamId: typeof built.teamId === "string" ? built.teamId : null,
      };
    })()
  : undefined;
if (!macPackage) console.warn("agent manifest: no Mac package, leaving it out");
// Over the daemon too: a release that changes only the daemon is still a new release.
const releaseId = createHash("sha256")
  .update(JSON.stringify({ commit, artifacts, tunnelDaemon, macPackage }))
  .digest("hex");
writeFileSync(
  join(import.meta.dir, "dist/agent-manifest.json"),
  JSON.stringify({
    releaseId,
    version: commit.slice(0, 7),
    artifacts,
    ...(tunnelDaemon ? { tunnelDaemon } : {}),
    ...(macPackage ? { macPackage } : {}),
  }),
);
