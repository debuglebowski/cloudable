import { describe, expect, test } from "bun:test";
import { deviceKindLabel, deviceStateLabel } from "./devices";

const mac = (state: "provisioning" | "running" | "archived_restorable", lostAt: string | null) =>
  ({
    kind: "physical",
    state,
    physical: {
      serialNumber: null,
      model: null,
      osVersion: null,
      enrolledByPersonId: null,
      enrolledAt: null,
      lostAt,
    },
  }) as const;

describe("device labels", () => {
  test("a cloud device keeps its state words", () => {
    expect(deviceStateLabel({ kind: "cloud", state: "archived_restorable", physical: null })).toBe(
      "archived (restorable)",
    );
    expect(deviceKindLabel("cloud")).toBe("cloud");
  });

  test("a Mac waits for its first check-in, archives without restore, and shows lost", () => {
    expect(deviceKindLabel("physical")).toBe("Mac");
    expect(deviceStateLabel(mac("provisioning", null))).toBe("waiting for first check-in");
    expect(deviceStateLabel(mac("archived_restorable", null))).toBe("archived");
    expect(deviceStateLabel(mac("running", "2026-12-08T10:00:00Z"))).toBe("lost (running)");
  });
});
