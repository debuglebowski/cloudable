import { expect, test } from "bun:test";
import { parseAgentManifest, parseMacPackage } from "./release";
const manifest = {
  version: "9e0f27f",
  releaseId: "release-9e0f27f",
  artifacts: {
    "linux-x64": { file: "cloudable-agent-linux-x64", sha256: "a".repeat(64) },
    "linux-arm64": { file: "cloudable-agent-linux-arm64", sha256: "b".repeat(64) },
  },
};
test("bundled agent manifest selects both fixed architecture paths and release identity", () => {
  const release = parseAgentManifest(manifest, () => true);
  expect(release?.artifacts["linux-arm64"].downloadPath).toBe(
    "/_internal/binaries/cloudable-agent-linux-arm64",
  );
  expect(release?.artifacts["linux-x64"].sha256).toBe("a".repeat(64));
  expect(release?.releaseId).toBe(manifest.releaseId);
});
test("missing artifact, invalid hash and unsafe filename fail closed", () => {
  expect(parseAgentManifest(manifest, () => false)).toBeNull();
  expect(parseAgentManifest({ ...manifest, artifacts: {} }, () => true)).toBeNull();
  expect(
    parseAgentManifest(
      {
        ...manifest,
        artifacts: {
          ...manifest.artifacts,
          "linux-x64": { file: "../../secret", sha256: "a".repeat(64) },
        },
      },
      () => true,
    ),
  ).toBeNull();
  expect(
    parseAgentManifest(
      {
        ...manifest,
        artifacts: {
          ...manifest.artifacts,
          "linux-x64": { file: "cloudable-agent-linux-x64", sha256: "bad" },
        },
      },
      () => true,
    ),
  ).toBeNull();
});
test("the Mac build is optional, and served from its own fixed path when present", () => {
  expect(parseAgentManifest(manifest, () => true)?.artifacts["darwin-arm64"]).toBeUndefined();
  const withMac = {
    ...manifest,
    artifacts: {
      ...manifest.artifacts,
      "darwin-arm64": { file: "cloudable-agent-darwin-arm64", sha256: "c".repeat(64) },
    },
  };
  expect(parseAgentManifest(withMac, () => true)?.artifacts["darwin-arm64"]).toEqual({
    sha256: "c".repeat(64),
    downloadPath: "/_internal/binaries/cloudable-agent-darwin-arm64",
  });
  // Listed but broken or missing: fail closed, the same as a Linux build.
  expect(
    parseAgentManifest(
      {
        ...withMac,
        artifacts: { ...withMac.artifacts, "darwin-arm64": { file: "x", sha256: "c".repeat(64) } },
      },
      () => true,
    ),
  ).toBeNull();
  expect(parseAgentManifest(withMac, (file) => file !== "cloudable-agent-darwin-arm64")).toBeNull();
});
test("the tunnel daemon builds are optional, and served from their own fixed paths", () => {
  expect(parseAgentManifest(manifest, () => true)?.tunnelDaemon).toBeUndefined();
  const tunnelDaemon = {
    "linux-x64": { file: "cloudable-tunnel-daemon-linux-x64", sha256: "d".repeat(64) },
    "linux-arm64": { file: "cloudable-tunnel-daemon-linux-arm64", sha256: "e".repeat(64) },
  };
  expect(parseAgentManifest({ ...manifest, tunnelDaemon }, () => true)?.tunnelDaemon).toEqual({
    "linux-x64": {
      sha256: "d".repeat(64),
      downloadPath: "/_internal/binaries/cloudable-tunnel-daemon-linux-x64",
    },
    "linux-arm64": {
      sha256: "e".repeat(64),
      downloadPath: "/_internal/binaries/cloudable-tunnel-daemon-linux-arm64",
    },
  });
  // Listed but broken, half there, or its file missing: fail closed.
  expect(
    parseAgentManifest(
      { ...manifest, tunnelDaemon: { "linux-x64": tunnelDaemon["linux-x64"] } },
      () => true,
    ),
  ).toBeNull();
  expect(
    parseAgentManifest(
      {
        ...manifest,
        tunnelDaemon: {
          ...tunnelDaemon,
          "linux-x64": { file: "../agent", sha256: "d".repeat(64) },
        },
      },
      () => true,
    ),
  ).toBeNull();
  expect(
    parseAgentManifest({ ...manifest, tunnelDaemon }, (file) => !file.includes("tunnel-daemon")),
  ).toBeNull();
});

test("the Mac package is read only when listed well and present", () => {
  const withPackage = {
    ...manifest,
    macPackage: {
      file: "cloudable-agent.pkg" as const,
      sha256: "c".repeat(64),
      signed: true,
      notarized: true,
      teamId: "ABCDE12345",
    },
  };
  expect(parseMacPackage(withPackage, () => true)).toEqual(withPackage.macPackage);
  // The agent release does not depend on it.
  expect(parseAgentManifest(withPackage, () => true)?.version).toBe("9e0f27f");
  expect(parseMacPackage(manifest, () => true)).toBeNull();
  expect(parseMacPackage(withPackage, () => false)).toBeNull();
  for (const bad of [
    { ...withPackage.macPackage, file: "../etc/passwd" },
    { ...withPackage.macPackage, sha256: "nope" },
  ]) {
    expect(parseMacPackage({ ...manifest, macPackage: bad }, () => true)).toBeNull();
  }
  expect(
    parseMacPackage(
      {
        ...manifest,
        macPackage: { file: "cloudable-agent.pkg", sha256: "c".repeat(64), teamId: 'x"' },
      },
      () => true,
    ),
  ).toEqual({
    file: "cloudable-agent.pkg",
    sha256: "c".repeat(64),
    signed: false,
    notarized: false,
    teamId: null,
  });
});
