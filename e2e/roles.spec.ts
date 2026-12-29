/**
 * End-to-end role workflows against the seeded demo (npm run setup).
 * Credentials are read from the git-ignored .data/demo-credentials.txt.
 */
import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import { totpCode } from "../src/server/crypto";

function cred(email: string) {
  const line = fs.readFileSync(".data/demo-credentials.txt", "utf8").split(/\r?\n/).find((l) => l.split(/\s+/)[1] === email)!;
  const parts = line.split(/\s+/);
  return { password: parts[2], secret: line.match(/TOTP secret: (\w+)/)?.[1] };
}

async function signIn(page: Page, email: string) {
  const c = cred(email);
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.locator('input[name="password"]').fill(c.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  if (c.secret) {
    await page.waitForURL(/\/mfa/);
    await page.locator('input[name="code"]').fill(totpCode(c.secret));
    await page.getByRole("button", { name: "Verify" }).click();
  }
}

test("admin sees the command centre and approval queue", async ({ page }) => {
  await signIn(page, "admin@investorscircle.test");
  await expect(page.getByRole("heading", { name: "Command centre" })).toBeVisible();
  await page.getByRole("link", { name: /Approvals/ }).first().click();
  await expect(page.getByRole("heading", { name: "Approvals" })).toBeVisible();
});

test("investor sees only their own data and can download a reconciled statement", async ({ page }) => {
  await signIn(page, "meera@investor.test");
  await expect(page.getByText("Total capital advanced")).toBeVisible();
  await page.goto("/portal/statements?period=all");
  await expect(page.getByText("Reconciled to the ledger")).toBeVisible();
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "CSV" }).click()]);
  expect(download.suggestedFilename()).toMatch(/^statement-INV-/);
  const res = await page.request.get("/admin/overview", { maxRedirects: 0 });
  expect([302, 303, 307]).toContain(res.status());
});

test("coordinator is limited to assigned investors", async ({ page }) => {
  await signIn(page, "rohan@investorscircle.test");
  await expect(page.getByRole("heading", { name: "My portfolio" })).toBeVisible();
  await page.goto("/coordinator/investors");
  await expect(page.getByText("Lotus Family Office")).toHaveCount(0);
  const denied = await page.request.post("/api/v1/assignments", { data: {}, headers: { Origin: "http://localhost:3000" } });
  expect(denied.status()).toBe(403);
});

test("unassigned coordinator gets an explicit empty state", async ({ page }) => {
  await signIn(page, "kabir@investorscircle.test");
  await expect(page.getByText("You have no assigned investors")).toBeVisible();
});
