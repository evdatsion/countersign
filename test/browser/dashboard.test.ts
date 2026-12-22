import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { chromium, type Browser, type Page } from "playwright-core";
import axe from "axe-core";
import { openDb, type Db } from "../../src/hub/db/open.ts";
import { createProject, type Project } from "../../src/hub/db/repo/projects.ts";
import { seedDefaultRoles } from "../../src/hub/db/repo/roles.ts";
import { createMember, type Member } from "../../src/hub/db/repo/members.ts";
import { createAgent, type CreatedAgent } from "../../src/hub/db/repo/agents.ts";
import { createInvite, acceptInvite } from "../../src/hub/dashboard/auth.ts";
import { createHubServer } from "../../src/hub/http/server.ts";

/**
 * Browser tests of the dashboard (book section 9 Phase 6): the full loop through the real
 * UI in headless Chromium, plus an automated WCAG 2.1 AA scan of every screen.
 * Set CHROME_PATH to use an installed Chrome; otherwise Playwright's Chromium is used.
 */

const PW = "a long enough password";

interface Hub {
  db: Db;
  server: Server;
  base: string;
  project: Project;
  leadInvite: string;
  engineer: Member;
  engAgent: CreatedAgent;
}

let browser: Browser;
let hub: Hub;

async function startHub(): Promise<Hub> {
  const db = openDb(":memory:");
  const project = createProject(db, "Demo", "owner");
  seedDefaultRoles(db, project.id);
  const lead = createMember(db, { projectId: project.id, displayName: "Lena", humanRole: "lead" }, "owner");
  const engineer = createMember(db, { projectId: project.id, displayName: "Eli", humanRole: "engineer" }, "owner");
  acceptInvite(db, createInvite(db, engineer.id, "owner").token, "eli", PW);
  const engAgent = createAgent(db, { projectId: project.id, memberId: engineer.id, kind: "interactive", role: "engineer" }, "owner");
  const leadInvite = createInvite(db, lead.id, "owner").token;
  const { server } = createHubServer(db);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return { db, server, base, project, leadInvite, engineer, engAgent };
}

async function agent(token: string, path: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(hub.base + path, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return (await res.json()) as Record<string, unknown>;
}

/** Run axe-core's WCAG 2.1 A/AA rules on the current page and fail on any violation. */
async function expectAccessible(page: Page, screen: string): Promise<void> {
  await page.evaluate(axe.source);
  const violations = await page.evaluate(async () => {
    // Runs in the page; the test's own tsconfig has no DOM types, so reach axe via globalThis.
    const w = globalThis as unknown as { axe: typeof axe };
    const result = await w.axe.run("html", {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
    });
    return result.violations.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(" ")).join(", ")})`);
  });
  assert.deepEqual(violations, [], `accessibility problems on ${screen}`);
}

async function noSideScroll(page: Page, screen: string): Promise<void> {
  const [scroll, width] = await page.evaluate(() => {
    const g = globalThis as unknown as { innerWidth: number; document: { documentElement: { scrollWidth: number } } };
    return [g.document.documentElement.scrollWidth, g.innerWidth];
  });
  assert.ok(scroll <= width, `${screen} scrolls sideways at phone width (${String(scroll)} > ${String(width)})`);
}

before(async () => {
  hub = await startHub();
  browser = await chromium.launch(process.env["CHROME_PATH"] ? { executablePath: process.env["CHROME_PATH"] } : {});
});

after(async () => {
  await browser.close();
  hub.server.close();
});

test("full loop: invite, live escalation, ruling, lesson approval, tokens, audit, log out", async () => {
  // bypassCSP only lets the test inject axe-core; the page itself is unchanged.
  const context = await browser.newContext({ bypassCSP: true });
  const page = await context.newPage();
  const alerts: string[] = [];
  page.on("dialog", (d) => {
    if (d.type() === "alert") alerts.push(d.message());
    void d.accept();
  });

  // 1. The lead opens the invite link and chooses a login.
  await page.goto(`${hub.base}/#/invite/${hub.leadInvite}`);
  await page.getByRole("heading", { name: "Set up your login" }).waitFor();
  await expectAccessible(page, "invite");
  await page.getByLabel("Choose a login").fill("lena");
  await page.getByLabel("Choose a password").fill(PW);
  await page.getByLabel("Type the password again").fill(PW);
  await page.getByRole("button", { name: "Create my login and open the dashboard" }).click();
  await page.getByRole("heading", { name: "Your projects" }).waitFor();
  assert.ok(!page.url().includes(hub.leadInvite), "the invite token leaves the address bar");
  await expectAccessible(page, "projects");

  // 2. Open the project: nothing needs the lead yet.
  await page.getByRole("link", { name: "Open Demo" }).click();
  await page.getByText("No escalations are waiting.").waitFor();
  await expectAccessible(page, "needs you (empty)");

  // 3. An agent asks, citing a team decision, and escalates. The page updates by itself.
  const asked = await agent(hub.engAgent.token, "/api/ask", {
    toRole: "lead",
    subject: "Database choice",
    body: "Which database? <img src=x onerror=alert(1)>",
    cohortRefs: ["dec-42"],
    refs: [{ path: "src/db.ts", lines: "10-20" }],
  });
  const threadId = asked["threadId"] as string;
  await agent(hub.engAgent.token, "/api/escalations", { threadId, reason: "We need a person to pick the database" });
  await page.getByRole("heading", { name: "We need a person to pick the database" }).waitFor();
  await expectAccessible(page, "needs you (escalation)");

  // 4. The thread shows the message as text, the code reference and the Cohort reference explained.
  await page.getByRole("link", { name: "Read the thread" }).click();
  await page.getByRole("heading", { name: "Database choice" }).waitFor();
  await page.getByText("Which database? <img src=x onerror=alert(1)>").waitFor();
  assert.equal(await page.locator("main img").count(), 0, "message text never becomes markup");
  await page.getByText("Based on team decisions").waitFor();
  await page.getByText("dec-42").waitFor();
  await page.getByText("src/db.ts:10-20").waitFor();
  await page.getByText("Eli's agent (engineer)").waitFor();
  await expectAccessible(page, "thread");

  // 5. The lead rules; the ruling reaches the agent and becomes a lesson draft to approve.
  await page.getByLabel("Your ruling").fill("Use SQLite for the hub.");
  await page.getByRole("button", { name: "Send ruling and close the escalation" }).click();
  await page.getByRole("link", { name: /Needs you/ }).click();
  await page.getByText("From a person's ruling on an escalation").waitFor();
  await page.getByRole("button", { name: "Approve for team memory" }).click();
  await page.getByText("No lessons are waiting.").waitFor();
  const inbox = await fetch(`${hub.base}/api/inbox`, { headers: { authorization: `Bearer ${hub.engAgent.token}` } });
  const messages = ((await inbox.json()) as { messages: { type: string; body: string }[] }).messages;
  assert.ok(messages.some((m) => m.type === "escalation_note" && m.body === "Use SQLite for the hub."));

  // 6. People and agents: add a person, create a token, revoke it.
  await page.getByRole("link", { name: "People and agents" }).click();
  await page.getByRole("heading", { name: "People and agents" }).waitFor();
  await expectAccessible(page, "people");
  await page.getByLabel("Name").fill("Nia");
  await page.getByRole("button", { name: "Add person and create invite link" }).click();
  await page.getByRole("heading", { name: "Invite link (shown once)" }).waitFor();
  const link = (await page.locator(".secret").textContent()) ?? "";
  assert.match(link, /\/#\/invite\/inv_/);
  await page.getByText("Manage Eli").click();
  await page.getByRole("button", { name: "Create an agent token" }).click();
  await page.getByRole("heading", { name: "New agent token (shown once)" }).waitFor();
  const token = (await page.locator(".secret").textContent()) ?? "";
  assert.match(token, /^cs_/);
  const before = await page.getByRole("button", { name: /^Revoke engineer token$/ }).count();
  await page.getByRole("button", { name: /^Revoke engineer token$/ }).last().click();
  await page.getByText("Token revoked.").waitFor();
  assert.equal(await page.getByRole("button", { name: /^Revoke engineer token$/ }).count(), before - 1);
  const refused = await fetch(`${hub.base}/api/inbox`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(refused.status, 401);

  // 7. Audit and settings.
  await page.getByRole("link", { name: "Audit log" }).click();
  await page.getByText("settled an escalation with a ruling").first().waitFor();
  await expectAccessible(page, "audit");
  await page.getByRole("link", { name: "Settings" }).click();
  await page.getByLabel("Messages per agent per hour").fill("20");
  await page.getByRole("button", { name: "Save: Messages per agent per hour" }).click();
  await page.getByText("Limit saved.").waitFor({ state: "attached" });
  await page.getByLabel("Days to keep a thread after its last message").fill("90");
  await page.getByRole("button", { name: "Save keeping time" }).click();
  await page.getByText("Keeping time saved.").waitFor({ state: "attached" });
  await expectAccessible(page, "settings");

  // 8. Export a thread, then delete it.
  await agent(hub.engAgent.token, "/api/ask", { toRole: "lead", subject: "Short lived", body: "Delete me",
    refs: [{ path: "src/long.ts", excerpt: "const a = 1;\n<img src=x onerror=alert(1)>" }],
    gateReport: { ok: true, trimmedExcerpts: ["src/long.ts"] } });
  await page.getByRole("link", { name: "Threads" }).click();
  await page.getByRole("link", { name: "Short lived" }).click();
  await page.getByText("long code from src/long.ts was shortened").waitFor();
  await page.getByText("<img src=x onerror=alert(1)>").waitFor(); // what was sent is shown, as text
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export this thread" }).click()]);
  assert.match(download.suggestedFilename(), /^thr-.+\.json$/);
  await page.getByRole("button", { name: "Archive this thread" }).click();
  await page.getByRole("button", { name: "Move back to all threads" }).waitFor();
  await page.getByRole("link", { name: "Back to all threads" }).click();
  await page.getByRole("link", { name: "Database choice" }).waitFor();
  assert.equal(await page.getByRole("link", { name: "Short lived" }).count(), 0, "archived threads are not in the main list");
  await page.getByRole("link", { name: "Show archived threads" }).click();
  await page.getByRole("link", { name: "Short lived" }).waitFor();
  await expectAccessible(page, "archived threads");
  await page.getByRole("link", { name: "Short lived" }).click();
  await page.getByRole("button", { name: "Delete this thread" }).click();
  await page.getByRole("link", { name: "Database choice" }).waitFor();
  assert.equal(await page.getByRole("link", { name: "Short lived" }).count(), 0);

  // 9. Log out.
  await page.getByRole("button", { name: "Log out" }).click();
  await page.getByRole("heading", { name: "Log in" }).waitFor();
  await expectAccessible(page, "login");
  assert.deepEqual(alerts, [], "no script from message text ever ran");
  await context.close();
});

test("an engineer can read but sees no decision buttons", async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const asked = await agent(hub.engAgent.token, "/api/ask", { toRole: "lead", body: "Another question" });
  await agent(hub.engAgent.token, "/api/escalations", { threadId: asked["threadId"], reason: "Second escalation" });
  await page.goto(`${hub.base}/#/login`);
  await page.getByLabel("Login").fill("eli");
  await page.getByLabel("Password").fill(PW);
  await page.getByRole("button", { name: "Log in" }).click();
  await page.getByRole("link", { name: "Open Demo" }).click();
  await page.getByRole("heading", { name: "Second escalation" }).waitFor();
  await page.getByText("Only a lead of this project can decide these.").waitFor();
  assert.equal(await page.getByRole("button", { name: "Send ruling and close the escalation" }).count(), 0);
  await page.getByRole("link", { name: "People and agents" }).click();
  await page.getByRole("heading", { name: "People and agents" }).waitFor();
  assert.equal(await page.getByRole("button", { name: /Revoke/ }).count(), 0);
  await context.close();
});

test("a contradicted done report shows its evidence and its lesson draft", async () => {
  const context = await browser.newContext({ bypassCSP: true });
  const page = await context.newPage();
  await agent(hub.engAgent.token, "/api/done-reports", {
    summary: "Added the retry policy.",
    done: ["retry()"],
    notDone: [],
    tests: [{ command: "npm test", result: "passed" }],
    filesChanged: ["src/retry.ts"],
    doneCheck: {
      base: "0123456789abcdef0123456789abcdef01234567",
      filesChecked: 2,
      findings: [{ ruleId: "POD001", severity: "block", file: "src/retry.test.ts", line: 12, message: 'removed test "<b>gives up</b>"' }],
      omitted: 0,
      testRun: { command: "npm test", total: 9, skipped: 1, failed: 2, failedNames: ["retries twice", "waits longer"] },
      problems: [],
    },
  });
  await page.goto(`${hub.base}/#/login`);
  await page.getByLabel("Login").fill("eli");
  await page.getByLabel("Password").fill(PW);
  await page.getByRole("button", { name: "Log in" }).click();
  await page.getByRole("link", { name: "Open Demo" }).click();
  await page.getByText("From a done report the checks contradicted").waitFor();
  await page.getByRole("link", { name: "Done reports" }).click();
  await page.getByText("Contradicted by the checks").waitFor();
  await expectAccessible(page, "done reports");
  await page.getByRole("link", { name: "Added the retry policy." }).click();
  await page.getByRole("heading", { name: "What the checks found" }).waitFor();
  await page.getByText("6 passed, 2 failed, 1 skipped.").waitFor();
  await page.getByText("src/retry.test.ts:12", { exact: true }).waitFor();
  assert.equal(await page.locator("main b").count(), 0, "evidence text never becomes markup");
  await expectAccessible(page, "done report evidence");
  await context.close();
});

test("works at phone width without sideways scrolling", async () => {
  const context = await browser.newContext({ viewport: { width: 375, height: 740 }, bypassCSP: true });
  const page = await context.newPage();
  await page.goto(`${hub.base}/#/login`);
  await page.getByLabel("Login").fill("eli");
  await page.getByLabel("Password").fill(PW);
  await page.getByRole("button", { name: "Log in" }).click();
  await page.getByRole("link", { name: "Open Demo" }).click();
  const p = `#/p/${hub.project.id}`;
  for (const [section, heading] of [
    ["needs", /Needs you/],
    ["threads", /Threads/],
    ["done", /Done reports/],
    ["people", /People and agents/],
    ["audit", /Audit log/],
    ["settings", /Settings/],
  ] as const) {
    await page.goto(`${hub.base}/${p}/${section}`);
    await page.getByRole("heading", { level: 1, name: heading }).waitFor();
    await noSideScroll(page, section);
    await expectAccessible(page, `${section} (phone)`);
  }
  await context.close();
});

test("a wrong password shows an error the screen reader announces", async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${hub.base}/`);
  await page.getByLabel("Login").fill("eli");
  await page.getByLabel("Password").fill("not the password");
  await page.getByRole("button", { name: "Log in" }).click();
  await page.getByRole("alert").filter({ hasText: "wrong login or password" }).waitFor();
  await context.close();
});
