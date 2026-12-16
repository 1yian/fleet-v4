import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { CdpPage } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-crewmate-lane-chat-"));
const repoPath = join(home, "demo-app");
mkdirSync(repoPath, { recursive: true });
execFileSync("git", ["init", "-b", "main"], { cwd: repoPath });
execFileSync("git", ["config", "user.name", "Fleet Test"], { cwd: repoPath });
execFileSync("git", ["config", "user.email", "test@fleet.local"], { cwd: repoPath });
writeFileSync(join(repoPath, "README.md"), "# Demo App\n");
execFileSync("git", ["add", "."], { cwd: repoPath });
execFileSync("git", ["commit", "-m", "init"], { cwd: repoPath });

let holdEntered = false;
let holdRelease = Promise.withResolvers<void>();
const traceSecret = "sample-private-trace-value";
const tracePath = `./${"x".repeat(60)}${traceSecret}/README.md`;
const auditPr = "https://github.com/fleet-test/demo-app/pull/7";
const releaseWorkerText = Promise.withResolvers<void>();
const workerPrefix = "## Safari verification\n\nConfirmed **Safari";
const workerSuffix = " dark mode** checks are included.";
const gateServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 120,
  async fetch() {
    holdEntered = true;
    await holdRelease.promise;
    return new Response("gate-released");
  },
});

async function waitUntil(fn: () => boolean, label: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await Bun.sleep(40);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

let runtime: Awaited<ReturnType<typeof createFleetInstance>> | undefined;
let server: ReturnType<typeof startFleetHttpServer> | undefined;
let page: CdpPage | undefined;

try {
  const cfg = new ConfigStore(home);
  cfg.update({ piAuthPath: join(home, "no-auth"), piTiersPath: join(home, "no-tiers") });
  cfg.upsertLane({ id: "frontend", name: "Frontend", parentMateId: "firstmate", description: "UI lane", allowedRepos: ["demo-app"], tier: "orchestrator" });

  runtime = await createFleetInstance({
    fleetHome: home,
    peerDiscovery: () => [],
    startScheduler: false,
    pollIntervalMs: 30,
    beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
      async *textChunks(text) {
        if (text === workerPrefix + workerSuffix) { yield workerPrefix; await releaseWorkerText.promise; yield workerSuffix; }
        else yield text;
      },
      scenario(text, round, { lastToolResult }) {
        if (text.includes("Check lane composer flow")) {
          if (round === 0) {
            return fauxAssistantMessage([
              fauxThinking("Verifying lane chat flow."),
              fauxToolCall("bash", { command: "echo lane-chat-ok" }),
            ], { stopReason: "toolUse" });
          }
          return fauxAssistantMessage("Frontend lane chat is live and ready.");
        }
        if (text.includes("Audit README formatting")) {
          if (round === 0) {
            return fauxAssistantMessage([
              fauxThinking("Inspecting README.md."),
              fauxToolCall("read", { path: tracePath }),
            ], { stopReason: "toolUse" });
          }
          if (round === 1) {
            return fauxAssistantMessage([
              fauxThinking("Reporting done."),
              { type: "text", text: "README headings look clean." },
              fauxToolCall("bash", { command: `fleet-worker report --status done --summary 'README verified' --pr ${auditPr}` }),
            ], { stopReason: "toolUse" });
          }
          return fauxAssistantMessage("README headings look clean.");
        }
        if (text.includes("Which file did you audit?")) {
          if (round === 0) return fauxAssistantMessage([fauxToolCall("bash", { command: "printf closed-card-shell-ran" })], { stopReason: "toolUse" });
          return fauxAssistantMessage(lastToolResult.includes("closed-card-shell-ran") ? "Closed-card shell unexpectedly ran." : "I audited README.md in the demo-app repository.");
        }
        if (text.includes("Live voice fixes")) {
          if (round === 0) {
            return fauxAssistantMessage([
              fauxThinking("Running live guard check."),
              fauxToolCall("bash", { command: `curl -fsS ${gateServer.url.href}guard`, timeout: 120 }),
            ], { stopReason: "toolUse" });
          }
          return fauxAssistantMessage("Live guard completed.");
        }
        if (text.includes("Also check Safari dark mode")) {
          return fauxAssistantMessage(workerPrefix + workerSuffix);
        }
        return undefined;
      },
    }),
  });
  server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  const baseUrl = `http://127.0.0.1:${server.port}`;
  await runtime.start();
  runtime.secretStore.set("global", "TRACE_SAMPLE", traceSecret);
  await runtime.addOrCloneRepo({ id: "demo-app", name: "Demo App", source: repoPath, useDirectPath: true });

  const prerequisite = runtime.cards.create({ mate: "frontend", title: "Pending prerequisite", body: "Wait for approval." });
  const waitingCard = await runtime.dispatchCard({ mate: "frontend", project: "demo-app", title: "Gated work", body: "Do not start before approval.", needs: [prerequisite.id] });
  const decisionCard = runtime.cards.create({
    mate: "firstmate", holder: "captain", state: "held", project: "demo-app", title: "Review changes", body: "Review before returning the worker.",
    cardUi: { openui: 'root = Col([Button("Approve", @ToAssistant("Approve"))])', uiState: {} },
  });
  for (const [cardId, state] of [[waitingCard.id, "waiting"], [decisionCard.id, "held"]] as const) {
    const res = await fetch(`${baseUrl}/api/cards/${cardId}/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "Here is context, not an approval." }) });
    if (state === "held") {
      assert.equal(res.status, 400, "Chat cannot bypass a pending decision");
      assert.equal(runtime.cards.get(decisionCard.id)?.holder, "captain", "A rejected chat message cannot transfer the captain's hold");
      assert.equal(runtime.cards.get(decisionCard.id)?.cardUi?.openui, decisionCard.cardUi?.openui, "A rejected chat message preserves the pending approval action");
      continue;
    }
    assert.equal(res.status, 200, `Chat adds context to a ${state} card`);
    const { card } = await res.json() as { card: { state: string } };
    assert.equal(card.state, state, "Chat cannot start a gated worker");
  }

  const finishedCard = await runtime.dispatchCard({
    mate: "frontend",
    project: "demo-app",
    title: "Audit README formatting",
    body: "Audit README formatting.",
  });
  await waitUntil(() => runtime!.cards.get(finishedCard.id)?.state === "held", "finished card held");
  runtime.cards.closeCard(finishedCard.id, "README verified", "frontend");
  const trace = await fetch(`${baseUrl}/api/cards/${finishedCard.id}/trace?through=${Number.MAX_SAFE_INTEGER}`);
  assert.equal(trace.status, 200);
  const { messages: auditTrace } = await trace.json() as { messages: { tools?: { summary: string }[] }[] };
  const readSummary = auditTrace.flatMap((message) => message.tools ?? []).find((tool) => tool.summary.startsWith("Read ./"))?.summary;
  assert(readSummary?.includes("[REDACTED:"), "The trace must mask a secret crossing the summary cutoff");
  assert(!readSummary?.includes("sample-pri"), "The historical trace must not include the secret fragment");

  const runningCard = await runtime.dispatchCard({
    mate: "frontend",
    project: "demo-app",
    title: "Live voice fixes",
    body: "Live voice fixes.",
  });
  await waitUntil(() => holdEntered, "running worker to reach HTTP gate");
  await waitUntil(() => Boolean(runtime!.cards.get(runningCard.id)?.conversationId), "running card conv");

  page = await CdpPage.launch({ userDataDir: join(home, "chrome") });
  await page.setViewport(1440, 900);
  await page.goto(baseUrl);
  await page.eval(`localStorage.setItem("fleet-navigation-v1", JSON.stringify({ "show-closed-cards": true }))`);
  await page.reload();
  await page.waitForSelector('aside button[title="Frontend"]');

  await page.clickSelector('aside button[title="Frontend"]');
  await page.waitFor('document.querySelector("main header h1")?.textContent === "Frontend"', "Frontend lane chat header");
  await page.waitForSelector('textarea[placeholder="Message Frontend..."]');
  const laneText = await page.eval<string>('document.querySelector("main").innerText');
  assert(!laneText.includes("Lane configuration"), "Lane page must not render Lane configuration dashboard");
  assert(!laneText.includes("Open lane chat"), "Lane page must not render Open lane chat button");

  const interruptNextSend = (path: string, afterSave: boolean) => page!.eval(`(() => {
    const original = window.fetch;
    window.fetch = async (url, options) => {
      if (url !== ${JSON.stringify(path)} || options?.method !== 'POST') return original(url, options);
      window.fetch = original;
      if (${afterSave}) {
        const response = await original(url, options);
        if (!response.ok) return response;
      }
      throw new TypeError('Connection lost');
    };
  })()`);
  const receiptChecked = (path: string) => page!.waitFor(`performance.getEntriesByType('resource').some(entry => entry.name.startsWith(location.origin + ${JSON.stringify(`${path}/receipt/`)}) && entry.responseStatus === 200)`, `delivery checked for ${path}`);
  const assertSentOnce = async (text: string) => {
    assert.equal(await page!.eval(`document.querySelector('main form [role=alert]')?.textContent ?? null`), null);
    assert.equal(await page!.eval(`Array.from(document.querySelectorAll('main .fleet-user-message')).filter(el => el.textContent.trim() === ${JSON.stringify(text)}).length`), 1);
  };
  const lanePath = "/api/chats/frontend/messages", lanePrompt = "Check lane composer flow";
  await interruptNextSend(lanePath, true);
  await page.fill('textarea[placeholder="Message Frontend..."]', lanePrompt);
  await page.clickSelector('button[aria-label="Send message"]:not(:disabled)');
  await receiptChecked(lanePath);
  const laneReply = `[...document.querySelectorAll('main [data-transcript-row]')].find(row => row.innerText.includes('Frontend lane chat is live and ready.'))`;
  await page.waitFor(`!!${laneReply}?.querySelector('[aria-label="Copy response"]')`, "lane answer settled");
  await assertSentOnce(lanePrompt);
  assert.equal(await page.eval(`${laneReply}.querySelector('[data-activity-drawer]')`), null, "An answered lane chat hides Thinking");

  await page.clickSelector(`aside [data-card-id="${runningCard.id}"] button[title]`);
  await page.waitFor(`document.querySelector("main header h1")?.textContent === ${JSON.stringify(runningCard.title)}`, "Running crewmate header");
  await page.waitForSelector(`textarea[placeholder="Message ${runningCard.id}..."]`);
  await page.waitForSelector('button[aria-label="Stop"]');
  const runningText = await page.eval<string>('document.querySelector("main").innerText');
  for (const banned of ["Worker trace", "Summary", "Read only", "Loaded activity", "Load earlier activity"]) {
    assert(!runningText.includes(banned), `Running crewmate page must not contain "${banned}"`);
  }
  await page.waitFor('document.querySelector("main").innerText.includes("$ curl")', "Running crewmate live tool row");

  const workerPath = `/api/cards/${runningCard.id}/messages`, workerPrompt = "Also check Safari dark mode", workerDraft = `textarea[placeholder="Message ${runningCard.id}..."]`;
  await interruptNextSend(workerPath, false);
  await page.fill(workerDraft, workerPrompt);
  await page.clickSelector('button[aria-label="Send message"]:not(:disabled)');
  await page.waitForText("Message not sent. Your draft is ready to resend.");
  assert.equal(await page.eval(`document.querySelector(${JSON.stringify(workerDraft)}).value`), workerPrompt);

  await page.eval("performance.clearResourceTimings()");
  await interruptNextSend(workerPath, true);
  await page.clickSelector('button[aria-label="Send message"]:not(:disabled)');
  await receiptChecked(workerPath);
  holdRelease.resolve();
  await page.waitFor(`document.querySelector('main .fleet-prose h2')?.textContent === 'Safari verification' && [...document.querySelectorAll('main .fleet-prose strong')].some(el => el.textContent === 'Safari')`, "worker renders the heading and unfinished bold span before completion");
  assert.equal(await page.eval(`document.querySelector('main').innerText.includes('**Safari')`), false);
  await page.eval(`window.workerHeadingCounts = []; new MutationObserver(() => { window.workerHeadingCounts.push([...document.querySelectorAll('main .fleet-prose h2')].filter(el => el.textContent === 'Safari verification').length); }).observe(document.querySelector('main'), {childList: true, subtree: true});`);
  releaseWorkerText.resolve();
  await page.waitFor(`document.querySelector('main .fleet-prose strong')?.textContent === 'Safari dark mode' && !document.querySelector('[data-activity-drawer="live"]')`, "the worker's final Markdown is committed");
  assert(await page.eval<boolean>(`window.workerHeadingCounts.every(count => count === 1)`), "worker live-to-history handoff must not duplicate or remove the heading");
  await assertSentOnce(workerPrompt);

  await page.clickSelector('main header button[aria-label="Card actions"]');
  await page.clickText('main header [role="menu"] button', /^\s*Cancel card\s*$/u);
  await page.waitFor('document.querySelector("main header")?.innerText?.includes("Canceled")', "Canceled via ... menu");
  await page.waitForText("Canceled: Canceled by captain");

  holdEntered = false;
  holdRelease = Promise.withResolvers<void>();
  const stoppedCard = await runtime.dispatchCard({ mate: "frontend", project: "demo-app", title: "Live voice fixes - stop", body: "Live voice fixes while testing Stop." });
  await waitUntil(() => holdEntered, "second worker to reach HTTP gate");
  await page.clickSelector(`aside [data-card-id="${stoppedCard.id}"] button[title]`);
  await page.waitForSelector('button[aria-label="Stop"]');
  const withdrawnText = "Only apply this if the guard finishes";
  await page.fill(`textarea[placeholder="Message ${stoppedCard.id}..."]`, withdrawnText);
  await page.clickSelector('button[aria-label="Send message"]:not(:disabled)');
  await page.waitFor(`performance.getEntriesByName(location.origin + ${JSON.stringify(`/api/cards/${stoppedCard.id}/messages`)}).some(entry => entry.responseStatus === 200)`, "second worker admitted the steer while its guard was blocked");
  await page.clickSelector('button[aria-label="Stop"]');
  await page.waitForText(withdrawnText);
  await page.waitForText("Withdrawn");
  holdRelease.resolve();

  await page.clickSelector(`aside [data-card-id="${finishedCard.id}"] button[title]`);
  await page.waitFor(`document.querySelector("main header h1")?.textContent === ${JSON.stringify(finishedCard.title)}`, "Finished crewmate header");
  await page.waitForText("README headings look clean.");
  await page.waitForSelector(`main a[href="${auditPr}"]`);
  await page.waitForSelector(`textarea[placeholder="Message ${finishedCard.id}..."]`);
  await page.clickText("main [data-activity-drawer] > button", "2 steps");
  await page.waitForText("Reported done");
  assert.match(await page.eval<string>("document.querySelector('[data-activity-drawer]').innerText"), /Inspecting README\.md\.[\s\S]+Read \.\/[\s\S]+Reporting done\.[\s\S]+Reported done/u);
  const finishedText = await page.eval<string>('document.querySelector("main").innerText');
  for (const banned of ["Worker trace", "Summary", "Read only", "Loaded activity", "Load earlier activity"]) {
    assert(!finishedText.includes(banned), `Finished crewmate page must not contain "${banned}"`);
  }
  assert.equal(await page.eval('document.querySelector("main header button[aria-label=\\"Card actions\\"]")'), null, "Closed card hides Card actions menu");

  await page.fill(`textarea[placeholder="Message ${finishedCard.id}..."]`, "Which file did you audit?");
  await page.clickSelector('button[aria-label="Send message"]:not(:disabled)');
  await page.waitForText("I audited README.md in the demo-app repository.");
  assert.equal(runtime.cards.get(finishedCard.id)?.state, "done", "Chatting with finished crewmate keeps card state done");

  await page.setViewport(390, 844);
  await page.waitFor('innerWidth === 390', "mobile viewport");
  const mobileOverflow = await page.eval<boolean>('document.documentElement.scrollWidth > window.innerWidth');
  assert.equal(mobileOverflow, false, "No horizontal overflow on 390px phone viewport");
  assert.deepEqual(page.errors, [], "No browser console or page errors");
  console.log("PASS: Crewmate (running & finished) and lane mate pages render pure First-Mate-style chat with live composer and top-bar ... cancel menu.");
} finally {
  releaseWorkerText.resolve();
  holdRelease.resolve();
  await page?.close();
  gateServer.stop(true);
  server?.stop(true);
  if (runtime) {
    await runtime.stop();
    runtime.cards.close();
  }
  rmSync(home, { recursive: true, force: true });
}
