import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { chromium } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { findChromeBinary } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-captain-todo-"));
const config = new ConfigStore(home);
config.update({ piAuthPath: join(home, "no-auth"), piTiersPath: join(home, "no-tiers") });

const secretValue = "ct_live_secret_9f8e7d6c5b4a3210";
const secretScope = "cleo";
const secretName = "E8__VINSOLUTIONS_CALL_TRACKING_SECRET";
const linkSecretName = "VINSOLUTIONS_REVEAL_LINK";
const linkToken = "one-time-token-999";
const todoTitle = "Save VinSolutions Call Tracking secret";
const plainTodoTitle = "Sign in to Cox dealer portal";
const blockedSecretTitle = "Save backup webhook secret";
const staleSecretTitle = "Save rotated signing secret";
const escalationTitle = "Confirm dealer portal access";
const emptyActionsTitle = "Sign in with empty actions";
const helpTitle = "Sign in to the vendor portal";
const delegatedTitle = "Lane needs a signing token";
const savedAck = "Got it - E8__VINSOLUTIONS_CALL_TRACKING_SECRET is saved in Cleo secrets and ready for workers.";
const expiredAck = "Understood - I will ask for a fresh reveal link.";

let revealHits = 0;
let revealReferer: string | null = null;
const revealServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === `/reveal/${linkToken}`) {
      revealHits++;
      revealReferer = req.headers.get("referer");
      return new Response(`<!doctype html><html><body><h1>VinSolutions Secret Reveal</h1><code id="revealed">${secretValue}</code></body></html>`, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }
    return new Response("Not found", { status: 404 });
  },
});

const waitUntil = async (fn: () => boolean, label: string, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await Bun.sleep(30);
  }
  throw new Error(`Timed out waiting for: ${label}`);
};

const walkFiles = (dir: string, out: string[] = []): string[] => {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
};

let runtime: Awaited<ReturnType<typeof createFleetInstance>> | undefined;
let server: ReturnType<typeof startFleetHttpServer> | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

try {
  const seenModelPrompts: string[] = [];
  runtime = await createFleetInstance({
    fleetHome: home,
    peerDiscovery: () => [],
    pollIntervalMs: 30,
    wakeCoalesceMs: 10,
    minWakeGapMs: 10,
    beforeStart: (inst) => {
      inst.secretStore.set(secretScope, linkSecretName, `http://127.0.0.1:${revealServer.port}/reveal/${linkToken}`);
      inst.secretStore.set(secretScope, "BAD_LINK", "javascript:alert(1)");
      installFauxE2eProviders(inst.router.models, {
        scenario: (text, round) => {
          seenModelPrompts.push(text);
          if (text.includes("need the VinSolutions Call Tracking secret")) {
            if (round === 0) {
              return fauxAssistantMessage([
                fauxToolCall("bash", {
                  command: [
                    "fleet card create --ask",
                    `--title ${JSON.stringify(todoTitle)}`,
                    '--summary "VinSolutions requires a human check before revealing this one-time secret."',
                    '--step "Open the one-time VinSolutions link and pass the human check"',
                    '--step "Copy the secret and paste it into the field below"',
                    `--secret-scope ${secretScope}`,
                    `--secret-name ${secretName}`,
                    `--link-secret ${secretScope}:${linkSecretName}`,
                  ].join(" "),
                }),
              ], { stopReason: "toolUse" });
            }
            return fauxAssistantMessage("I added a to-do card to your Inbox so you can open the link and paste the secret straight into Fleet secrets.");
          }
          if (text.startsWith("Captain message from card ") && text.includes(todoTitle) && text.includes(secretName)) {
            return fauxAssistantMessage(savedAck);
          }
          if (text.startsWith("Captain message from card ") && text.includes(blockedSecretTitle) && text.includes("Link expired")) {
            return fauxAssistantMessage(expiredAck);
          }
          return undefined;
        },
      });
    },
  });
  server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  const baseUrl = `http://127.0.0.1:${server.port}`;

  const mateToken = runtime.mintAxiToken({ role: "mate", mateId: "firstmate" });
  const bad1 = await runtime.executeAxi(mateToken, ["card", "create", "--ask", "--title", "Bad", "--secret-name", "FOO"]);
  assert.equal(bad1.exitCode, 2, "Missing --secret-scope must fail");
  const bad2 = await runtime.executeAxi(mateToken, ["card", "create", "--ask", "--title", "Bad", "--secret-scope", "cleo"]);
  assert.equal(bad2.exitCode, 2, "Missing --secret-name must fail");
  const bad3 = await runtime.executeAxi(mateToken, ["card", "create", "--ask", "--title", "Bad", "--secret-scope", "cleo", "--secret-name", "bad-name"]);
  assert.equal(bad3.exitCode, 2, "Invalid secret name must fail");
  const bad4 = await runtime.executeAxi(mateToken, ["card", "create", "--ask", "--title", "Bad", "--link-secret", "no-colon"]);
  assert.equal(bad4.exitCode, 2, "Malformed --link-secret must fail");
  const bad5 = await runtime.executeAxi(mateToken, ["card", "create", "--ask", "--title", "Bad", "--link-secret", "cleo:MISSING_LINK"]);
  assert.match(bad5.stdout, /status: failed/u);
  assert.match(bad5.stdout, /was not found/u);
  const bad6 = await runtime.executeAxi(mateToken, ["card", "create", "--ask", "--title", "Bad", "--link-secret", "cleo:BAD_LINK"]);
  assert.match(bad6.stdout, /status: failed/u);
  assert.match(bad6.stdout, /valid http\(s\) URL/u);
  assert(!bad6.stdout.includes("javascript:alert"), "Error output must never echo secret value");

  await runtime.sendChatMessage("firstmate", "We need the VinSolutions Call Tracking secret from the one-time link.");
  await waitUntil(() => runtime!.cards.listInbox("active").some((c) => c.title === todoTitle), "First Mate emitted secret to-do card");
  const todoCard = runtime.cards.listInbox("active").find((c) => c.title === todoTitle)!;
  assert.equal(todoCard.cardUi?.todo?.secretRequest?.scope, secretScope);
  assert.equal(todoCard.cardUi?.todo?.secretRequest?.name, secretName);
  assert.equal(todoCard.cardUi?.todo?.secretLink?.scope, secretScope);
  assert.equal(todoCard.cardUi?.todo?.secretLink?.name, linkSecretName);
  assert.equal(revealHits, 0, "Reveal link must NOT be opened before the captain clicks");

  const openLinkUrl = `${baseUrl}/api/cards/${todoCard.id}/open-link?prompt=${todoCard.cardUi?.promptId}`;
  const getOpenLink = await fetch(openLinkUrl);
  assert.equal(getOpenLink.status, 405, "GET /open-link must be rejected to prevent prefetching one-time links");
  const crossOriginOpenLink = await fetch(openLinkUrl, {
    method: "POST",
    headers: { Origin: "https://evil.example" },
  });
  assert.equal(crossOriginOpenLink.status, 403, "Cross-origin POST /open-link must be rejected");
  const oldCredential = "old-credential-not-from-this-prompt";
  runtime.secretStore.set(secretScope, secretName, oldCredential);
  const forgedResolve = await fetch(`${baseUrl}/api/cards/${todoCard.id}/resolve`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ promptId: todoCard.cardUi?.promptId, actionId: "secret-saved" }),
  });
  assert.equal(forgedResolve.status, 400);
  const afterForged = runtime.cards.get(todoCard.id)!;
  assert.equal(afterForged.state, "held", "/resolve must not complete a secret request without a save for this prompt");
  assert.equal(afterForged.holder, "captain");
  for (const body of [{ cardId: todoCard.id, promptId: todoCard.cardUi?.promptId, value: 12345 }, { cardId: todoCard.id, value: "no-prompt" }, { scope: secretScope, name: "NUM_SECRET", value: 12345 }]) {
    const bad = await fetch(`${baseUrl}/api/secrets`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(bad.status, 400, `Malformed secret write ${JSON.stringify(body)} must be rejected`);
  }
  assert.equal(runtime.secretStore.get(secretScope, secretName), oldCredential, "Rejected requests must not touch the vault");
  assert.equal(runtime.secretStore.get(secretScope, "NUM_SECRET"), undefined);
  assert.equal(runtime.cards.get(todoCard.id)?.state, "held");
  assert.equal(revealHits, 0, "Failed requests must never touch the reveal link");

  const bootstrapText = await (await fetch(`${baseUrl}/api/bootstrap`)).text();
  assert(!bootstrapText.includes(linkToken), "Bootstrap payload must never expose the secret URL");

  browser = await chromium.launch({
    executablePath: findChromeBinary(),
    chromiumSandbox: process.env.FLEET_WORKER_SANDBOX !== "1",
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  await page.goto(baseUrl);
  await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: /^Inbox\b/u }).click();

  const cardArticle = page.getByRole("article", { name: todoTitle, exact: true });
  await cardArticle.waitFor();
  assert.equal(await cardArticle.getByRole("button", { name: "Approve" }).count(), 0, "Secret to-do card must not show Approve");
  assert.equal(await cardArticle.getByRole("button", { name: "Decline" }).count(), 0, "Secret to-do card must not show Decline");
  assert.equal(revealHits, 0, "Rendering the card must NOT prefetch the secret link");
  assert(!(await page.content()).includes(linkToken), "Rendered DOM must never contain the secret URL");

  await cardArticle.getByRole("button", { name: "Open", exact: true }).click();
  assert.equal(await cardArticle.getByRole("button", { name: "Approve" }).count(), 0, "Expanded secret to-do card must not show Approve");
  assert.equal(await cardArticle.getByRole("button", { name: "Decline" }).count(), 0, "Expanded secret to-do card must not show Decline");
  assert.equal(revealHits, 0, "Expanding the card must NOT prefetch the secret link");
  assert(!(await page.content()).includes(linkToken), "Expanded DOM must never contain the secret URL");

  const [revealTab] = await Promise.all([
    context.waitForEvent("page"),
    cardArticle.getByRole("button", { name: "Open link" }).click(),
  ]);
  await revealTab.waitForLoadState("domcontentloaded");
  assert.equal(revealHits, 1, "Clicking Open link resolves and opens the secret URL exactly once");
  assert.equal(revealReferer, null, "Opened tab must not receive a Referer header");
  const revealed = (await revealTab.locator("#revealed").textContent())?.trim();
  assert.equal(revealed, secretValue);
  await revealTab.close();

  const passwordInput = cardArticle.locator('input[type="password"]');
  await passwordInput.fill(secretValue);
  await cardArticle.getByRole("button", { name: "Save secret" }).click();
  await page.getByText("Nothing waiting on you").waitFor();

  assert.equal(runtime.cards.get(todoCard.id)?.state, "held", "Saving a secret leaves the decision to First Mate");
  assert.equal(runtime.cards.get(todoCard.id)?.holder, "firstmate");
  assert.equal(runtime.secretStore.get(secretScope, secretName), secretValue, "Vault stores the pasted secret value");

  assert.deepEqual(runtime.cards.listPriorCaptainDecisions({ cardId: todoCard.id, prUrl: null, branch: null }), [], "Manual to-do history must never be a repeat-decision candidate");

  const closedOpenLink = await fetch(`${baseUrl}/api/cards/${todoCard.id}/open-link?prompt=${todoCard.cardUi?.promptId}`, {
    method: "POST",
    headers: { Origin: baseUrl, "Sec-Fetch-Site": "same-origin" },
  });
  assert.equal(closedOpenLink.status, 404, "Answered card must no longer resolve secret links");

  await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: /^Home\b/u }).click();
  await page.getByText(savedAck).waitFor();
  const userBubbles = await page.locator("main .fleet-user-message").allInnerTexts();
  assert(
    userBubbles.some((b) => b.includes(`You decided: Saved secret ${secretName} (scope: ${secretScope})`) && b.includes(todoCard.id)),
    `Expected completion bubble with secret name only, got: ${JSON.stringify(userBubbles)}`,
  );
  assert(userBubbles.every((b) => !b.includes(secretValue)), "Echo bubble must never include secret value");
  assert(seenModelPrompts.some((p) => p.includes(secretName)), "First Mate was notified with secret name");
  assert(seenModelPrompts.every((p) => !p.includes(secretValue) && !p.includes(linkToken)), "Model prompts must never include secret value or link URL");

  const browserStorage = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage }, body: document.body.innerText }));
  assert(!browserStorage.includes(secretValue), "Browser storage and DOM must not contain secret value");
  assert(!browserStorage.includes(linkToken), "Browser storage and DOM must not contain link token");

  const depCard = runtime.cards.create({ mate: "firstmate", title: "Run Cox sync after login", body: "Sync leads after captain signs in." });
  const plainEmit = await runtime.executeAxi(mateToken, [
    "card", "create", "--ask",
    "--title", plainTodoTitle,
    "--step", "Sign in to Cox dealer portal",
    "--step", "Confirm Santa Cruz Subaru is active",
    "--blocks", depCard.id,
  ]);
  assert.equal(plainEmit.exitCode, 0, plainEmit.stdout);
  assert.equal(runtime.cards.get(depCard.id)?.state, "waiting");

  await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: /^Inbox\b/u }).click();
  const plainArticle = page.getByRole("article", { name: plainTodoTitle, exact: true });
  await plainArticle.waitFor();
  assert.equal(await plainArticle.locator('input[type="password"]').count(), 0);
  await plainArticle.getByRole("button", { name: "Done", exact: true }).click();
  await page.getByText("Nothing waiting on you").waitFor();
  const plainCard = runtime.cards.list().find((c) => c.title === plainTodoTitle)!;
  assert.equal(plainCard.state, "held");
  assert.equal(plainCard.holder, "firstmate");
  assert.equal(runtime.cards.get(depCard.id)?.state, "waiting", "Clicking Done must not unblock dependent work");
  await waitUntil(() => seenModelPrompts.some((p) => p.startsWith(`Captain message from card ${plainCard.id} `) && p.endsWith("\n\nDone")), "First Mate receives Done");
  const plainClose = await runtime.executeAxi(mateToken, ["card", "close", plainCard.id, "--result", "Captain confirmed portal access."]);
  assert.equal(plainClose.exitCode, 0, plainClose.stdout);
  assert.equal(runtime.cards.get(depCard.id)?.state, "held", "First Mate closes the to-do before the dependent unblocks");

  const secretDep = runtime.cards.create({ mate: "firstmate", title: "Webhook worker", body: "Needs backup webhook secret." });
  const blockedSecretEmit = await runtime.executeAxi(mateToken, [
    "card", "create", "--ask",
    "--title", blockedSecretTitle,
    "--step", "Paste the backup webhook secret",
    "--secret-scope", secretScope,
    "--secret-name", "BACKUP_WEBHOOK_SECRET",
    "--blocks", secretDep.id,
  ]);
  assert.equal(blockedSecretEmit.exitCode, 0, blockedSecretEmit.stdout);
  assert.equal(runtime.cards.get(secretDep.id)?.state, "waiting");
  const blockedArticle = page.getByRole("article", { name: blockedSecretTitle, exact: true });
  await blockedArticle.waitFor();
  await blockedArticle.getByRole("button", { name: "Open", exact: true }).click();
  await blockedArticle.getByLabel("Decision reply").fill("Link expired, send another.");
  await blockedArticle.getByRole("button", { name: "Send" }).click();
  await page.getByText("Nothing waiting on you").waitFor();
  await waitUntil(() => runtime!.getChatHistory("firstmate").some((m) => m.role === "assistant" && m.text.includes(expiredAck)), "First Mate acknowledges incomplete secret reply");
  assert.equal(runtime.cards.get(secretDep.id)?.state, "waiting", "Replying without saving secret must NOT unblock dependent card");

  const blockedCard = runtime.cards.list().find((c) => c.title === blockedSecretTitle)!;
  assert.equal(blockedCard.holder, "firstmate");
  const retryEmit = await runtime.executeAxi(mateToken, [
    "card", "ask", blockedCard.id,
    "--title", blockedSecretTitle,
    "--step", "Paste the backup webhook secret from the fresh link",
    "--secret-scope", secretScope,
    "--secret-name", "BACKUP_WEBHOOK_SECRET",
  ]);
  assert.match(retryEmit.stdout, /status: surfaced/u, "Reissuing a manual task after an expired-link reply must not be bounced by the repeat gate");
  assert.equal(runtime.cards.get(blockedCard.id)?.holder, "captain");
  assert.equal(runtime.cards.get(secretDep.id)?.state, "waiting");
  await blockedArticle.getByRole("button", { name: "Open", exact: true }).click();
  await blockedArticle.locator('input[type="password"]').fill("backup-webhook-secret-value");
  await blockedArticle.getByRole("button", { name: "Save secret" }).click();
  await page.getByText("Nothing waiting on you").waitFor();
  assert.equal(runtime.secretStore.get(secretScope, "BACKUP_WEBHOOK_SECRET"), "backup-webhook-secret-value");
  assert.equal(runtime.cards.get(blockedCard.id)?.holder, "firstmate");
  assert.equal(runtime.cards.get(secretDep.id)?.state, "waiting", "Saving the reissued secret must wait for First Mate to act");

  const actionEmit = await runtime.executeAxi(mateToken, [
    "card", "create", "--ask",
    "--title", "Secret with custom action",
    "--step", "Paste it",
    "--secret-scope", secretScope,
    "--secret-name", "ACTION_SECRET",
    "--actions", JSON.stringify([{ id: "approve", label: "Approve", effect: "approve" }]),
  ]);
  assert.match(actionEmit.stdout, /status: failed/u, "Secret to-dos must not accept custom actions that bypass saving");

  const staleEmit = await runtime.executeAxi(mateToken, [
    "card", "create", "--ask",
    "--title", staleSecretTitle,
    "--step", "Open the link and paste the secret",
    "--secret-scope", secretScope,
    "--secret-name", "STALE_SECRET_A",
    "--link-secret", `${secretScope}:${linkSecretName}`,
  ]);
  assert.match(staleEmit.stdout, /status: surfaced/u, staleEmit.stdout);
  const staleCard = runtime.cards.list().find((c) => c.title === staleSecretTitle)!;
  const stalePromptId = staleCard.cardUi?.promptId;
  const supersede = await runtime.executeAxi(mateToken, [
    "card", "ask", staleCard.id,
    "--title", staleSecretTitle,
    "--step", "Paste the replacement secret",
    "--secret-scope", secretScope,
    "--secret-name", "STALE_SECRET_B",
    "--link-secret", `${secretScope}:${linkSecretName}`,
  ]);
  assert.match(supersede.stdout, /status: surfaced/u, supersede.stdout);
  assert.notEqual(runtime.cards.get(staleCard.id)?.cardUi?.promptId, stalePromptId);

  const staleSave = await fetch(`${baseUrl}/api/secrets`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cardId: staleCard.id, promptId: stalePromptId, value: "stale-value-must-not-land" }),
  });
  assert.equal(staleSave.status, 400, "Saving against a superseded secret request must be rejected");
  assert.equal(runtime.secretStore.get(secretScope, "STALE_SECRET_A"), undefined, "Stale save must not write the old target");
  assert.equal(runtime.secretStore.get(secretScope, "STALE_SECRET_B"), undefined, "Stale save must not write the new target");
  assert.equal(runtime.cards.get(staleCard.id)?.state, "held", "Stale save must not complete the replacement request");

  const hitsBeforeStaleOpen = revealHits;
  const staleOpen = await fetch(`${baseUrl}/api/cards/${staleCard.id}/open-link?prompt=${stalePromptId}`, {
    method: "POST",
    headers: { Origin: baseUrl, "Sec-Fetch-Site": "same-origin" },
    redirect: "manual",
  });
  assert.equal(staleOpen.status, 404, "A superseded prompt must not open the replacement link");
  assert.equal(revealHits, hitsBeforeStaleOpen);

  const escalationEmit = await runtime.executeAxi(mateToken, ["card", "create", "--ask", "--title", escalationTitle, "--step", "Confirm the dealer portal is reachable"]);
  assert.match(escalationEmit.stdout, /status: surfaced/u, escalationEmit.stdout);
  const escalationCard = runtime.cards.list().find((c) => c.title === escalationTitle)!;
  const stuckReply = await fetch(`${baseUrl}/api/cards/${escalationCard.id}/resolve`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ promptId: escalationCard.cardUi?.promptId, reply: "I am stuck on step 1." }),
  });
  assert.equal(stuckReply.status, 200);
  assert.equal(runtime.cards.get(escalationCard.id)?.holder, "firstmate", "A to-do help reply goes to First Mate");

  const helpDep = runtime.cards.create({ mate: "firstmate", title: "Portal sync worker", body: "Needs the captain to sign in." });
  const helpEmit = await runtime.executeAxi(mateToken, ["card", "create", "--ask", "--title", helpTitle, "--step", "Sign in to the portal", "--blocks", helpDep.id]);
  assert.match(helpEmit.stdout, /status: surfaced/u, helpEmit.stdout);
  const helpCard = runtime.cards.list().find((c) => c.title === helpTitle)!;
  const helpReply = await fetch(`${baseUrl}/api/cards/${helpCard.id}/resolve`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ promptId: helpCard.cardUi?.promptId, reply: "I cannot sign in." }),
  });
  assert.equal(helpReply.status, 200);
  assert.equal(runtime.cards.get(helpCard.id)?.state, "held", "A help reply must not close a manual to-do");
  assert.equal(runtime.cards.get(helpCard.id)?.holder, "firstmate");
  assert.equal(runtime.cards.get(helpDep.id)?.state, "waiting", "A help reply must not unblock the waiter");

  const lane = runtime.cards.create({ mate: "ops", title: delegatedTitle, body: "Lane work needing a captain secret.", state: "held", holder: "ops" });
  runtime.cards.hold(lane.id, "firstmate", { by: "ops", reason: "Needs a captain secret." });
  const delegatedArgs = ["card", "ask", lane.id, "--title", delegatedTitle, "--step", "Paste the token", "--secret-scope", secretScope, "--secret-name", "DELEGATED_TOKEN"];
  assert.match((await runtime.executeAxi(mateToken, delegatedArgs)).stdout, /status: surfaced/u);
  await fetch(`${baseUrl}/api/cards/${lane.id}/resolve`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ promptId: runtime.cards.get(lane.id)?.cardUi?.promptId, reply: "Link expired." }),
  });
  assert.equal(runtime.cards.get(lane.id)?.holder, "firstmate", "The issuer keeps a delegated request after a help reply");
  assert.match((await runtime.executeAxi(mateToken, delegatedArgs)).stdout, /status: surfaced/u, "First Mate can reissue a delegated secret request");
  const delegatedSave = await fetch(`${baseUrl}/api/secrets`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cardId: lane.id, promptId: runtime.cards.get(lane.id)?.cardUi?.promptId, value: "delegated-token-value" }),
  });
  assert.equal(delegatedSave.status, 201);
  assert.equal(runtime.cards.get(lane.id)?.cardUi?.todo, undefined, "A completed secret request is consumed on a returning card");
  assert.deepEqual(runtime.cards.get(lane.id)?.cardUi?.actions, []);
  assert.equal(runtime.cards.get(lane.id)?.state, "held", "Saving a delegated secret must return the original card, not close it");
  assert.equal(runtime.cards.get(lane.id)?.holder, "firstmate");

  const emptyActionsEmit = await runtime.executeAxi(mateToken, ["card", "create", "--ask", "--title", emptyActionsTitle, "--step", "Sign in", "--actions", "[]"]);
  assert.match(emptyActionsEmit.stdout, /status: surfaced/u, emptyActionsEmit.stdout);
  const emptyActionsCard = runtime.cards.list().find((c) => c.title === emptyActionsTitle)!;
  assert.deepEqual(emptyActionsCard.cardUi?.actions.map((x) => x.id), ["done"], "An empty actions array still gets the Done action");

  runtime.secretStore.set("vendor:portal", "COLON_LINK", `http://127.0.0.1:${revealServer.port}/reveal/${linkToken}`);
  const colonEmit = await runtime.executeAxi(mateToken, ["card", "create", "--ask", "--title", "Colon scope link", "--step", "Open it", "--link-secret", "vendor:portal:COLON_LINK"]);
  assert.match(colonEmit.stdout, /status: surfaced/u, colonEmit.stdout);

  for (const protoScope of ["constructor", "__proto__"]) {
    const protoEmit = await runtime.executeAxi(mateToken, ["card", "create", "--ask", "--title", `Secret in ${protoScope}`, "--step", "Paste it", "--secret-scope", protoScope, "--secret-name", "PORTAL_TOKEN"]);
    assert.match(protoEmit.stdout, /status: surfaced/u, protoEmit.stdout);
    const protoCard: { id: string; cardUi?: { promptId?: string } | null } = runtime.cards.list().find((c) => c.title === `Secret in ${protoScope}`)!;
    const protoSave: Response = await fetch(`${baseUrl}/api/secrets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cardId: protoCard.id, promptId: protoCard.cardUi?.promptId, value: `value-for-${protoScope}` }),
    });
    assert.equal(protoSave.status, 201);
    assert.equal(runtime.secretStore.get(protoScope, "PORTAL_TOKEN"), `value-for-${protoScope}`);
    const persisted = JSON.parse(readFileSync(runtime.secretStore.vaultPath, "utf8")) as Record<string, Record<string, { value: string }>>;
    assert.equal(Object.hasOwn(persisted, protoScope) ? persisted[protoScope]?.PORTAL_TOKEN?.value : undefined, `value-for-${protoScope}`, `Scope ${protoScope} must persist as an own vault bucket`);
    assert.equal(runtime.cards.get(protoCard.id)?.holder, "firstmate");
  }

  assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join("; ")}`);

  const forbiddenNeedles = [
    secretValue,
    Buffer.from(secretValue, "utf8").toString("base64"),
    encodeURIComponent(secretValue),
    linkToken,
    Buffer.from(linkToken, "utf8").toString("base64"),
  ];
  const vaultRel = relative(home, runtime.secretStore.vaultPath);
  for (const file of walkFiles(home)) {
    const rel = relative(home, file);
    if (rel === vaultRel) continue;
    const raw = readFileSync(file).toString("latin1");
    for (const needle of forbiddenNeedles) {
      assert(!raw.includes(needle), `Secret leak detected in ${rel} (matched ${needle.slice(0, 12)}...)`);
    }
  }
  assert(readFileSync(runtime.secretStore.vaultPath, "utf8").includes(secretValue), "Vault file must contain the saved secret");

  console.log("PASS: Captain to-do cards, write-only secret field, click-only secret link, and zero-leak audit verified.");
} finally {
  revealServer.stop(true);
  await browser?.close();
  server?.stop(true);
  if (runtime) {
    await runtime.stop();
    runtime.cards.close();
  }
  rmSync(home, { recursive: true, force: true });
}
