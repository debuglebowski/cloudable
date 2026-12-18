import { describe, expect, test } from "bun:test";
import type { StoredDevicePosture } from "@cloudable/schema";
import {
  appCopiesSummary,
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

describe("app copies", () => {
  const MAC: StoredDevicePosture = { ...LINUX, platform: "darwin" };
  const iterm = {
    bundleId: "com.googlecode.iterm2",
    copies: [
      { path: "/Applications/iTerm Rosetta.app", version: "3.4.15" },
      { path: "/Applications/iTerm.app", version: "3.7.6" },
    ],
  };
  const xcode = {
    bundleId: "com.apple.dt.Xcode",
    copies: [
      { path: "/Applications/Xcode-16.3.0.app", version: "16.3" },
      { path: "/Applications/Xcode.app", version: "26.0" },
    ],
  };

  test("stored as reported; absent reads as not read", () => {
    expect(
      normalisePosture({ collectedAt: LINUX.collectedAt, platform: "darwin", appCopies: [iterm] })
        .appCopies,
    ).toEqual([iterm]);
    expect(normalisePosture({ collectedAt: LINUX.collectedAt, platform: "linux" }).appCopies).toBe(
      null,
    );
  });

  test("one value per posture: the bundle ids, sorted; empty when none; null when not read", () => {
    expect(appCopiesSummary(null)).toBeNull();
    expect(appCopiesSummary(MAC)).toBeNull();
    expect(appCopiesSummary({ ...MAC, appCopies: [] })).toBe("");
    expect(appCopiesSummary({ ...MAC, appCopies: [iterm, xcode] })).toBe(
      "com.apple.dt.Xcode, com.googlecode.iterm2",
    );
  });

  test("recorded when a duplicate appears or goes away, not when a copy's version moves", () => {
    const before = { ...MAC, appCopies: [] };
    const after = { ...MAC, appCopies: [iterm] };
    expect(postureChanges(before, after)).toEqual({
      appCopies: { from: "", to: "com.googlecode.iterm2" },
    });
    const updated = {
      ...MAC,
      appCopies: [{ ...iterm, copies: [iterm.copies[0], { ...iterm.copies[1], version: "3.8" }] }],
    } as StoredDevicePosture;
    expect(postureChanges(after, updated)).toEqual({});
    expect(postureChanges(after, before)).toEqual({
      appCopies: { from: "com.googlecode.iterm2", to: "" },
    });
    // An older posture, stored before the field: first reading recorded once.
    expect(postureChanges(MAC, before)).toEqual({ appCopies: { from: null, to: "" } });
    // A Linux device never has it: nothing recorded.
    expect(postureChanges(LINUX, { ...LINUX, appCopies: null })).toEqual({});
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
