import assert from "node:assert/strict";
import { chromium } from "playwright";

const origin = process.env.FIMRA_DEMO_ORIGIN ?? "http://127.0.0.1:18305";
const notice = "Shared demo with made-up data. Use only made-up details: anyone signed in with the same role can see and change what you enter. Demo data resets every night.";
const browser = await chromium.launch({ args: ["--enable-unsafe-swiftshader"] });

try {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", entry => {
    if (entry.type() === "error" && /Content Security Policy/.test(entry.text())) errors.push(entry.text());
  });
  await page.goto(origin);
  await page.getByText(notice, { exact: true }).waitFor();
  assert.equal(await page.getByRole("link", { name: "Demo privacy notice" }).getAttribute("href"), "https://fimra.cloud/privacy/#demo");
  assert.equal(await page.getByRole("link", { name: "Source code" }).getAttribute("href"), "https://github.com/santhoshbalaji/open-fimra");
  await page.getByText("state.admin", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.locator("#kc-header").getByText(notice, { exact: true }).waitFor();
  await page.locator("#username").fill("state.admin");
  await page.locator("#password").fill("demo");
  const me = page.waitForResponse(response => new URL(response.url()).pathname === "/api/v1/me");
  await page.locator("#kc-login").click();
  assert.equal((await me).status(), 200, "The API accepts the browser session");
  await page.getByText("Demo State", { exact: true }).first().waitFor();
  await page.getByText(notice, { exact: true }).waitFor();

  await page.getByRole("button", { name: /Demo State Administrator/ }).click();
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  await page.getByRole("heading", { name: "You signed out" }).waitFor();
  assert.deepEqual(errors, []);
  console.log("Agency demo sign-in, workspace and sign-out passed.");
} finally {
  await browser.close();
}
