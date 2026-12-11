import { describe, expect, test } from "bun:test";
import type { PendingPackageActionView } from "@cloudable/contracts";
import type { ResolvedManifestEntry } from "./manifest";
import { buildPackagesView, undeclaredFromView } from "./packages-view";

const entry = (overrides: Partial<ResolvedManifestEntry> = {}): ResolvedManifestEntry => ({
  packageName: "docker",
  versionPin: null,
  locked: false,
  excluded: false,
  source: "org",
  resolvedFromScopeId: "org-1",
  partOf: null,
  description: null,
  setting: "allowed",
  ...overrides,
});

const rowFor = (rows: ReturnType<typeof buildPackagesView>, name: string) => {
  const row = rows.find((r) => r.packageName === name);
  if (!row) throw new Error(`no row for ${name}`);
  return row;
};

describe("buildPackagesView", () => {
  test("permission and installation are independent facts", () => {
    const rows = buildPackagesView({
      manifest: [entry({ packageName: "docker" }), entry({ packageName: "ripgrep" })],
      installedPackages: ["docker", "nmap"],
      baselinePackages: [],
    });

    // Allowed and present.
    expect(rowFor(rows, "docker")).toMatchObject({
      permission: "allowed",
      installed: "installed",
    });
    // Allowed and absent — nobody has installed it yet.
    expect(rowFor(rows, "ripgrep")).toMatchObject({
      permission: "allowed",
      installed: "not_installed",
    });
    // Present and nobody said it could be. Not "disallowed" — nobody has said
    // anything at all about it.
    expect(rowFor(rows, "nmap")).toMatchObject({ permission: null, installed: "installed" });
  });

  test("a device that has never reported is unknown, not empty", () => {
    const rows = buildPackagesView({
      manifest: [entry()],
      installedPackages: null,
      baselinePackages: null,
    });

    // The distinction the whole column exists for: "we have not been told" is
    // not the same claim as "it is not installed".
    expect(rowFor(rows, "docker").installed).toBe("unknown");
  });

  test("an empty report is a real answer, unlike no report at all", () => {
    const rows = buildPackagesView({
      manifest: [entry()],
      installedPackages: [],
      baselinePackages: [],
    });

    expect(rowFor(rows, "docker").installed).toBe("not_installed");
  });

  test("an excluded entry reads as disallowed, and being installed anyway shows", () => {
    const rows = buildPackagesView({
      manifest: [entry({ packageName: "nmap", excluded: true, source: "device" })],
      installedPackages: ["nmap"],
      baselinePackages: [],
    });

    expect(rowFor(rows, "nmap")).toMatchObject({
      permission: "disallowed",
      installed: "installed",
    });
  });

  test("a pinned package at the wrong version is flagged, not shown as clean", () => {
    const rows = buildPackagesView({
      manifest: [entry({ packageName: "nodejs", versionPin: "20" })],
      installedPackages: ["nodejs"],
      declaredPackageVersions: { nodejs: "18.20.4" },
      baselinePackages: [],
    });

    expect(rowFor(rows, "nodejs").versionMismatch).toBe(true);
    expect(rowFor(rows, "nodejs").installedVersion).toBe("18.20.4");
  });

  test("a matching version is not a mismatch, and an unknown version is not either", () => {
    const matching = buildPackagesView({
      manifest: [entry({ packageName: "nodejs", versionPin: "20" })],
      installedPackages: ["nodejs"],
      declaredPackageVersions: { nodejs: "20" },
      baselinePackages: [],
    });
    expect(rowFor(matching, "nodejs").versionMismatch).toBe(false);

    // Not knowing the version is not evidence of a mismatch.
    const unknownVersion = buildPackagesView({
      manifest: [entry({ packageName: "nodejs", versionPin: "20" })],
      installedPackages: ["nodejs"],
      baselinePackages: [],
    });
    expect(rowFor(unknownVersion, "nodejs").versionMismatch).toBe(false);
  });

  test("a pattern pin matches the way apt matches it", () => {
    const view = (installed: string) =>
      rowFor(
        buildPackagesView({
          manifest: [entry({ packageName: "nodejs", versionPin: "24.*" })],
          installedPackages: ["nodejs"],
          declaredPackageVersions: { nodejs: installed },
          baselinePackages: [],
        }),
        "nodejs",
      ).versionMismatch;
    expect(view("24.22.3-1nodesource1")).toBe(false);
    expect(view("18.19.1+dfsg-6ubuntu5")).toBe(true);
  });

  test("an unpinned package can never mismatch", () => {
    const rows = buildPackagesView({
      manifest: [entry({ packageName: "jq", versionPin: null })],
      installedPackages: ["jq"],
      declaredPackageVersions: { jq: "1.7" },
      baselinePackages: [],
    });

    expect(rowFor(rows, "jq").versionMismatch).toBe(false);
  });

  test("image packages are marked, so the console can keep them out of the way", () => {
    const rows = buildPackagesView({
      manifest: [],
      installedPackages: ["bash", "systemd", "nmap"],
      baselinePackages: ["bash", "systemd"],
    });

    expect(rowFor(rows, "bash").isBaseline).toBe(true);
    expect(rowFor(rows, "nmap").isBaseline).toBe(false);
  });

  test("a package with an action outstanding appears even when it is neither declared nor installed", () => {
    const pending: PendingPackageActionView = {
      id: "a1",
      op: "install",
      status: "running",
      requestedAt: new Date().toISOString(),
    };

    const rows = buildPackagesView({
      manifest: [],
      installedPackages: [],
      baselinePackages: [],
      pendingActions: new Map([["ripgrep", pending]]),
    });

    // Otherwise pressing Install on something undeclared makes the row vanish
    // until the agent reports back.
    expect(rowFor(rows, "ripgrep").pendingAction).toEqual(pending);
  });

  test("sorts what needs attention above what is merely fine", () => {
    const rows = buildPackagesView({
      manifest: [
        entry({ packageName: "docker" }),
        entry({ packageName: "nmap", excluded: true }),
        entry({ packageName: "nodejs", versionPin: "20" }),
      ],
      installedPackages: ["docker", "nmap", "nodejs", "curl", "bash"],
      declaredPackageVersions: { nodejs: "18" },
      baselinePackages: ["bash"],
    });

    expect(rows.map((r) => r.packageName)).toEqual([
      "nmap", // disallowed but installed
      "nodejs", // pinned to the wrong version
      "curl", // installed, nobody declared it
      "docker", // allowed and fine
      "bash", // came with the image
    ]);
  });
});

describe("undeclaredFromView", () => {
  test("is installed, minus the image, minus anything allowed", () => {
    const rows = buildPackagesView({
      manifest: [entry({ packageName: "docker" }), entry({ packageName: "nmap", excluded: true })],
      installedPackages: ["docker", "nmap", "curl", "bash"],
      baselinePackages: ["bash"],
    });

    // docker is allowed, bash came with the image. nmap is installed and
    // disallowed; curl is installed and unclaimed. Both are undeclared.
    expect(undeclaredFromView(rows).sort()).toEqual(["curl", "nmap"]);
  });

  test("a device that has never reported has no undeclared software", () => {
    const rows = buildPackagesView({
      manifest: [entry()],
      installedPackages: null,
      baselinePackages: null,
    });

    // Silence is not evidence. A device that has gone quiet is the reporting
    // check's problem, not this one's.
    expect(undeclaredFromView(rows)).toEqual([]);
  });

  test("the whole base image is not several hundred findings", () => {
    const image = Array.from({ length: 600 }, (_, i) => `base-pkg-${i}`);
    const rows = buildPackagesView({
      manifest: [],
      installedPackages: [...image, "nmap"],
      baselinePackages: image,
    });

    expect(undeclaredFromView(rows)).toEqual(["nmap"]);
  });
});

describe("baseline capture", () => {
  test("a device whose baseline was never captured shows the whole image as undeclared", () => {
    // The shape of the bug this guards. `recordReportedPackages` used to take a
    // `captureBaseline` flag derived from `lastVerifiedAt`, which `create()`
    // already sets the moment a provider returns "running" — true for docker,
    // false for azure, which returns "provisioning". So the baseline silently
    // never captured on docker devices and did on azure ones, and nothing
    // said so: the table just showed every one of the image's packages as
    // undeclared software installed by nobody.
    const image = ["bash", "systemd", "coreutils"];

    const withoutBaseline = buildPackagesView({
      manifest: [],
      installedPackages: [...image, "nmap"],
      baselinePackages: null,
    });
    expect(undeclaredFromView(withoutBaseline).sort()).toEqual([
      "bash",
      "coreutils",
      "nmap",
      "systemd",
    ]);

    const withBaseline = buildPackagesView({
      manifest: [],
      installedPackages: [...image, "nmap"],
      baselinePackages: image,
    });
    expect(undeclaredFromView(withBaseline)).toEqual(["nmap"]);
  });

  test("dependencies of a declared package are not undeclared", () => {
    // golden-comet, 2026-11-09: build-essential was declared and installed
    // through Cloudable, and the check still failed on gcc, make and binutils.
    const rows = buildPackagesView({
      manifest: [entry({ packageName: "build-essential", source: "device" })],
      installedPackages: ["bash", "build-essential", "gcc", "make", "gh", "libgh-dep"],
      baselinePackages: ["bash"],
      manuallyInstalledPackages: ["bash", "build-essential", "gh"],
    });
    expect(undeclaredFromView(rows)).toEqual(["gh"]);
    expect(rowFor(rows, "gcc").installedAsDependency).toBe(true);
    expect(rowFor(rows, "gh").installedAsDependency).toBe(false);
  });

  test("without a manual list every installed package counts, as before", () => {
    const rows = buildPackagesView({
      manifest: [],
      installedPackages: ["gcc", "gh"],
      baselinePackages: [],
      manuallyInstalledPackages: null,
    });
    expect(undeclaredFromView(rows).sort()).toEqual(["gcc", "gh"]);
    expect(rowFor(rows, "gcc").installedAsDependency).toBe(false);
  });

  test("a part is allowed while its parent is, across package managers", () => {
    const manifest = [
      entry({ packageName: "npm:playwright", partOf: null }),
      entry({ packageName: "xvfb", partOf: "npm:playwright" }),
      entry({ packageName: "home:playwright-chromium", partOf: "npm:playwright" }),
    ];
    const rows = buildPackagesView({
      manifest,
      installedPackages: ["npm:playwright", "xvfb", "npm:other"],
      baselinePackages: [],
      manuallyInstalledPackages: ["xvfb"],
    });
    expect(rowFor(rows, "xvfb")).toMatchObject({ permission: "allowed", partOf: "npm:playwright" });
    // Global tools are never "dependencies": apt's marks do not cover them.
    expect(rowFor(rows, "npm:other").installedAsDependency).toBe(false);
    expect(undeclaredFromView(rows)).toEqual(["npm:other"]);
  });

  test("remove the parent and its parts read as undeclared again", () => {
    const rows = buildPackagesView({
      manifest: [entry({ packageName: "xvfb", partOf: "npm:playwright" })],
      installedPackages: ["xvfb"],
      baselinePackages: [],
    });
    expect(rowFor(rows, "xvfb").permission).toBeNull();
    expect(undeclaredFromView(rows)).toEqual(["xvfb"]);
  });

  test("a cycle of parts allows nothing", () => {
    const rows = buildPackagesView({
      manifest: [
        entry({ packageName: "a", partOf: "b" }),
        entry({ packageName: "b", partOf: "a" }),
      ],
      installedPackages: ["a", "b"],
      baselinePackages: [],
    });
    expect(undeclaredFromView(rows).sort()).toEqual(["a", "b"]);
  });

  test("an excluded parent takes its parts with it", () => {
    const rows = buildPackagesView({
      manifest: [
        entry({ packageName: "npm:playwright", excluded: true }),
        entry({ packageName: "xvfb", partOf: "npm:playwright" }),
      ],
      installedPackages: ["xvfb"],
      baselinePackages: [],
    });
    expect(undeclaredFromView(rows)).toEqual(["xvfb"]);
  });
});

describe("a Mac", () => {
  // What a Mac agent reports: apps by bundle id, Homebrew formulae and casks. oniguruma came
  // in for jq; Safari and Xcode are Apple's.
  const installed = [
    "brew:jq",
    "brew:oniguruma",
    "brew:visual-studio-code",
    "mac:com.apple.Safari",
    "mac:com.apple.dt.Xcode",
    "mac:com.google.Chrome",
  ];
  const manual = [
    "brew:jq",
    "brew:visual-studio-code",
    "mac:com.apple.Safari",
    "mac:com.apple.dt.Xcode",
    "mac:com.google.Chrome",
  ];

  test("Apple's apps are the baseline and Homebrew dependencies are not undeclared", () => {
    const rows = buildPackagesView({
      manifest: [],
      installedPackages: installed,
      baselinePackages: null,
      manuallyInstalledPackages: manual,
    });
    expect(rowFor(rows, "mac:com.apple.dt.Xcode").isBaseline).toBe(true);
    expect(rowFor(rows, "mac:com.google.Chrome").isBaseline).toBe(false);
    expect(rowFor(rows, "brew:oniguruma").installedAsDependency).toBe(true);
    expect(rowFor(rows, "brew:jq").installedAsDependency).toBe(false);
    // Apps are never dependencies, even when left off the manual list.
    expect(
      buildPackagesView({
        manifest: [],
        installedPackages: ["mac:com.google.Chrome"],
        baselinePackages: null,
        manuallyInstalledPackages: [],
      })[0]?.installedAsDependency,
    ).toBe(false);
    expect(undeclaredFromView(rows)).toEqual([
      "brew:jq",
      "brew:visual-studio-code",
      "mac:com.google.Chrome",
    ]);
  });

  test("Allowed entries clear them", () => {
    const rows = buildPackagesView({
      manifest: [
        entry({ packageName: "mac:com.google.Chrome" }),
        entry({ packageName: "brew:jq", source: "device", resolvedFromScopeId: "d" }),
        // A cask's app, as a part of the cask.
        entry({ packageName: "brew:visual-studio-code", partOf: "mac:com.google.Chrome" }),
      ],
      installedPackages: installed,
      baselinePackages: null,
      manuallyInstalledPackages: manual,
      declaredPackageVersions: { "mac:com.google.Chrome": "138.0.7204.101" },
    });
    expect(undeclaredFromView(rows)).toEqual([]);
    expect(rowFor(rows, "mac:com.google.Chrome")).toMatchObject({
      permission: "allowed",
      installed: "installed",
      installedVersion: "138.0.7204.101",
    });
  });

  test("a version pin that does not match is flagged, compared as is", () => {
    const rows = buildPackagesView({
      manifest: [entry({ packageName: "mac:com.google.Chrome", versionPin: "137.0" })],
      installedPackages: installed,
      baselinePackages: null,
      declaredPackageVersions: { "mac:com.google.Chrome": "138.0.7204.101" },
    });
    expect(rowFor(rows, "mac:com.google.Chrome").versionMismatch).toBe(true);
  });
});
