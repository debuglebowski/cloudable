import { randomUUID } from "node:crypto";
import { type Page, expect, test } from "@playwright/test";
import { eq, inArray } from "drizzle-orm";
import { e2eConfig } from "../setup/config";
import { connect, schema } from "../setup/db";
import { E2E_PASSWORD } from "../setup/global-setup";

/**
 * SCIM through the console (docs/access.md, "SCIM provisioning"). An admin creates a SCIM token
 * on Integrations, the test provisions a person with it the way Microsoft Entra ID does, and
 * People shows them as synced from Entra, with their email and status read-only.
 *
 * Seeds its own org, like mac-devices.spec.ts.
 */
test.describe.configure({ mode: "serial" });

const suffix = randomUUID().slice(0, 8);
let orgId = "";
let admin = { id: "", email: "", authUserId: "" };
let scimToken = "";
const synced = `ada-${suffix}@cloudable.test`;

test.beforeAll(async () => {
  const { client, db } = connect();
  try {
    const [org] = await db
      .insert(schema.orgs)
      .values({ name: `scim-e2e-${randomUUID()}` })
      .returning();
    if (!org) throw new Error("seed failed");
    orgId = org.id;
    const email = `scim-admin-${randomUUID()}@cloudable.test`;
    const [row] = await db
      .insert(schema.people)
      .values({ orgId, email, source: "manual", active: true, role: "admin" })
      .returning();
    if (!row) throw new Error("seed failed");
    const res = await fetch(`${e2eConfig.controlPlaneUrl}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: e2eConfig.consoleUrl },
      body: JSON.stringify({ email, password: E2E_PASSWORD, name: "SCIM admin" }),
    });
    if (!res.ok) throw new Error(`sign-up failed: ${res.status} ${await res.text()}`);
    const authUserId = ((await res.json()) as { user: { id: string } }).user.id;
    admin = { id: row.id, email, authUserId };
  } finally {
    await client.end();
  }
});

/** Deletes exactly what this spec made, in FK order. */
test.afterAll(async () => {
  if (!orgId) return;
  const { client, db } = connect();
  try {
    await db.delete(schema.scimTokens).where(eq(schema.scimTokens.orgId, orgId));
    await db.delete(schema.events).where(eq(schema.events.orgId, orgId));
    if (admin.authUserId) {
      await db.delete(schema.authUser).where(inArray(schema.authUser.id, [admin.authUserId]));
    }
    await db.delete(schema.people).where(eq(schema.people.orgId, orgId));
    await db.delete(schema.orgs).where(eq(schema.orgs.id, orgId));
  } finally {
    await client.end();
  }
});

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(admin.email);
  await page.getByLabel("Password").fill(E2E_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/(devices)?$/);
}

test("an admin creates a SCIM token and sees it once", async ({ page }) => {
  await signIn(page);
  await page.goto("/integrations");
  const section = page.getByTestId("scim-section");
  await expect(section.getByText("Directory sync (SCIM)")).toBeVisible();
  await expect(section.getByText("/scim/v2")).toBeVisible();
  await section.getByRole("button", { name: "Create token" }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "SCIM token created" })).toBeVisible();
  const blocks = dialog.locator("pre");
  await expect(blocks.nth(0)).toContainText("/scim/v2");
  scimToken = (await blocks.nth(1).textContent())?.trim() ?? "";
  expect(scimToken).toMatch(/^cst_[A-Za-z0-9_-]{43}$/);
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(section.getByText("active")).toBeVisible();
});

test("a person Entra provisions shows as synced from Entra", async ({ page }) => {
  // What Entra sends on its first cycle, with the default attribute mappings.
  const res = await fetch(`${e2eConfig.controlPlaneUrl}/scim/v2/Users`, {
    method: "POST",
    headers: { Authorization: `Bearer ${scimToken}`, "Content-Type": "application/scim+json" },
    body: JSON.stringify({
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
      externalId: randomUUID(),
      userName: synced,
      active: true,
      displayName: "Ada Lovelace",
      emails: [{ primary: true, type: "work", value: synced }],
    }),
  });
  expect(res.status).toBe(201);

  await signIn(page);
  await page.goto("/people");
  const row = page.getByRole("row").filter({ hasText: synced });
  await expect(row.getByText("Synced from Entra")).toBeVisible();
  await expect(row.getByText("Ada Lovelace")).toBeVisible();
  await expect(row.getByText("Managed in Entra")).toBeVisible();
  await expect(row.getByRole("button", { name: "Deactivate" })).toHaveCount(0);

  // Integrations now shows when Entra last called.
  await page.goto("/integrations");
  const lastSync = page.getByTestId("scim-section").locator("p", { hasText: "Last sync:" });
  await expect(lastSync).toBeVisible();
  await expect(lastSync).not.toContainText("never");
});
