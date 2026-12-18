import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Route } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { CardStore } from "../src/board/store.ts";
import { EventBus } from "../src/board/types.ts";
import { maverickWatchFixture } from "../test-support/maverickWatchFixture.ts";
import type { AccountStatus } from "../src/router/modelRouter.ts";
import type { DiagnosticsReport } from "../src/system/diagnostics.ts";
import type { BootstrapPayload } from "../web/src/types.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { findChromeBinary } from "./cdp.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-bootstrap-"));
mkdirSync(join(home, "secrets"));
writeFileSync(join(home, "secrets", "vault.json"), JSON.stringify({
  global: {
    BROKEN: {}, MISSING_DATE: { value: "missing-date" }, BAD_VALUE: { value: 42, updatedAt: 1 },
    BAD_UNICODE: { value: "invalid-\ud800", updatedAt: 1 }, GOOD: { value: "synthetic-vault-key", updatedAt: 123 },
  },
  brokenScope: null, arrayScope: [],
}));
const runtime = await createFleetInstance({ fleetHome: home, startScheduler: false, peerDiscovery: () => [] });
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
const url = `http://127.0.0.1:${server.port}`;
try {
  assert.ok(server.port);
  const startup = await fetch(`${url}/api/bootstrap`);
  assert.equal(startup.status, 200);
  const initial = await startup.json() as BootstrapPayload;
  assert.deepEqual(initial.secrets, [{ scope: "global", name: "GOOD", masked: "••••-key", updatedAt: 123 }]);
  assert.equal(runtime.scrubber.scrubText("input synthetic-vault-key"), "input [REDACTED:GOOD]");
  console.log("PASS: Fleet boots with malformed vault entries and still masks and redacts valid secrets.");
  const watch = maverickWatchFixture(runtime.configStore.getLocalHost(), server.port, home);
  const mate = "firstmate";
  const archived = runtime.cards.create({ mate, title: "Checkout launch", body: "Launch notes\nOriginal release brief", state: "done", cardUi: { uiState: {}, openui: 'root = Col([Markdown("Rollout complete"), Markdown("Original details")])' } });
  runtime.cards.addEntry(archived.id, { by: mate, kind: "report", text: "Original release report" });
  const makeDecision = (title: string, body: string) => {
    const card = runtime.cards.create({ mate, title, body });
    runtime.cards.closeCard(card.id, `Previous result: ${title}`);
    runtime.cards.hold(card.id, mate);
    runtime.cards.updateCard(card.id, { plan: { uiState: {}, openui: 'root = Markdown("Previous plan")', approvedAt: Date.now() } });
    return runtime.cards.hold(card.id, "captain", { by: mate })!;
  };
  const decision = makeDecision("Pick a region", "Instant decision body"), snoozed = makeDecision("Pick a launch date", "Snoozed decision body");
  runtime.cards.snooze(snoozed.id, Date.now() + 3600_000);
  runtime.cards.addEntry(decision.id, { by: mate, kind: "report", text: "Prior region research" });
  const largeBody = `Release fallback ${"x".repeat(80_000)}`;
  const heavy = Array.from({ length: 24 }, (_, i) => runtime.cards.create({ mate, title: `Archived release ${i}`, body: largeBody,
    state: "done", cardUi: i === 0 ? { uiState: {}, summary: "**Release summary**\nNot the preview" } : i === 1 ? null : {
      uiState: { extra: `archived-input-${"y".repeat(24_000)}` },
      openui: `root = Col([Markdown("Release ${i} verified"), Markdown("archived-program-${"z".repeat(8000)}")])`,
    },
  }));
  runtime.getChatHistory(mate).push({ id: "release", mateId: mate, role: "assistant", ts: Date.now(), text: `root = Col([CardEmbed("${archived.id}"), CardEmbed("${heavy[2]!.id}")])` });
  const oldResult = `Previous rollout result ${"r".repeat(96_000)}`;
  const oldPlan = { uiState: { notes: `Previous rollout plan ${"p".repeat(96_000)}` }, openui: 'root = Markdown("Previous approved rollout")', approvedAt: Date.now() };
  const reopened = Array.from({ length: 12 }, (_, i) => {
    const card = runtime.cards.create({ mate, title: `Reopened release ${i}`, body: `Choose a follow-up for release ${i}` });
    runtime.cards.closeCard(card.id, oldResult);
    runtime.cards.updateCard(card.id, { plan: oldPlan });
    return card;
  });
  const doneRaw = await (await fetch(`${url}/api/bootstrap`)).text();
  for (const card of reopened) {
    runtime.cards.hold(card.id, mate);
    assert.equal(runtime.cards.hold(card.id, "captain", { by: mate })?.holder, "captain");
  }
  const raw = await (await fetch(`${url}/api/bootstrap`)).text(), payload = JSON.parse(raw) as BootstrapPayload;
  const expectedIds = [archived, ...heavy, ...reopened, decision, snoozed].map((card) => card.id).sort();
  assert.deepEqual((JSON.parse(doneRaw) as BootstrapPayload).cards.map((card) => card.id).sort(), expectedIds);
  assert.deepEqual(payload.cards.map((card) => card.id).sort(), expectedIds);
  assert(Buffer.byteLength(raw) < 64 * 1024, `Reopening 12 cards grew bootstrap from ${Buffer.byteLength(doneRaw)} to ${Buffer.byteLength(raw)} bytes (64 KiB budget)`);
  for (const card of [decision, snoozed, ...reopened]) {
    const row = payload.cards.find((item) => item.id === card.id);
    assert(row && "body" in row);
    assert.equal(row.body, card.body);
    assert.equal(row.holder, "captain");
  }
  const detailResponse = await fetch(`${url}/api/cards/${reopened[0]!.id}/summary`);
  assert(detailResponse.ok);
  const detail = await detailResponse.json() as { card: { result: string; plan: typeof oldPlan }; entries: { text: string }[] };
  assert.equal(detail.card.result, oldResult);
  assert.deepEqual(detail.card.plan, oldPlan);
  assert(detail.entries.some((entry) => entry.text === oldResult));
  console.log(`PASS: Bootstrap stays within budget after reopening 12 cards (${Buffer.byteLength(doneRaw)} to ${Buffer.byteLength(raw)} bytes); summary retains history.`);
  assert((payload.cards.find((card) => card.id === snoozed.id)?.snoozeUntil ?? 0) > payload.inboxNow);
  for (const [id, expected] of [[archived.id, "Rollout complete"], [heavy[0]!.id, "Release summary"], [heavy[2]!.id, "Release 2 verified"]] as const) {
    const card = payload.cards.find((row) => row.id === id);
    assert(card && "preview" in card && !("body" in card) && !("cardUi" in card) && !("previewUi" in card));
    assert.equal(card.preview, expected);
  }
  const bodyPreview = payload.cards.find((row) => row.id === heavy[1]!.id);
  assert(bodyPreview && "preview" in bodyPreview);
  assert.equal(bodyPreview.preview?.length, 4096);
  assert.match(bodyPreview.preview ?? "", /^Release fallback x+$/u);
  assert.doesNotMatch(raw, /Original release brief|archived-program-|archived-input-|"recentEvents"|"diagnostics"|"accounts":/u);
  assert((await watch()).ok);

  const observed = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const getAccounts = runtime.router.getAccountStatuses.bind(runtime.router);
  const account: AccountStatus = { id: "fixture", family: "openai", name: "Fixture account", preferred: false, paused: false,
    status: "Needs sign-in", allowance: null, remainingPercent: null, lastUsed: null, authType: "oauth", healthy: false,
    cooldownUntil: null, requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0 };
  runtime.router.getAccountStatuses = async () => [account];
  const diagnosticsReport = async (query = "", timeout = 30_000) => {
    const response = await fetch(`${url}/api/diagnostics${query}`, { signal: AbortSignal.timeout(timeout) });
    assert(response.ok, `Diagnostics returned ${response.status}`);
    return ((await response.json()) as { diagnostics: DiagnosticsReport }).diagnostics;
  };
  const warningReport = await diagnosticsReport("?probe=true");
  runtime.router.getAccountStatuses = async () => {
    observed.resolve();
    await release.promise;
    return [account];
  };
  const first = diagnosticsReport("?probe=true");
  let reader: Promise<DiagnosticsReport> | undefined;
  try {
    await Promise.race([observed.promise, first.then(() => { throw Error("The first check was not held"); })]);
    reader = diagnosticsReport();
    runtime.router.getAccountStatuses = async () => [{ ...account, status: "Ready", healthy: true }];
    const second = await diagnosticsReport("?probe=true", 12_000);
    assert(!second.issues.some((issue) => issue.id === "auth-signin-fixture"));
  } finally {
    release.resolve();
    try {
      const [report, joined] = await Promise.all([first, reader]);
      assert(!report.issues.some((issue) => issue.id === "auth-signin-fixture"), "The slower Re-check must not report a superseded warning");
      assert(!joined?.issues.some((issue) => issue.id === "auth-signin-fixture"));
    } finally { runtime.router.getAccountStatuses = getAccounts; }
  }
  assert(warningReport.issues.some((issue) => issue.title === "Fixture account: Needs sign-in"));
  assert(!(await diagnosticsReport()).issues.some((issue) => issue.id === "auth-signin-fixture"));
  console.log("PASS: Bounded bootstrap, original deployment watch, and independent overlapping Re-checks.");
  const offlineUpdate = (change: (store: CardStore) => void) => {
    const store = new CardStore(home, new EventBus(), () => {}, (text) => text);
    try { change(store); } finally { store.close(); }
    runtime.bus.publish("config.updated", { kind: "repo" });
  };
  const browser = await chromium.launch({ executablePath: findChromeBinary(), args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(12_000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const summary = `**/api/cards/${archived.id}/summary`;
    const pause = async (pattern: string) => {
      let capture!: (route: Route) => void;
      const route = new Promise<Route>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`No request for ${pattern}`)), 15_000);
        capture = (request) => { clearTimeout(timeout); resolve(request); };
      });
      let captured = false;
      await page.route(pattern, (request) => {
        if (captured) return request.fallback();
        captured = true;
        capture(request);
      });
      return { route };
    };
    const diagnostics = await pause("**/api/diagnostics");
    await page.goto(url);
    const stub = page.getByRole("article", { name: archived.title });
    await stub.getByText("Rollout complete", { exact: true }).waitFor();
    await page.getByRole("article", { name: heavy[2]!.title }).getByText("Release 2 verified", { exact: true }).waitFor();
    const sidebar = page.locator("aside");
    const instantSummaries = `**/api/cards/{${reopened[0]!.id},${snoozed.id}}/summary`;
    await page.route(instantSummaries, (route) => route.fulfill({ status: 503 }));
    await sidebar.getByRole("button", { name: /^Inbox/u }).click();
    for (const [card, control] of [[reopened[0]!, "Not now"], [snoozed, "Bring back now"]] as const) {
      if (card === snoozed) await page.getByRole("tab", { name: "Snoozed (1)" }).click();
      await page.getByRole("article", { name: card.title }).getByRole("heading", { name: card.title }).click();
      const dialog = page.getByRole("dialog", { name: card.title });
      await dialog.getByText(card.body, { exact: true }).waitFor();
      await dialog.getByRole("textbox", { name: "Decision reply" }).waitFor();
      await dialog.getByRole("button", { name: control }).waitFor();
      await dialog.getByRole("button", { name: "Close" }).click();
    }
    await page.unroute(instantSummaries);
    await sidebar.getByRole("button", { name: /^Home/u }).click();
    const serveWarning = (route: Route) => route.fulfill({ json: { diagnostics: warningReport } });
    await page.route("**/api/diagnostics", serveWarning);
    await serveWarning(await diagnostics.route);
    await sidebar.getByTitle("Health issues", { exact: true }).waitFor();
    await page.route(summary, (route) => route.fulfill({ status: 503 }), { times: 1 });
    await stub.getByRole("button", { name: "Open" }).click();
    const modal = page.getByRole("dialog", { name: archived.title });
    await modal.getByRole("button", { name: "Try again" }).click();
    await modal.getByText("Original details").waitFor();
    await modal.getByRole("button", { name: "Close" }).click();

    const pending = await pause(summary);
    await stub.getByRole("button", { name: "Open" }).click();
    const load = await pending.route, oldDetail = await load.fetch();
    const refresh = await pause("**/api/bootstrap");
    runtime.bus.publish("config.updated", { kind: "repo" });
    const board = await refresh.route, oldBoard = await board.fetch();
    runtime.cards.updateCard(archived.id, { cardUi: { openui: 'root = Col([Markdown("Rollout verified"), Markdown("Updated details")])' } });
    await modal.getByText("Updated details").waitFor();
    await load.fulfill({ response: oldDetail });
    const applied = page.waitForResponse("**/api/bootstrap");
    await board.fulfill({ response: oldBoard });
    await applied;
    await modal.getByText("Updated details").waitFor();
    await page.route(summary, (route) => route.fulfill({ status: 503 }), { times: 1 });
    offlineUpdate((store) => store.updateCard(archived.id, { cardUi: { openui: 'root = Col([Markdown("Rollout verified"), Markdown("Final details")])' } }));
    const retryModal = modal.getByRole("button", { name: "Try again" });
    await retryModal.waitFor();
    await modal.getByText("Updated details").waitFor();
    await retryModal.click();
    await modal.getByText("Final details").waitFor();
    await modal.getByRole("button", { name: "Close" }).click();
    await stub.getByText("Rollout verified", { exact: true }).waitFor();
    await page.keyboard.press("Control+k");
    const search = page.getByRole("combobox", { name: "Search commands" });
    await search.fill(archived.title);
    await search.press("Enter");
    await page.getByRole("heading", { name: archived.title, level: 1 }).waitFor();
    await stub.getByRole("button", { name: "Open" }).click();
    await modal.getByText("Final details").waitFor();
    await modal.getByRole("button", { name: "Close" }).click();
    const history = page.getByText("Original release report"), composer = page.getByRole("textbox", { name: /^Message #/u });
    await history.waitFor();
    await composer.waitFor();
    await page.route(summary, (route) => route.fulfill({ status: 503 }), { times: 1 });
    offlineUpdate((store) => store.addEntry(archived.id, { by: mate, kind: "report", text: "Follow-up release report" }));
    const retryPage = page.getByRole("button", { name: "Try again" });
    await retryPage.waitFor();
    await history.waitFor();
    await stub.getByRole("button", { name: "Open" }).click();
    await modal.getByText("Final details").waitFor();
    await modal.getByRole("button", { name: "Close" }).click();
    await composer.waitFor({ state: "hidden" });
    await retryPage.click();
    await page.getByText("Follow-up release report").waitFor();
    await composer.waitFor();
    await page.keyboard.press("Control+k");
    await search.fill(decision.title);
    await search.press("Enter");
    const decisionReply = page.getByRole("textbox", { name: "Decision reply" });
    const decisionComposer = page.getByRole("textbox", { name: "Send decision to First Mate" });
    const openDecision = page.getByRole("article", { name: decision.title }).getByRole("button", { name: "Open" });
    await openDecision.click();
    await decisionReply.waitFor();
    const decisionDialog = page.getByRole("dialog", { name: decision.title });
    await decisionDialog.getByRole("button", { name: "Close" }).click();
    const decisionHistory = page.getByText("Prior region research", { exact: true });
    await decisionHistory.waitFor();
    const decisionSummary = `**/api/cards/${decision.id}/summary`;
    const initialSummary = await fetch(`${url}/api/cards/${decision.id}/summary`).then((response) => response.json()) as { card: { updatedAt: number } };
    await page.route(decisionSummary, (route) => route.fulfill({ status: 503 }), { times: 1 });
    runtime.bus.publish("worker.log", { cardId: decision.id });
    await retryPage.waitFor();
    assert.equal(await decisionComposer.count(), 0);
    await openDecision.click();
    await decisionDialog.getByText("Read only", { exact: true }).waitFor();
    assert.equal(await decisionReply.count(), 0);
    const pendingRetry = await pause(decisionSummary);
    await decisionDialog.getByRole("button", { name: "Try again" }).click();
    const retryRoute = await pendingRetry.route;
    await decisionDialog.getByText("Refreshing card...", { exact: true }).waitFor();
    assert.equal(await decisionReply.count(), 0);
    assert.equal(await decisionComposer.count(), 0);
    await decisionHistory.waitFor();
    const retryResponse = await retryRoute.fetch();
    assert.equal((await retryResponse.json()).card.updatedAt, initialSummary.card.updatedAt);
    await retryRoute.fulfill({ response: retryResponse });
    await decisionReply.waitFor();
    await decisionDialog.getByRole("button", { name: "Close" }).click();
    await decisionComposer.waitFor();

    await page.unroute("**/api/diagnostics", serveWarning);
    await page.route("**/api/diagnostics", (route) => route.fulfill({ status: 503 }));
    const charterCheck = page.waitForResponse("**/api/diagnostics");
    runtime.bus.publish("config.updated", { kind: "charter" });
    assert.equal((await charterCheck).status(), 503);
    await sidebar.getByTitle("Last known health issues", { exact: true }).waitFor();
    await sidebar.getByRole("button", { name: /^Home/u }).click();
    await page.getByRole("button", { name: /issues? \(last known\)/u }).click();
    await page.getByText("Health check unavailable").waitFor();
    const knownWarning = page.getByText("Fixture account: Needs sign-in", { exact: true });
    await knownWarning.waitFor();
    const recheck = await pause("**/api/diagnostics?probe=true");
    await page.getByRole("button", { name: "Re-check" }).click();
    const recheckRoute = await recheck.route;
    await page.getByText("Checking Fleet health...", { exact: true }).waitFor();
    await knownWarning.waitFor();
    await sidebar.getByTitle("Last known health issues", { exact: true }).waitFor();
    const resync = page.waitForResponse("**/api/bootstrap");
    runtime.bus.publish("config.updated", { kind: "charter" });
    await resync;
    const repairedReport = await recheckRoute.fetch();
    assert(repairedReport.ok());
    await recheckRoute.fulfill({ response: repairedReport });
    await knownWarning.waitFor({ state: "hidden" });
    await page.getByText("No projects added yet").waitFor();
    await page.route("**/api/bootstrap", (route) => route.fulfill({ status: 503 }), { times: 1 });
    await page.route("**/api/diagnostics", serveWarning);
    const failedBoard = page.waitForResponse("**/api/bootstrap");
    runtime.bus.publish("config.updated", { kind: "repo" });
    assert.equal((await failedBoard).status(), 503);
    await knownWarning.waitFor();
    await sidebar.getByTitle("Health issues", { exact: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
  runtime.cards.close();
  assert.equal((await watch()).ok, false, "A broken board must still fail the deployment watch");
  assert((await fetch(`${url}/api/health`)).ok);
  console.log("PASS: Bootstrap renders independently, hydrates closed cards, retains open history through failed refreshes and fails the watch on board failure.");
} finally {
  server.stop(true);
  await runtime.stop();
  runtime.cards.close();
  rmSync(home, { recursive: true, force: true });
}
