import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.CARERELAY_PLAYWRIGHT || "playwright");
const base = process.env.CARERELAY_BROWSER_URL || "http://127.0.0.1:5000";
const password = "DemoPass123!";

test("all roles can complete intake, handover, and confirmation workflows", { timeout: 180_000 }, async (t) => {
  const browser = await chromium.launch(process.env.CARERELAY_CHROME ? { executablePath: process.env.CARERELAY_CHROME } : {});
  const errors = [];
  async function signIn(email, heading, viewport = { width: 1280, height: 800 }) {
    const page = await browser.newPage({ viewport });
    page.setDefaultTimeout(12_000);
    page.setDefaultNavigationTimeout(15_000);
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(base);
    await page.locator("#login-email").fill(email + "@demo.local");
    await page.locator("#login-password").fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("heading", { name: heading }).waitFor();
    t.diagnostic(email + " opened " + heading);
    return page;
  }
  try {
    const ria = await signIn("ria.counselling", "My requests");
    await ria.getByRole("button", { name: "Needs reply" }).click();
    await ria.getByRole("button", { name: "Accept request" }).waitFor();

    const sam = await signIn("sam.counselling", "My requests");
    await sam.locator('.sidebar a[href="#/notifications"]').click();
    await sam.getByRole("link", { name: "Open request" }).click();
    await sam.getByRole("heading", { name: "Wellbeing check-in" }).waitFor();
    await sam.getByRole("button", { name: "Accept request" }).click();
    await sam.getByRole("button", { name: "Record delivery" }).click();
    await sam.getByLabel("Short delivery record").fill("Synthetic browser test delivery");
    await sam.getByRole("button", { name: "Mark delivered" }).click();
    await sam.getByText("Delivery recorded. The student’s confirmation is now pending.").waitFor();

    const noor = await signIn("noor.supervisor", "Decisions needed");
    assert.equal(await noor.getByRole("button", { name: "New case" }).count(), 0);
    await noor.getByRole("link", { name: "Recovery & review" }).click();
    await noor.getByRole("button", { name: "Record authorised reassignment" }).first().waitFor();

    const aarav = await signIn("aarav.student", "Hello, Aarav", { width: 375, height: 812 });
    const nextAction = aarav.getByRole("button", { name: "Review delivered support" });
    assert.equal(await nextAction.evaluate((element) => element.getBoundingClientRect().bottom <= innerHeight), true);
    await nextAction.press("Enter");
    assert.match(await aarav.evaluate(() => document.activeElement.id), /^support-/);
    await aarav.getByText("Your coordinator: Ada Coordinator").first().waitFor();
    const supportUrl = aarav.url();
    await aarav.getByRole("link", { name: "Skip to main content" }).press("Enter");
    assert.equal(aarav.url(), supportUrl);
    assert.equal(await aarav.evaluate(() => document.activeElement?.id), "main-content");
    await aarav.locator('header a[href="#/notifications"]').click();
    await aarav.locator('a[href="#/support/demo-sam-handover"]').click();
    const delivered = aarav.locator("#support-demo-sam-handover");
    await delivered.getByRole("heading", { name: "Wellbeing check-in" }).waitFor();
    assert.equal(await delivered.evaluate((element) => element === document.activeElement), true);
    await delivered.getByRole("button", { name: "Still need help" }).click();
    await aarav.getByRole("button", { name: "Send response" }).click();
    await delivered.getByText("Your coordinator has been notified and will review what support you still need.").waitFor();
    assert.equal(await aarav.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    const ada = await signIn("ada.coordinator", "Cases overview");
    await ada.locator('a[href="#/case/demo-case-aarav"]').first().click();
    await ada.locator("#commitment-demo-sam-handover").getByRole("button", { name: "Reopen support" }).waitFor();
    assert.equal(await ada.locator("#commitment-demo-delivered").getByRole("button", { name: "Close as unconfirmed" }).count(), 0);
    const overdue = ada.locator("#commitment-demo-close-unconfirmed");
    await overdue.getByRole("button", { name: "Close as unconfirmed" }).click();
    await ada.getByRole("button", { name: "Close unconfirmed" }).click();
    await overdue.getByText("Closed · no confirmation received", { exact: true }).first().waitFor();
    await aarav.goto(base + "/#/support/demo-delivered");
    const partial = aarav.locator("#support-demo-delivered");
    await partial.getByRole("button", { name: "Partly received" }).click();
    await aarav.getByRole("button", { name: "Send response" }).click();
    await partial.getByText("Your coordinator has been notified and will review what support you still need.").waitFor();

    await aarav.getByRole("button", { name: "Request support", exact: true }).click();
    const urgent = aarav.getByRole("link", { name: "Urgent help (opens a new tab)" });
    await urgent.waitFor();
    assert.equal(await urgent.getAttribute("href"), "#/help");
    await aarav.getByRole("button", { name: "Submit private request" }).click();
    const errorsBox = aarav.getByRole("region", { name: "Check the highlighted fields" });
    await errorsBox.getByRole("link", { name: /Subject:/ }).click();
    assert.equal(await aarav.evaluate(() => document.activeElement.id), "intake-title");
    const title = "Browser intake: workshop access";
    await aarav.getByLabel("Subject").fill(title);
    await aarav.getByLabel("What can we help with?").fill("Private browser intake details.");
    await aarav.getByRole("button", { name: "Submit private request" }).click();
    await aarav.getByRole("heading", { name: title }).waitFor();
    await aarav.getByRole("heading", { name: "Request sent" }).waitFor();
    assert.match(await aarav.locator("main").ariaSnapshot(), /Request receipt/);
    await aarav.getByText("Submitted", { exact: false }).first().waitFor();
    const receiptURL = aarav.url();
    await ada.getByRole("link", { name: "Student intake" }).click();
    await ada.getByRole("link", { name: title }).click();
    await ada.getByRole("button", { name: "Start review" }).click();
    await ada.getByRole("button", { name: "Open a case" }).waitFor();
    await ada.getByLabel("Private reply").fill("We can help coordinate workshop access.");
    await ada.getByRole("button", { name: "Send private reply" }).click();
    await ada.getByText("We can help coordinate workshop access.").waitFor();
    await aarav.reload();
    await aarav.getByText("We can help coordinate workshop access.").waitFor();
    await ada.getByRole("button", { name: "Open a case" }).click();
    await ada.getByLabel("Private case context").fill("Synthetic private case context.");
    await ada.getByLabel("Student-facing support label").fill("Workshop access appointment");
    await ada.getByLabel("Instructions for the department").fill("Arrange an accessible workshop appointment.");
    await ada.getByLabel("Department", { exact: true }).selectOption("academic");
    await ada.getByLabel("Department officer").selectOption("officer-academic-lee");
    await ada.getByRole("button", { name: "Create linked case" }).click();
    await ada.getByRole("link", { name: "Open the linked case" }).waitFor();
    assert.equal(aarav.url(), receiptURL);
    await aarav.reload();
    await aarav.getByRole("link", { name: "Open the linked case" }).click();
    await aarav.getByRole("heading", { name: "Workshop access appointment" }).waitFor();
    assert.doesNotMatch(await aarav.locator("main").innerText(), /Synthetic private case context|Arrange an accessible workshop appointment/);
    await aarav.getByRole("button", { name: "Contact your coordinator" }).click();
    await aarav.waitForURL(receiptURL + "/reply");
    await aarav.getByLabel("Private reply").waitFor();
    assert.equal(await aarav.evaluate(() => document.activeElement.id), "intake-reply");
    await aarav.getByLabel("Private reply").fill("Where should I check in?");
    await aarav.getByRole("button", { name: "Send private reply" }).click();
    await aarav.getByText("Where should I check in?").waitFor();
    await ada.getByRole("link", { name: "Student intake" }).click();
    await ada.getByRole("button", { name: "Waiting for my reply" }).click();
    await ada.locator(".queue-list").getByRole("link", { name: /Browser intake: workshop access/ }).waitFor();
    await ada.getByRole("link", { name: "Cases", exact: true }).click();
    await ada.getByRole("searchbox", { name: "Search cases" }).fill("workshop access");
    await ada.getByText(title, { exact: true }).waitFor();
    for (const width of [640, 320]) {
      await ada.setViewportSize({ width, height: 640 });
      assert.equal(await ada.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await ada.getByRole("searchbox", { name: "Search cases" }).waitFor();
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
