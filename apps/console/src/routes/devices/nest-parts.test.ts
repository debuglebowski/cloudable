import { describe, expect, test } from "bun:test";
import type { DevicePackageRow } from "@/api/devices";
import { nestParts } from "./device-packages-table";

const row = (packageName: string, partOf: string | null = null): DevicePackageRow => ({
  packageName,
  permission: "allowed",
  versionPin: null,
  source: "device",
  installed: "installed",
  versionMismatch: false,
  isBaseline: false,
  partOf,
});

describe("nestParts", () => {
  test("parts follow their parent; order otherwise kept", () => {
    const rows = [row("xvfb", "npm:playwright"), row("gh"), row("npm:playwright"), row("a", "b")];
    expect(nestParts(rows).map((r) => r.packageName)).toEqual([
      "gh",
      "npm:playwright",
      "xvfb",
      "a",
    ]);
  });

  test("a cycle is shown, not lost", () => {
    expect(
      nestParts([row("a", "b"), row("b", "a")])
        .map((r) => r.packageName)
        .sort(),
    ).toEqual(["a", "b"]);
  });
});
