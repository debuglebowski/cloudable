import { describe, expect, test } from "bun:test";
import { type PhysicalDeviceFacts, isDeviceStale } from "@/api/devices";
import type { RoleSubject } from "@cloudable/contracts";
import {
  canDo,
  canMarkFound,
  canReportLost,
  deviceStateLabel,
  isLost,
  visibleDetailTabs,
} from "./device-kind";
import { revokedLines } from "./lost-mac-dialogs";

const owner: RoleSubject = { personId: "p-owner", role: "member", approver: false };
const admin: RoleSubject = { personId: "p-admin", role: "admin", approver: false };
const stranger: RoleSubject = { personId: "p-other", role: "member", approver: false };

const facts = (lostAt: string | null): PhysicalDeviceFacts => ({
  serialNumber: "C02XYZ",
  model: "MacBookPro18,3",
  osVersion: "15.1",
  enrolledByPersonId: "p-owner",
  enrolledAt: "2026-12-01T10:00:00.000Z",
  lostAt,
});

const mac = (
  overrides: { lostAt?: string | null; state?: "running" | "archived_restorable" } = {},
) => ({
  ownerPersonId: "p-owner",
  kind: "physical" as const,
  state: overrides.state ?? ("running" as const),
  physical: facts(overrides.lostAt ?? null),
});

const cloud = {
  ownerPersonId: "p-owner",
  kind: "cloud" as const,
  state: "running" as const,
  physical: null,
};

describe("deviceStateLabel", () => {
  test("a Mac waits for its first check-in rather than provisioning", () => {
    expect(deviceStateLabel("provisioning", "physical")).toBe("Waiting for first check-in");
    expect(deviceStateLabel("provisioning", "cloud")).toBe("Provisioning");
  });

  test("an archived Mac reads Archived, with nothing to restore", () => {
    expect(deviceStateLabel("archived_restorable", "physical")).toBe("Archived");
    expect(deviceStateLabel("archived_expired", "physical")).toBe("Archived");
    expect(deviceStateLabel("archived_restorable", "cloud")).toBe("Archived (restorable)");
  });

  test("other states read the same for both kinds", () => {
    expect(deviceStateLabel("running", "physical")).toBe("Running");
  });
});

describe("canDo", () => {
  test("cloud-only actions are hidden on a Mac, even for its owner", () => {
    for (const action of [
      "connect",
      "restart",
      "upgrade",
      "snapshot",
      "resize",
      "power",
    ] as const) {
      expect(canDo(owner, mac(), action)).toBe(false);
      expect(canDo(owner, cloud, action)).toBe(true);
    }
  });

  test("archive and enroll apply to a Mac", () => {
    expect(canDo(owner, mac(), "archive")).toBe(true);
    expect(canDo(admin, mac(), "archive")).toBe(false);
    expect(canDo(admin, mac(), "enroll")).toBe(true);
  });

  test("scan now: the owner or an admin, not another member", () => {
    expect(canDo(admin, cloud, "scan")).toBe(true);
    expect(canDo({ ...owner, personId: "someone-else" }, cloud, "scan")).toBe(false);
  });

  test("scan now applies to a Mac too", () => {
    expect(canDo(owner, mac(), "scan")).toBe(true);
    expect(canDo(admin, mac(), "scan")).toBe(true);
    expect(canDo({ ...owner, personId: "someone-else" }, mac(), "scan")).toBe(false);
  });

  test("report lost applies to a Mac only", () => {
    expect(canDo(owner, mac(), "reportLost")).toBe(true);
    expect(canDo(owner, cloud, "reportLost")).toBe(false);
  });

  test("no subject or no device means no", () => {
    expect(canDo(null, mac(), "archive")).toBe(false);
    expect(canDo(owner, undefined, "archive")).toBe(false);
  });
});

describe("visibleDetailTabs", () => {
  test("a Mac drops sessions and snapshots, and keeps its packages and vulnerabilities", () => {
    expect(visibleDetailTabs("physical", true)).toEqual([
      "properties",
      "manifest",
      "compliance",
      "vulnerabilities",
      "activity",
    ]);
    expect(visibleDetailTabs("physical", false)).toEqual([
      "properties",
      "manifest",
      "vulnerabilities",
    ]);
  });

  test("a cloud device keeps every tab, the admin ones for admins", () => {
    expect(visibleDetailTabs("cloud", true)).toHaveLength(7);
    expect(visibleDetailTabs("cloud", false)).toEqual([
      "properties",
      "manifest",
      "vulnerabilities",
      "sessions",
      "snapshots",
    ]);
  });
});

describe("report lost and mark found", () => {
  test("the owner or an admin can report a Mac lost, a stranger cannot", () => {
    expect(canReportLost(owner, mac())).toBe(true);
    expect(canReportLost(admin, mac())).toBe(true);
    expect(canReportLost(stranger, mac())).toBe(false);
  });

  test("not when it is lost already, archived, or a cloud device", () => {
    expect(canReportLost(owner, mac({ lostAt: "2026-12-02T00:00:00.000Z" }))).toBe(false);
    expect(canReportLost(owner, mac({ state: "archived_restorable" }))).toBe(false);
    expect(canReportLost(owner, cloud)).toBe(false);
  });

  test("mark found only when lost", () => {
    const lost = mac({ lostAt: "2026-12-02T00:00:00.000Z" });
    expect(isLost(lost)).toBe(true);
    expect(canMarkFound(owner, lost)).toBe(true);
    expect(canMarkFound(admin, lost)).toBe(true);
    expect(canMarkFound(stranger, lost)).toBe(false);
    expect(canMarkFound(owner, mac())).toBe(false);
    expect(isLost(cloud)).toBe(false);
  });
});

describe("isDeviceStale", () => {
  const now = Date.parse("2026-12-08T12:00:00.000Z");
  const hoursAgo = (h: number) => new Date(now - h * 60 * 60 * 1000).toISOString();

  test("a cloud device is stale after 5 minutes", () => {
    expect(isDeviceStale(new Date(now - 4 * 60 * 1000).toISOString(), "cloud", now)).toBe(false);
    expect(isDeviceStale(new Date(now - 6 * 60 * 1000).toISOString(), "cloud", now)).toBe(true);
  });

  test("a Mac is stale only after 7 days", () => {
    expect(isDeviceStale(hoursAgo(24 * 6), "physical", now)).toBe(false);
    expect(isDeviceStale(hoursAgo(24 * 7 + 1), "physical", now)).toBe(true);
  });

  test("never verified is not stale", () => {
    expect(isDeviceStale(null, "physical", now)).toBe(false);
  });
});

describe("revokedLines", () => {
  test("says what reporting lost took away, in words", () => {
    expect(
      revokedLines({
        deviceCredentials: 1,
        enrollTokens: 0,
        certificates: 2,
        sessions: 1,
        signIn: true,
      }),
    ).toEqual([
      "1 agent credential revoked",
      "0 unused enroll tokens cancelled",
      "2 SSH certificates revoked",
      "1 live session ended",
      "The owner is signed out everywhere",
    ]);
  });
});
