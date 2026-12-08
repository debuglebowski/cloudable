import { describe, expect, test } from "bun:test";
import type { StoredDevicePosture } from "@cloudable/schema";
import {
  effectivePosture,
  nextSecurityUpdatesPendingSince,
  normalisePosture,
  postureChanges,
} from "./posture";

const LINUX: StoredDevicePosture = {
  collectedAt: "2026-12-08T10:00:00.000Z",
  platform: "linux",
  osName: "Ubuntu",
  osVersion: "24.04",
  diskEncrypted: null,
  firewallEnabled: false,
  pendingUpdates: 5,
  pendingSecurityUpdates: 2,
  autoUpdatesEnabled: true,
  sipEnabled: null,
  gatekeeperEnabled: null,
  screenLockEnabled: null,
  serialNumber: null,
  model: null,
};

describe("normalisePosture", () => {
  test("a field the agent left out reads as could-not-read", () => {
    const stored = normalisePosture({ collectedAt: LINUX.collectedAt, platform: "darwin" });
    expect(stored.platform).toBe("darwin");
    expect(stored.diskEncrypted).toBeNull();
    expect(stored.screenLockEnabled).toBeNull();
  });
});

describe("postureChanges", () => {
  test("the first posture records every fact it has", () => {
    expect(postureChanges(null, LINUX)).toEqual({
      osName: { from: null, to: "Ubuntu" },
      osVersion: { from: null, to: "24.04" },
      firewallEnabled: { from: null, to: false },
      pendingSecurityUpdates: { from: null, to: 2 },
      autoUpdatesEnabled: { from: null, to: true },
    });
  });

  test("only what changed, and never the total update count or the collection time", () => {
    const next = {
      ...LINUX,
      collectedAt: "2026-12-08T11:00:00.000Z",
      pendingUpdates: 9,
      firewallEnabled: true,
    };
    expect(postureChanges(LINUX, next)).toEqual({ firewallEnabled: { from: false, to: true } });
    expect(postureChanges(LINUX, { ...LINUX, pendingUpdates: 0 })).toEqual({});
  });
});

describe("nextSecurityUpdatesPendingSince", () => {
  const then = new Date("2026-11-01T00:00:00.000Z");
  const now = new Date("2026-12-08T00:00:00.000Z");
  test("starts at the first report with some, keeps going, ends at none", () => {
    expect(nextSecurityUpdatesPendingSince(null, 3, now)).toEqual(now);
    expect(nextSecurityUpdatesPendingSince(then, 1, now)).toEqual(then);
    expect(nextSecurityUpdatesPendingSince(then, 0, now)).toBeNull();
  });

  test("a report that could not count keeps the clock", () => {
    expect(nextSecurityUpdatesPendingSince(then, null, now)).toEqual(then);
    expect(nextSecurityUpdatesPendingSince(null, null, now)).toBeNull();
  });
});

describe("effectivePosture", () => {
  const base = { postureReportedAt: null, securityUpdatesPendingSince: null };

  test("Azure: encryption and firewall from the platform, even before any posture", () => {
    const view = effectivePosture({ ...base, posture: null, provider: "azure" });
    expect(view.reported).toBeNull();
    expect(view.diskEncrypted).toEqual({ value: true, source: "azure_platform" });
    expect(view.firewallEnabled).toEqual({ value: true, source: "azure_platform" });
  });

  test("the agent's own true wins over the platform", () => {
    const view = effectivePosture({
      ...base,
      posture: { ...LINUX, firewallEnabled: true },
      provider: "azure",
    });
    expect(view.firewallEnabled).toEqual({ value: true, source: "agent" });
  });

  test("docker and laptops: only what the agent says", () => {
    const docker = effectivePosture({ ...base, posture: LINUX, provider: "docker" });
    expect(docker.diskEncrypted).toEqual({ value: null, source: null });
    expect(docker.firewallEnabled).toEqual({ value: false, source: "agent" });
    const mac = effectivePosture({
      ...base,
      posture: { ...LINUX, platform: "darwin", diskEncrypted: true },
      provider: null,
    });
    expect(mac.diskEncrypted).toEqual({ value: true, source: "agent" });
  });
});
