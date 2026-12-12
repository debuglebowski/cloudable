import { describe, expect, test } from "bun:test";
import {
  canInstallAtPin,
  isInstallablePackageName,
  isMacBaselinePackage,
  isValidDeclaredPackageName,
  isValidVersionPin,
  packageAppliesToDeviceKind,
} from "./agent-protocol";

describe("nix package names", () => {
  test("nixpkgs attribute paths", () => {
    expect(isValidDeclaredPackageName("nix:ripgrep")).toBe(true);
    expect(isValidDeclaredPackageName("nix:python3Packages.black")).toBe(true);
    expect(isValidDeclaredPackageName("nix:gcc_13")).toBe(true);
  });

  test("anything that could be more than an attribute", () => {
    for (const name of [
      "nix:",
      "nix:.x",
      "nix:a..b",
      "nix:a#b",
      "nix:a b",
      "nix:1abc",
      "nix:a/b",
    ]) {
      expect(isValidDeclaredPackageName(name)).toBe(false);
    }
  });
});

describe("installable managers", () => {
  test("apt, npm, pipx, cargo, nix and brew; never home or mac", () => {
    for (const name of [
      "curl",
      "npm:prettier",
      "pipx:black",
      "cargo:ripgrep",
      "nix:jq",
      "brew:jq",
      "brew:visual-studio-code",
    ]) {
      expect(isInstallablePackageName(name)).toBe(true);
    }
    expect(isInstallablePackageName("home:chromium")).toBe(false);
    expect(isInstallablePackageName("mac:com.google.Chrome")).toBe(false);
  });

  test("Homebrew cannot install a chosen version; the others can", () => {
    expect(canInstallAtPin("brew:jq", null)).toBe(true);
    expect(canInstallAtPin("brew:jq", "1.7.1")).toBe(false);
    expect(canInstallAtPin("nodejs", "24.*")).toBe(true);
    expect(canInstallAtPin("npm:prettier", "^3.3.0")).toBe(true);
  });
});

describe("version pins", () => {
  test("each manager's own version syntax", () => {
    expect(isValidVersionPin("curl", "7.81.0-1ubuntu1.16")).toBe(true);
    expect(isValidVersionPin("curl", "1:2.3~rc1")).toBe(true);
    expect(isValidVersionPin("npm:prettier", "^3.3.0")).toBe(true);
    expect(isValidVersionPin("pipx:black", "24.1.0")).toBe(true);
    expect(isValidVersionPin("cargo:ripgrep", "14.1.0")).toBe(true);
    expect(isValidVersionPin("nix:jq", "0123456789abcdef0123456789abcdef01234567")).toBe(true);
  });

  test("never shell syntax, and a Nix pin is only ever a commit", () => {
    expect(isValidVersionPin("npm:prettier", "3; rm -rf /")).toBe(false);
    expect(isValidVersionPin("cargo:ripgrep", "$(id)")).toBe(false);
    expect(isValidVersionPin("nix:jq", "nixos-unstable")).toBe(false);
    expect(isValidVersionPin("nix:jq", "0123456789ABCDEF0123456789abcdef01234567")).toBe(false);
    expect(isValidVersionPin("home:chromium", "1.0")).toBe(false);
    expect(isValidVersionPin("curl", "")).toBe(false);
  });
});

describe("Mac software", () => {
  test("bundle ids and Homebrew names", () => {
    for (const name of [
      "mac:com.google.Chrome",
      "mac:com.microsoft.VSCode",
      "mac:org.mozilla.firefox",
      "mac:com.1password.1password",
      "mac:com.some_vendor.App-Name",
      "brew:jq",
      "brew:python@3.12",
      "brew:visual-studio-code",
      "brew:gtk+3",
    ]) {
      expect(isValidDeclaredPackageName(name)).toBe(true);
    }
    for (const name of [
      "mac:",
      "mac:.com.x",
      "mac:com x",
      "mac:com/x",
      "brew:",
      "brew:hashicorp/tap/terraform",
      "brew:a b",
      "brew:$(x)",
    ]) {
      expect(isValidDeclaredPackageName(name)).toBe(false);
    }
  });

  test("version pins are the version the Mac reports", () => {
    expect(isValidVersionPin("mac:com.google.Chrome", "138.0.7204.101")).toBe(true);
    expect(isValidVersionPin("brew:libpng", "1.6.50_1")).toBe(true);
    expect(isValidVersionPin("brew:visual-studio-code", "1.95.3,ddc367ed")).toBe(true);
    expect(isValidVersionPin("brew:jq", "1 2")).toBe(false);
    expect(isValidVersionPin("mac:com.google.Chrome", "$(x)")).toBe(false);
  });

  test("mac: and brew: apply to a Mac only, everything else to a cloud device only", () => {
    for (const name of ["mac:com.google.Chrome", "brew:jq"]) {
      expect(packageAppliesToDeviceKind(name, "physical")).toBe(true);
      expect(packageAppliesToDeviceKind(name, "cloud")).toBe(false);
    }
    for (const name of [
      "curl",
      "npm:prettier",
      "pipx:black",
      "cargo:ripgrep",
      "nix:jq",
      "home:x",
    ]) {
      expect(packageAppliesToDeviceKind(name, "cloud")).toBe(true);
      expect(packageAppliesToDeviceKind(name, "physical")).toBe(false);
    }
    expect(packageAppliesToDeviceKind("snap:x", "cloud")).toBe(false);
  });

  test("Apple's own apps are the baseline", () => {
    expect(isMacBaselinePackage("mac:com.apple.Safari")).toBe(true);
    expect(isMacBaselinePackage("mac:com.apple.dt.Xcode")).toBe(true);
    expect(isMacBaselinePackage("mac:com.google.Chrome")).toBe(false);
    expect(isMacBaselinePackage("mac:com.applesauce.x")).toBe(false);
    expect(isMacBaselinePackage("brew:com.apple.x")).toBe(false);
    expect(isMacBaselinePackage("com.apple.x")).toBe(false);
  });
});
