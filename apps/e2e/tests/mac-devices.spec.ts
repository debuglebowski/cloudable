import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { type Page, type TestInfo, expect, test } from "@playwright/test";
import { eq, inArray } from "drizzle-orm";
import { e2eConfig } from "../setup/config";
import { connect, schema } from "../setup/db";
import { E2E_PASSWORD } from "../setup/global-setup";

/**
 * The Mac screens, end to end through the console (docs/agents.md, "macOS").
 *
 * A member adds a Mac for themselves, its agent enrolls and reports, they report it lost, mark
 * it found and archive it. An admin adds one for another person. No real agent runs: the test
 * speaks the agent protocol over HTTP, as the Mac's agent would.
 *
 * Seeds its own org, like snapshot-inspection.spec.ts: `login.spec.ts` asserts the shared org
 * has no devices. The tests run in order and share one Mac.
 *
 * Each screen is saved as a PNG under `test-results/mac-screens/`, for a person to look at.
 */
test.describe.configure({ mode: "serial" });
// Tall enough that a screenshot of a device page reaches its enrollment card: the page scrolls
// inside the layout, so a full-page screenshot stops at the viewport.
test.use({ viewport: { width: 1280, height: 1100 } });

// What `cloudable-agent posture` printed on a real MacBook Pro, the same as
// apps/control-plane/src/http/physical-device-enroll.test.ts uses.
const MAC_POSTURE = {
  collectedAt: new Date().toISOString(),
  platform: "darwin",
  diskEncrypted: true,
  firewallEnabled: true,
  autoUpdatesEnabled: true,
  sipEnabled: true,
  gatekeeperEnabled: true,
  screenLockEnabled: true,
  osName: "macOS",
  osVersion: "27.2.1",
  serialNumber: "QPC62W196N",
  model: "MacBook Pro (MacBookPro18,2)",
  pendingUpdates: 1,
  pendingSecurityUpdates: 0,
};

// What the Mac's agent reports as its software: apps by bundle id, Homebrew by name.
// oniguruma came in for jq; Safari is Apple's own.
const MAC_INVENTORY = {
  installedPackages: ["brew:jq", "brew:oniguruma", "mac:com.apple.Safari", "mac:com.google.Chrome"],
  inventoryReported: true,
  manuallyInstalledPackages: ["brew:jq", "mac:com.apple.Safari", "mac:com.google.Chrome"],
};

const suffix = randomUUID().slice(0, 8);
const MAC_NAME = `mac-${suffix}`;
const ADMIN_MAC_NAME = `mac-for-other-${suffix}`;

interface Person {
  id: string;
  email: string;
  authUserId: string;
}
let orgId = "";
let admin: Person;
let member: Person;
/** A person with no login: the one an admin adds a Mac for, and a member may not. */
let other: Person;

/** Shared across the serial tests: the member's Mac and what its agent holds. */
let deviceId = "";
let enrollToken = "";
let deviceCredential = "";

test.beforeAll(async () => {
  const { client, db } = connect();
  try {
    const [org] = await db
      .insert(schema.orgs)
      .values({ name: `mac-e2e-${randomUUID()}` })
      .returning();
    if (!org) throw new Error("seed failed");
    orgId = org.id;

    const person = async (role: string, signUp: boolean): Promise<Person> => {
      const email = `mac-${role}-${randomUUID()}@cloudable.test`;
      const [row] = await db
        .insert(schema.people)
        .values({ orgId, email, source: "manual", active: true, role })
        .returning();
      if (!row) throw new Error("seed failed");
      if (!signUp) return { id: row.id, email, authUserId: "" };
      // The real credential path, same as `global-setup.ts`.
      const res = await fetch(`${e2eConfig.controlPlaneUrl}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: e2eConfig.consoleUrl },
        body: JSON.stringify({ email, password: E2E_PASSWORD, name: `Mac ${role}` }),
      });
      if (!res.ok) throw new Error(`sign-up failed: ${res.status} ${await res.text()}`);
      const authUserId = ((await res.json()) as { user: { id: string } }).user.id;
      return { id: row.id, email, authUserId };
    };
    admin = await person("admin", true);
    member = await person("member", true);
    other = await person("member", false);
  } finally {
    await client.end();
  }
});

/** Deletes exactly what this spec made, in FK order. */
test.afterAll(async () => {
  if (!orgId) return;
  const { client, db } = connect();
  try {
    await db.delete(schema.deviceCredentials).where(eq(schema.deviceCredentials.orgId, orgId));
    await db.delete(schema.enrollTokens).where(eq(schema.enrollTokens.orgId, orgId));
    const orgDevices = db
      .select({ id: schema.devices.id })
      .from(schema.devices)
      .where(eq(schema.devices.orgId, orgId));
    await db
      .delete(schema.deviceVulnerabilities)
      .where(inArray(schema.deviceVulnerabilities.deviceId, orgDevices));
    await db
      .delete(schema.deviceVulnerabilityScans)
      .where(inArray(schema.deviceVulnerabilityScans.deviceId, orgDevices));
    await db.delete(schema.settingValues).where(eq(schema.settingValues.scopeId, orgId));
    await db.delete(schema.devices).where(eq(schema.devices.orgId, orgId));
    await db.delete(schema.events).where(eq(schema.events.orgId, orgId));
    const authIds = [admin?.authUserId, member?.authUserId].filter((id): id is string => !!id);
    if (authIds.length > 0) {
      await db.delete(schema.authUser).where(inArray(schema.authUser.id, authIds));
    }
    await db.delete(schema.people).where(eq(schema.people.orgId, orgId));
    await db.delete(schema.orgs).where(eq(schema.orgs.id, orgId));
  } finally {
    await client.end();
  }
});

async function signIn(page: Page, person: Person) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(person.email);
  await page.getByLabel("Password").fill(E2E_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  // An admin lands on the dashboard, a member on their devices.
  await expect(page).toHaveURL(/\/(devices)?$/);
}

/** One PNG per screen, kept under test-results/mac-screens and attached to the report. */
async function shot(page: Page, testInfo: TestInfo, name: string) {
  const dir = join(testInfo.project.outputDir, "mac-screens");
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${name}.png`);
  // Let dialog and button colour transitions finish, so the picture shows the settled screen.
  await page.waitForTimeout(400);
  await page.screenshot({ path, fullPage: true });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

/** The agent protocol, as the Mac's agent speaks it. */
async function agent(path: string, init: { bearer?: string; body?: unknown } = {}) {
  const res = await fetch(`${e2eConfig.controlPlaneUrl}/api/v1/agent/${path}`, {
    method: init.body === undefined ? "GET" : "POST",
    headers: {
      ...(init.bearer ? { Authorization: `Bearer ${init.bearer}` } : {}),
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Record<string, unknown> };
}

const attest = (method: "enroll_token" | "device_credential", credential: string) =>
  agent("attest", { body: { method, credential } });

const deviceRow = (page: Page, name: string) => page.getByRole("row").filter({ hasText: name });

test("a member adds a Mac for themselves and gets its enroll command once", async ({
  page,
}, testInfo) => {
  await signIn(page, member);
  await page.goto("/devices");
  await page.getByRole("button", { name: "Add a Mac" }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Add a Mac" })).toBeVisible();
  // A member adds only for themselves, so there is no owner to pick.
  await expect(dialog.getByLabel("Owner")).toHaveCount(0);
  await dialog.getByLabel("Name").fill(MAC_NAME);
  await shot(page, testInfo, "01-add-mac-dialog-member");
  await dialog.getByRole("button", { name: "Add Mac" }).click();

  await expect(dialog.getByRole("heading", { name: "Run this on the Mac" })).toBeVisible();
  const command = (await dialog.locator("pre").first().textContent())?.trim() ?? "";
  const match = command.match(
    /^curl -fsSL '(http[^']+)\/install\/mac\.sh' \| sudo sh -s -- '(cet_[A-Za-z0-9_-]+)'$/,
  );
  expect(match, `unexpected command: ${command}`).not.toBeNull();
  expect(match?.[1]).toBe(e2eConfig.controlPlaneUrl);
  enrollToken = match?.[2] ?? "";
  await expect(dialog.getByText("The command works once.")).toBeVisible();
  await expect(dialog.getByText(/It expires on .+, 7 days from now\./)).toBeVisible();
  await expect(dialog.getByText("It is shown only now.", { exact: false })).toBeVisible();
  await shot(page, testInfo, "02-add-mac-command");

  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(page).toHaveURL(/\/devices\/[0-9a-f-]+$/);
  deviceId = page.url().split("/").pop() ?? "";
  // Shown once: the device page never shows the token again.
  await expect(page.getByRole("heading", { name: MAC_NAME })).toBeVisible();
  await expect(page.getByText(enrollToken)).toHaveCount(0);

  await page.goto("/devices");
  const row = deviceRow(page, MAC_NAME);
  await expect(row.getByText("Mac", { exact: true })).toBeVisible();
  await expect(row.getByText("Waiting for first check-in")).toBeVisible();
  await shot(page, testInfo, "03-devices-list-waiting");
});

test("after its agent enrolls and reports, the Mac page shows what the Mac said and nothing cloud", async ({
  page,
}, testInfo) => {
  const attested = await attest("enroll_token", enrollToken);
  expect(attested.status).toBe(200);
  expect(attested.body.machineId).toBe(deviceId);
  deviceCredential = attested.body.deviceCredential as string;
  expect(deviceCredential.startsWith("cdc_")).toBe(true);
  const bearer = attested.body.bearerToken as string;

  expect((await agent("poll", { bearer })).status).toBe(200);
  const reported = await agent("report", {
    bearer,
    body: {
      agentVersion: "e2e",
      observedAt: new Date().toISOString(),
      openPorts: [],
      configState: { runningAccessMethods: [] },
      posture: MAC_POSTURE,
      ...MAC_INVENTORY,
    },
  });
  expect(reported.status).toBe(200);

  // The token is spent: a second attest with it is refused.
  expect((await attest("enroll_token", enrollToken)).status).toBe(401);

  await signIn(page, member);
  // A Mac has no snapshots, so its page must not ask for the snapshot list.
  const snapshotCalls: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/v1/archive/snapshots")) snapshotCalls.push(request.url());
  });
  await page.goto(`/devices/${deviceId}`);
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { name: MAC_NAME })).toBeVisible();

  // The identity card: what the agent reported, and who added it.
  const props = main.locator("dl").first();
  await expect(props.getByText("Serial number")).toBeVisible();
  await expect(props.getByText(MAC_POSTURE.serialNumber)).toBeVisible();
  await expect(props.getByText(MAC_POSTURE.model)).toBeVisible();
  await expect(props.getByText("macOS version")).toBeVisible();
  await expect(props.getByText(MAC_POSTURE.osVersion, { exact: true })).toBeVisible();
  await expect(props.getByText("Added by")).toBeVisible();
  // The member is both owner and the one who added it.
  await expect(props.getByText(member.email)).toHaveCount(2);

  // The posture card, with the Mac-only rows.
  await expect(main.getByText("Security posture")).toBeVisible();
  // The identity card's list comes first, the posture card's second.
  const posture = main.locator("dl").nth(1);
  for (const label of ["SIP", "Gatekeeper", "Screen lock", "Serial", "Model", "Disk", "Firewall"]) {
    await expect(posture.getByText(label, { exact: true })).toBeVisible();
  }
  await expect(posture.getByText("macOS 27.2.1")).toBeVisible();
  await expect(posture.getByText("Encrypted")).toBeVisible();

  // Nothing that only a cloud device has.
  for (const name of ["Stop", "Start", "Restart", "Resize", "Upgrade", "Connect", "Files"]) {
    await expect(main.getByRole("button", { name, exact: true })).toHaveCount(0);
  }
  for (const name of ["Sessions", "Snapshots"]) {
    await expect(main.getByRole("tab", { name })).toHaveCount(0);
  }
  // A Mac scans its Homebrew formulae, so it keeps the vulnerabilities tab.
  await expect(main.getByRole("tab", { name: "Vulnerabilities" })).toHaveCount(1);
  for (const label of ["Provider", "Region", "Size", "Image", "Profile", "Last verified"]) {
    await expect(props.getByText(label, { exact: true })).toHaveCount(0);
  }
  await expect(main.getByText("Compute", { exact: true })).toHaveCount(0);
  await expect(main.getByText(/\bSSH\b/)).toHaveCount(0);
  await expect(main.getByText(/package/i)).toHaveCount(0);
  await shot(page, testInfo, "04-mac-page-member");
  expect(snapshotCalls).toEqual([]);

  // The packages table: what the Mac has. Only Homebrew packages can be installed or removed.
  await main.getByRole("tab", { name: "Manifest" }).click();
  await expect(main.getByText(/It installs and removes only Homebrew packages/)).toBeVisible();
  const table = main.getByRole("table");
  await expect(table.getByRole("row").filter({ hasText: "mac:com.google.Chrome" })).toBeVisible();
  await expect(table.getByRole("row").filter({ hasText: "brew:jq" })).toBeVisible();
  // Apple's apps and Homebrew's dependencies sit behind the toggle.
  await expect(table.getByText("mac:com.apple.Safari")).toHaveCount(0);
  await expect(table.getByText("brew:oniguruma")).toHaveCount(0);
  await main.getByLabel("Show Apple apps and dependencies (2)").check();
  await expect(table.getByRole("row").filter({ hasText: "mac:com.apple.Safari" })).toContainText(
    "Apple's own",
  );
  await expect(table.getByRole("row").filter({ hasText: "brew:oniguruma" })).toContainText(
    "dependency",
  );
  // The owner may ask to remove a Homebrew package; a Mac app has nothing to act on.
  await expect(main.getByRole("button", { name: /^Actions for mac:/ })).toHaveCount(0);
  await main.getByRole("button", { name: "Actions for brew:jq" }).click();
  await expect(page.getByRole("menuitem", { name: /Uninstall/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(main.getByRole("button", { name: "Add package" })).toHaveCount(0);
  await shot(page, testInfo, "04b-mac-packages-member");

  // The list: running now, posture OK.
  await page.goto("/devices");
  const row = deviceRow(page, MAC_NAME);
  await expect(row.getByText("Running")).toBeVisible();
  await expect(row.getByText("OK", { exact: true })).toBeVisible();
});

test("an admin sees the same Mac page, with only the admin tabs added", async ({
  page,
}, testInfo) => {
  await signIn(page, admin);
  await page.goto(`/devices/${deviceId}`);
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { name: MAC_NAME })).toBeVisible();
  await expect(main.getByRole("tab")).toHaveText([
    "Properties",
    "Manifest",
    "Compliance",
    "Vulnerabilities",
    "Activity",
  ]);
  for (const name of ["Stop", "Restart", "Resize", "Upgrade", "Connect", "Files"]) {
    await expect(main.getByRole("button", { name, exact: true })).toHaveCount(0);
  }
  // Archive is the owner's alone; an admin offboards the owner instead.
  await expect(main.getByRole("button", { name: "Archive" })).toHaveCount(0);
  await expect(main.getByRole("button", { name: "Report lost" })).toBeVisible();
  await shot(page, testInfo, "05-mac-page-admin");

  // The admin declares Chrome Allowed on this Mac. Ensure is not on offer for a Mac app, and
  // nothing in the row's menu installs or removes it.
  await main.getByRole("tab", { name: "Manifest" }).click();
  const chrome = main.getByRole("row").filter({ hasText: "mac:com.google.Chrome" });
  await chrome.getByLabel("Permission").click();
  await expect(page.getByRole("option", { name: /Ensure installed/ })).toBeDisabled();
  await expect(page.getByRole("option", { name: /Ensure latest version/ })).toBeDisabled();
  await page.getByRole("option", { name: "Allowed", exact: true }).click();
  await expect(chrome.getByText("This device only")).toBeVisible();
  await chrome.getByRole("button", { name: "Actions for mac:com.google.Chrome" }).click();
  await expect(page.getByRole("menuitem", { name: /Install|Uninstall/ })).toHaveCount(0);
  await expect(page.getByRole("menuitem", { name: /Remove from this device/ })).toBeVisible();
  await page.keyboard.press("Escape");
  // A Homebrew package can be ensured. Looked at, not picked: brew:jq stays undeclared.
  const jq = main.getByRole("row").filter({ hasText: "brew:jq" });
  await jq.getByLabel("Permission").click();
  await expect(page.getByRole("option", { name: /Ensure installed/ })).toBeEnabled();
  await expect(page.getByRole("option", { name: /Ensure latest version/ })).toBeEnabled();
  await page.keyboard.press("Escape");
  await shot(page, testInfo, "05b-mac-packages-admin");

  // The compliance tab, read fresh: brew:jq is still undeclared, Chrome no longer is.
  await page.reload();
  await main.getByRole("tab", { name: "Compliance" }).click();
  await expect(main.getByText(/brew:jq/)).toBeVisible();
  await expect(main.getByText(/mac:com\.google\.Chrome/)).toHaveCount(0);
});

test("the Mac's vulnerabilities: Scan now, answered by brew vulns, Homebrew formulae only", async ({
  page,
}, testInfo) => {
  // An admin turned scanning on for the org.
  const { client, db } = connect();
  try {
    await db.insert(schema.settingValues).values({
      scopeType: "org",
      scopeId: orgId,
      key: "security.vulnerabilityScan.enabled",
      value: true,
      source: "org",
    });
  } finally {
    await client.end();
  }

  await signIn(page, member);
  await page.goto(`/devices/${deviceId}`);
  const main = page.getByRole("main");
  await main.getByRole("tab", { name: "Vulnerabilities" }).click();
  await expect(main.getByText("Never scanned")).toBeVisible();
  await main.getByRole("button", { name: "Scan now" }).click();
  await expect(main.getByText(/Scan requested/)).toBeVisible();

  // The Mac's agent: the poll carries the request and no scanner to install, and the scan
  // (brew vulns, as Homebrew's owner) answers it.
  const attested = await attest("device_credential", deviceCredential);
  expect(attested.status).toBe(200);
  const bearer = attested.body.bearerToken as string;
  const poll = await agent("poll", { bearer });
  expect(poll.status).toBe(200);
  const requestId = (poll.body.scanRequest as { id: string }).id;
  const settings = poll.body.settings as { vulnerabilityScan: { release: unknown } };
  expect(settings.vulnerabilityScan.release).toBeNull();
  const now = new Date().toISOString();
  const reported = await agent("report", {
    bearer,
    body: {
      agentVersion: "e2e",
      observedAt: now,
      openPorts: [],
      configState: { runningAccessMethods: [] },
      posture: MAC_POSTURE,
      ...MAC_INVENTORY,
      vulnerabilityScan: {
        scanId: randomUUID(),
        scanner: "brew-vulns",
        scannerVersion: "7.0.17",
        scope: "os",
        startedAt: now,
        finishedAt: now,
        outcome: "completed",
        dbBuiltAt: now,
        truncated: false,
        findings: [
          {
            vulnerabilityId: "CVE-2026-32316",
            ecosystem: "brew",
            packageName: "brew:jq",
            installedVersion: "1.8.1",
            fixedVersion: null,
            severity: "high",
          },
        ],
        coverage: { checked: 178, skipped: 82, approximate: 4 },
        requestId,
      },
    },
  });
  expect(reported.status).toBe(200);

  await page.reload();
  await main.getByRole("tab", { name: "Vulnerabilities" }).click();
  await expect(main.getByText("Up to date")).toBeVisible();
  await expect(main.getByText("brew vulns (Homebrew 7.0.17)")).toBeVisible();
  await expect(main.getByText("OSV.dev, read live at each scan")).toBeVisible();
  await expect(
    main.getByText("178 formulae checked, 82 not checked, 4 judged by the current formula"),
  ).toBeVisible();
  await expect(main.getByText(/Homebrew formulae only/)).toBeVisible();
  await expect(main.getByText(/Apps and casks are not scanned/)).toBeVisible();
  await expect(main.getByRole("row").filter({ hasText: "brew:jq" })).toContainText(
    "CVE-2026-32316",
  );
  await expect(main.getByText("Not installed")).toHaveCount(0);
  await shot(page, testInfo, "05b-mac-vulnerabilities");
});

test("reporting the Mac lost cuts its agent off; marking it found asks for a new token", async ({
  page,
}, testInfo) => {
  await signIn(page, member);
  await page.goto(`/devices/${deviceId}`);
  const main = page.getByRole("main");
  await main.getByRole("button", { name: "Report lost" }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: `Report ${MAC_NAME} lost?` })).toBeVisible();
  // The owner reports it: they are told they are signed out too.
  await expect(dialog.getByText(/That includes you, here\./)).toBeVisible();
  await shot(page, testInfo, "06-report-lost-confirm");
  await dialog.getByRole("button", { name: "Report lost" }).click();

  // Reporting their own Mac lost signs the owner out everywhere, this browser included.
  await expect(page).toHaveURL(/\/login/);

  // The agent's credential is revoked: its next attest is refused.
  expect((await attest("device_credential", deviceCredential)).status).toBe(401);

  await signIn(page, member);
  await page.goto("/devices");
  await expect(deviceRow(page, MAC_NAME).getByText("Lost", { exact: true })).toBeVisible();
  await shot(page, testInfo, "07-devices-list-lost");

  await page.goto(`/devices/${deviceId}`);
  await expect(main.getByText("Lost", { exact: true })).toBeVisible();
  await expect(main.getByText("Lost since")).toBeVisible();
  await expect(main.getByRole("button", { name: "Report lost" })).toHaveCount(0);
  // No new token while it is lost: the control plane refuses one until it is found.
  await expect(main.getByRole("button", { name: "Create enroll token" })).toBeDisabled();
  await expect(main.getByText(/no working credential/i)).toHaveCount(0);
  await shot(page, testInfo, "08-mac-page-lost");

  await main.getByRole("button", { name: "Mark found" }).click();
  await expect(dialog.getByRole("heading", { name: `Mark ${MAC_NAME} found?` })).toBeVisible();
  await expect(dialog.getByText(/new enroll token/)).toBeVisible();
  await shot(page, testInfo, "09-mark-found-confirm");
  await dialog.getByRole("button", { name: "Mark found" }).click();
  await expect(dialog).toHaveCount(0);

  await expect(main.getByText("Lost", { exact: true })).toHaveCount(0);
  await expect(main.getByText("Lost since")).toHaveCount(0);
  // Nothing was restored: the page says the Mac needs a new enroll token.
  await expect(main.getByText(/no working credential/i)).toBeVisible();
  await expect(main.getByText(/create an enroll token/i)).toBeVisible();
  await expect(main.getByRole("button", { name: "Create enroll token" })).toBeEnabled();
  await shot(page, testInfo, "10-mac-page-found");
  // Still cut off after it is found.
  expect((await attest("device_credential", deviceCredential)).status).toBe(401);

  await page.goto("/devices");
  await expect(deviceRow(page, MAC_NAME).getByText("Lost", { exact: true })).toHaveCount(0);
});

test("an admin adds a Mac for another person; a member cannot", async ({ page }, testInfo) => {
  await signIn(page, admin);
  await page.goto("/devices");
  await page.getByRole("button", { name: "Add a Mac" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Add a Mac" })).toBeVisible();
  await dialog.getByLabel("Owner").click();
  await page.getByRole("option", { name: other.email }).click();
  await dialog.getByLabel("Name").fill(ADMIN_MAC_NAME);
  await shot(page, testInfo, "11-add-mac-dialog-admin");
  await dialog.getByRole("button", { name: "Add Mac" }).click();
  await expect(dialog.getByRole("heading", { name: "Run this on the Mac" })).toBeVisible();
  await dialog.getByRole("button", { name: "Done" }).click();

  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { name: ADMIN_MAC_NAME })).toBeVisible();
  const props = main.locator("dl").first();
  // Owned by the other person, added by the admin.
  await expect(props.getByText(other.email)).toBeVisible();
  await expect(props.getByText(admin.email)).toBeVisible();

  await page.goto("/devices");
  const row = deviceRow(page, ADMIN_MAC_NAME);
  await expect(row.getByText(other.email)).toBeVisible();
  await expect(row.getByText("Waiting for first check-in")).toBeVisible();

  // A member: the dialog has no owner to pick (test 1), and the server refuses one anyway.
  await page.context().clearCookies();
  await signIn(page, member);
  const refused = await page.request.post(`${e2eConfig.controlPlaneUrl}/api/v1/devices/physical`, {
    headers: { Origin: e2eConfig.consoleUrl },
    data: { platform: "darwin", ownerPersonId: other.id },
  });
  expect(refused.status()).toBe(403);
  // And the member's list shows only their own Mac, not the one added for someone else.
  await page.goto("/devices");
  await expect(deviceRow(page, MAC_NAME)).toBeVisible();
  await expect(deviceRow(page, ADMIN_MAC_NAME)).toHaveCount(0);
});

test("the owner archives the Mac; it stays, behind the archived filter", async ({
  page,
}, testInfo) => {
  await signIn(page, member);
  await page.goto(`/devices/${deviceId}`);
  const main = page.getByRole("main");
  await main.getByRole("button", { name: "Archive" }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: `Archive ${MAC_NAME}?` })).toBeVisible();
  await expect(dialog.getByText(/Nothing on the Mac changes/)).toBeVisible();
  await shot(page, testInfo, "12-archive-confirm");
  await dialog.getByRole("button", { name: "Archive" }).click();
  await expect(
    dialog.getByText("Archived. Its access is revoked and the record stays."),
  ).toBeVisible();
  // The footer's Close, not the corner X, which has the same name.
  await dialog.getByRole("button", { name: "Close" }).first().click();

  await expect(main.getByText("Archived", { exact: true })).toBeVisible();
  await expect(main.getByRole("button", { name: "Archive" })).toBeDisabled();
  await expect(main.getByRole("button", { name: "Report lost" })).toHaveCount(0);
  await shot(page, testInfo, "13-mac-page-archived");

  await page.goto("/devices");
  await expect(page.getByRole("heading", { name: "Devices" })).toBeVisible();
  await expect(deviceRow(page, MAC_NAME)).toHaveCount(0);
  await page.getByRole("button", { name: "Show archived" }).click();
  await expect(deviceRow(page, MAC_NAME).getByText("Archived", { exact: true })).toBeVisible();
  await shot(page, testInfo, "14-devices-list-archived");
});
