import { expectedCardLabel } from "./expectedCardLabel.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { chromium, type Locator, type Page, type Route } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { findChromeBinary } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-chat-optimistic-")), shots = process.argv[2];
const first = "Check the release checklist", steer = "Include the mobile release", failure = "Keep this unsuccessful draft", unrouted = "Send while no model is routable";
const answer = "The mobile release is ready.", cardNote = "Add these details to the card";
const liveText = "Live note published while history was stale", archived = "Archived release note from the older history snapshot", busyStart = "Audit the rollout notes", afterBusy = "Add the desktop release too", otherPrompt = "Prompt from another tab", otherAnswer = "Answered the other tab.", heldPrompt = "Held composer prompt", heldAnswer = "Answered the held prompt.", heldSteer = "Also check the docs", heldSteerAnswer = "The docs are checked.", afterBusyAnswer = "The desktop release is added.", busyReply = "The rollout notes are audited.", idleSecond = "And the mobile release too", rapidFirst = "Check the changelog", rapidFirstAnswer = "The changelog is checked.", rapidSecond = "Check the license", rapidSecondAnswer = "The license is checked.", seg1 = "Review the roadmap", seg2 = "Also check the owners", seg2Answer = "The owners are checked.", idleSecondAnswer = "The mobile release is added.";
const initialSnapshot = Promise.withResolvers<void>(), releaseSnapshot = Promise.withResolvers<void>(), resyncSnapshot = Promise.withResolvers<void>(), releaseResync = Promise.withResolvers<void>(), toolStarted = Promise.withResolvers<void>(), toolRelease = Promise.withResolvers<void>(), busyToolStarted = Promise.withResolvers<void>(), busyToolRelease = Promise.withResolvers<void>(), lateToolStarted = Promise.withResolvers<void>(), lateToolRelease = Promise.withResolvers<void>(), otherToolStarted = Promise.withResolvers<void>(), otherToolRelease = Promise.withResolvers<void>(), heldToolStarted = Promise.withResolvers<void>(), rapidToolStarted = Promise.withResolvers<void>(), seg1ToolStarted = Promise.withResolvers<void>(), seg1ToolRelease = Promise.withResolvers<void>(), seg2ToolStarted = Promise.withResolvers<void>(), seg2ToolRelease = Promise.withResolvers<void>(), rapidToolRelease = Promise.withResolvers<void>(), heldToolRelease = Promise.withResolvers<void>();
const gate = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() { toolStarted.resolve(); await toolRelease.promise; return new Response("OK"); } });
const lateGate = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() { lateToolStarted.resolve(); await lateToolRelease.promise; return new Response("OK"); } });
const otherGate = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() { otherToolStarted.resolve(); await otherToolRelease.promise; return new Response("OK"); } });
const heldGate = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() { heldToolStarted.resolve(); await heldToolRelease.promise; return new Response("OK"); } });
const rapidGate = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() { rapidToolStarted.resolve(); await rapidToolRelease.promise; return new Response("OK"); } });
const seg1Gate = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() { seg1ToolStarted.resolve(); await seg1ToolRelease.promise; return new Response("OK"); } });
const seg2Gate = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() { seg2ToolStarted.resolve(); await seg2ToolRelease.promise; return new Response("OK"); } });
const busyGate = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() { busyToolStarted.resolve(); await busyToolRelease.promise; return new Response("OK"); } });
new ConfigStore(home).update({ piAuthPath: join(home, "no-auth"), piTiersPath: join(home, "no-tiers") });
const runtime = await createFleetInstance({ fleetHome: home, peerDiscovery: () => [], beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
  scenario(text, round) {
    if (text.startsWith(first) && round === 0) return fauxAssistantMessage([fauxToolCall("bash", { command: `curl -fsS ${gate.url.href}` })], { stopReason: "toolUse" });
    if (text.startsWith(steer)) return fauxAssistantMessage(answer);
    if (text.startsWith(busyStart) && round === 0) return fauxAssistantMessage([fauxToolCall("bash", { command: `curl -fsS ${busyGate.url.href}` })], { stopReason: "toolUse" });
    if (text.startsWith(otherPrompt)) return round === 0 ? fauxAssistantMessage([fauxToolCall("bash", { command: `curl -fsS ${otherGate.url.href}` })], { stopReason: "toolUse" }) : fauxAssistantMessage(otherAnswer);
    if (text.startsWith(heldSteer)) return fauxAssistantMessage(heldSteerAnswer);
    if (text.startsWith(heldPrompt)) return round === 0 ? fauxAssistantMessage([fauxToolCall("bash", { command: `curl -fsS ${heldGate.url.href}` })], { stopReason: "toolUse" }) : fauxAssistantMessage(heldAnswer);
    if (text.startsWith(busyStart)) return fauxAssistantMessage(busyReply);
    if (text.startsWith(seg2)) return round === 0 ? fauxAssistantMessage([fauxToolCall("bash", { command: `curl -fsS ${seg2Gate.url.href}` })], { stopReason: "toolUse" }) : fauxAssistantMessage(seg2Answer);
    if (text.startsWith(seg1)) return round === 0 ? fauxAssistantMessage([fauxToolCall("bash", { command: `curl -fsS ${seg1Gate.url.href}` })], { stopReason: "toolUse" }) : fauxAssistantMessage("The roadmap is reviewed.");
    if (text.startsWith(rapidFirst)) return fauxAssistantMessage(rapidFirstAnswer);
    if (text.startsWith(rapidSecond)) return round === 0 ? fauxAssistantMessage([fauxToolCall("bash", { command: `curl -fsS ${rapidGate.url.href}` })], { stopReason: "toolUse" }) : fauxAssistantMessage(rapidSecondAnswer);
    if (text.startsWith(idleSecond)) return fauxAssistantMessage(idleSecondAnswer);
    if (text.startsWith(afterBusy)) return round === 0 ? fauxAssistantMessage([fauxToolCall("bash", { command: `curl -fsS ${lateGate.url.href}` })], { stopReason: "toolUse" }) : fauxAssistantMessage(afterBusyAnswer);
  },
}) });
const card = runtime.cards.create({ mate: "firstmate", title: "Track the release", body: "Audit the rollout", state: "held", holder: "firstmate" });
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0, webDistDir: resolve("web/dist") });
const url = `http://127.0.0.1:${server.port}`;
function disconnectableEvents() {
  const drop = Promise.withResolvers<void>();
  const events = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() {
    const response = await fetch(`${url}/api/events`);
    assert(response.ok && response.body, "the real SSE endpoint returns a stream");
    const stream = response.body.pipeThrough(new TransformStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("retry: 1\n\n"));
        void drop.promise.then(() => controller.terminate());
      },
    }));
    return new Response(stream, { headers: response.headers });
  } });
  return { events, drop };
}
const { events: firstEvents, drop: dropEvents } = disconnectableEvents();
const eventsPath = (u: URL) => u.pathname === "/api/events";
const historyPath = (u: URL) => u.pathname === "/api/chats/firstmate";
const matePath = "/api/chats/firstmate/messages", cardPath = `/api/cards/${card.id}/messages`;
const browser = await chromium.launch({ executablePath: findChromeBinary(), chromiumSandbox: process.env.FLEET_WORKER_SANDBOX !== "1" });
const reached = <T>(gate: Promise<T>, label: string) => Promise.race([gate, new Promise<never>((_, reject) => AbortSignal.timeout(5000).addEventListener("abort", () => reject(new Error(`Timed out waiting for ${label}`))))]);
const frames = (page: Page) => page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
const single = async (bubble: Locator) => { await bubble.waitFor(); assert.equal(await bubble.count(), 1); };
const delayPosts = async (page: Page, path: string, count: number) => {
  const gates = Array.from({ length: count }, () => ({ intercepted: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }));
  let next = 0;
  await page.route((u) => u.pathname === path, async (route) => {
    const gate = gates[next++];
    if (!gate) { await route.continue(); return; }
    gate.intercepted.resolve();
    await gate.release.promise;
    await route.continue();
  });
  return gates.map((gate) => ({ intercepted: gate.intercepted.promise, release: gate.release.resolve }));
};
const delayPost = async (page: Page, path: string, reject = false) => {
  const intercepted = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  await page.route((u) => u.pathname === path, async (route) => {
    intercepted.resolve();
    await release.promise;
    if (reject) await route.fulfill({ status: 422, json: { error: "Rejected by test server" } });
    else await route.continue();
  }, { times: 1 });
  return { intercepted: intercepted.promise, release: release.resolve };
};
const attach = async (page: Page, name: string) => {
  await page.locator('.fleet-composer input[type="file"]').setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from("Release notes") });
  await page.getByRole("button", { name: `Remove ${name}` }).waitFor();
};
function countHistoryReads(page: Page) {
  let count = 0;
  page.on("request", (request) => {
    if (request.method() === "GET" && historyPath(new URL(request.url()))) count++;
  });
  return () => count;
}
async function pauseBoot(page: Page) {
  const now = Date.now();
  await page.clock.install({ time: now - 60_000 });
  await page.clock.pauseAt(now);
}
async function verifyHistoryRecovery() {
  const message = (id: string, text: string) => ({ id, text, mateId: "firstmate", role: "assistant" as const, ts: Date.now() });
  const stored = message("history-before-boot", "Stored note from before chat opened");
  const missed = message("history-during-disconnect", "Stored note from while the stream was down");
  const history = runtime.getChatHistory("firstmate");
  const offline = await browser.newPage(), recovering = await browser.newPage();
  const { events, drop } = disconnectableEvents();
  history.push(stored);
  try {
    offline.setDefaultTimeout(5000);
    recovering.setDefaultTimeout(5000);
    const offlineReads = countHistoryReads(offline), opening = Promise.withResolvers<void>();
    await offline.route(eventsPath, () => opening.resolve());
    await pauseBoot(offline);
    await offline.goto(url, { waitUntil: "domcontentloaded" });
    await reached(opening.promise, "the held initial SSE request");
    assert.equal(offlineReads(), 0, "history has not loaded before the fallback window");
    await offline.clock.runFor(1000);
    await offline.clock.resume();
    await offline.getByText(stored.text, { exact: true }).waitFor();
    assert.equal(offlineReads(), 1, "the fallback loads stored history without any SSE open");

    const reads = countHistoryReads(recovering);
    await recovering.route(eventsPath, (route) => route.continue({ url: events.url.href }), { times: 1 });
    await recovering.route(historyPath, (route) => route.fulfill({ status: 503, json: { error: "History temporarily unavailable" } }), { times: 1 });
    await pauseBoot(recovering);
    await recovering.goto(url, { waitUntil: "domcontentloaded" });
    await recovering.getByText(stored.text, { exact: true }).waitFor();
    assert.equal(reads(), 2, "the open connection recovers from one failed snapshot GET without the fallback timer");
    await recovering.clock.resume();

    const reconnecting = Promise.withResolvers<void>(), reopen = Promise.withResolvers<void>();
    await recovering.route(eventsPath, async (route) => {
      reconnecting.resolve();
      await reopen.promise;
      await route.continue();
    }, { times: 1 });
    drop.resolve();
    await reached(reconnecting.promise, "the reconnect after the stream drops");
    missed.ts = Date.now();
    history.push(missed);
    await frames(recovering);
    assert.equal(reads(), 2, "history is unchanged before the stream reopens");
    const repaired = recovering.getByText(missed.text, { exact: true });
    assert.equal(await repaired.count(), 0);
    reopen.resolve();
    await repaired.waitFor();
    assert.equal(reads(), 3, "the reconnect snapshot alone restores the missed row");
  } finally {
    await Promise.all([offline.close(), recovering.close()]);
    events.stop(true);
    for (const row of [stored, missed]) {
      const index = history.indexOf(row);
      if (index >= 0) history.splice(index, 1);
    }
  }
}
try {
  if (shots) mkdirSync(shots, { recursive: true });
  await verifyHistoryRecovery();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: "dark", reducedMotion: "reduce" });
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const composer = page.getByRole("textbox", { name: "Message First Mate" }), thinking = page.locator(`[data-activity-drawer="live"] > button`).filter({ hasText: /^Thinking(?: ·|$)/u });
  const bubble = (text: string) => page.locator(".fleet-user-message").filter({ hasText: text });
  const connections = [firstEvents.url.href, undefined].map((url) => ({ url, requested: Promise.withResolvers<void>(), release: Promise.withResolvers<void>(), opened: Promise.withResolvers<void>() }));
  const [boot, reconnect] = [connections[0]!, connections[1]!];
  const historyReads = countHistoryReads(page);
  let eventRequests = 0, nativeOpens = 0;
  await page.route(eventsPath, async (route) => {
    const connection = connections[eventRequests++]!;
    connection.requested.resolve();
    await connection.release.promise;
    await route.continue(connection.url ? { url: connection.url } : {});
  }, { times: connections.length });
  await page.exposeFunction("observeChatOpen", () => connections[nativeOpens++]?.opened.resolve());
  await page.exposeFunction("holdChatSnapshot", async (index: number) => { if (index === 1) { initialSnapshot.resolve(); await releaseSnapshot.promise; } else { resyncSnapshot.resolve(); await releaseResync.promise; } });
  await page.addInitScript(() => {
    const tracked = window as typeof window & { observeChatOpen: () => void; holdStamped?: boolean; holdRows?: boolean; heldFrames: (() => void)[]; heldRows: (() => void)[]; releaseStamped: () => void; releaseRows: () => void };
    tracked.heldFrames = [];
    tracked.heldRows = [];
    tracked.releaseRows = () => { tracked.holdRows = false; for (const deliver of tracked.heldRows.splice(0)) deliver(); };
    tracked.releaseStamped = () => { tracked.holdStamped = false; for (const deliver of tracked.heldFrames.splice(0)) deliver(); };
    const addListener = EventSource.prototype.addEventListener as (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => void;
    EventSource.prototype.addEventListener = function (this: EventSource, type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) {
      if (type !== "fleet" || typeof listener !== "function") return addListener.call(this, type, listener, options);
      addListener.call(this, "open", (event) => {
        if (event.isTrusted && this.readyState === EventSource.OPEN) tracked.observeChatOpen();
      });
      return addListener.call(this, type, (event: Event) => {
        const parsed = JSON.parse((event as MessageEvent<string>).data) as { type: string; data: { stream?: { startedAt?: number }; message?: { role?: string } } };
        if (parsed.type === "chat.message" && tracked.holdRows && parsed.data.message?.role === "user") tracked.heldRows.push(() => listener.call(this, event));
        else if (parsed.type === "chat.stream" && tracked.holdStamped && (tracked.heldFrames.length > 0 || parsed.data.stream?.startedAt !== undefined)) tracked.heldFrames.push(() => listener.call(this, event));
        else listener.call(this, event);
      }, options);
    } as typeof EventSource.prototype.addEventListener;
  });
  await page.addInitScript((marker) => {
    const fetchFromServer = window.fetch;
    let chatFetches = 0;
    window.fetch = (async (url: Parameters<typeof fetch>[0], options?: RequestInit) => {
      const index = typeof url === "string" && url.startsWith("/api/chats/firstmate?") ? ++chatFetches : 0;
      const response = await fetchFromServer(url, options);
      if (index >= 1 && index <= 2) {
        await (window as typeof window & { holdChatSnapshot: (index: number) => Promise<void> }).holdChatSnapshot(index);
        if (index !== 1) return response;
        const body = await response.json() as { messages: unknown[] };
        body.messages = [{ id: "archived-note", mateId: "firstmate", role: "assistant", text: marker, ts: Date.now() - 60_000 }, ...body.messages];
        return new Response(JSON.stringify(body), { status: response.status, headers: { "Content-Type": "application/json" } });
      }
      return response;
    }) as typeof fetch;
  }, archived);
  await pauseBoot(page);
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await reached(boot.requested.promise, "the initial SSE request");
  assert.equal(historyReads(), 0, "history waits for a healthy initial connection");
  boot.release.resolve();
  await reached(boot.opened.promise, "the native initial SSE open");
  await reached(initialSnapshot.promise, "the initial history request");
  await page.clock.runFor(1000);
  await page.clock.setSystemTime(Date.now());
  await page.clock.resume();
  await composer.waitFor();
  await frames(page);
  assert.equal(historyReads(), 1, "boot reads history once");
  dropEvents.resolve();
  await reached(reconnect.requested.promise, "the SSE retry after the stream closes");
  await frames(page);
  assert.equal(historyReads(), 1, "disconnect does not read history before reconnecting");
  reconnect.release.resolve();
  await reached(reconnect.opened.promise, "the native SSE reopen");
  await reached(resyncSnapshot.promise, "the connection history resync");
  assert.equal(historyReads(), 2, "reconnect reads fresh history once");
  await attach(page, "release.txt");
  const firstPost = await delayPost(page, matePath);
  await composer.fill(first);
  await composer.press("Enter");
  await reached(firstPost.intercepted, "the first send request");
  await single(bubble(first));
  await thinking.waitFor();
  const drawerButton = page.locator('[data-activity-drawer="live"] > button');
  const seconds = async () => Number.parseFloat((await drawerButton.textContent())?.match(/· (\d+(?:\.\d+)?)s$/u)?.[1] ?? "NaN");
  await page.getByRole("button", { name: /^Thinking · [1-9]/u }).click();
  const firstElapsed = await seconds();
  assert.equal(await composer.inputValue(), "");
  const firstNode = await bubble(first).elementHandle();
  await bubble(first).getByRole("link", { name: /release\.txt/u }).waitFor();
  if (shots) await page.screenshot({ path: join(shots, "optimistic-thinking.png") });

  await page.evaluate(() => { (window as typeof window & { holdRows?: boolean }).holdRows = true; });
  const ownedNode = await drawerButton.elementHandle();
  firstPost.release();
  await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
  await reached(toolStarted.promise, "the live tool gate");
  await page.locator('[data-activity-drawer="live"]').getByText(new RegExp(`:${gate.port}`, "u")).first().waitFor();
  await page.locator('[data-activity-drawer="live"] > button[aria-expanded="true"]').filter({ hasText: /· [1-9]/u }).waitFor();
  assert((await seconds()) >= firstElapsed, "the live frame keeps the optimistic Thinking timer");
  assert.equal(await ownedNode?.evaluate((node) => node.isConnected), true, "a live start ahead of the stored row still belongs to the pending send");
  assert(await page.evaluate((text) => {
    const prompt = [...document.querySelectorAll(".fleet-user-message")].find((node) => node.textContent?.includes(text)), live = document.querySelector('[data-activity-drawer="live"]');
    return !!prompt && !!live && !!(prompt.compareDocumentPosition(live) & Node.DOCUMENT_POSITION_FOLLOWING);
  }, first), "the owning prompt stays above its live reply while the stored row is still in flight");
  await page.evaluate(() => (window as typeof window & { releaseRows: () => void }).releaseRows());
  const ackedDrawer = await drawerButton.elementHandle();
  const firstHistory = runtime.getChatHistory("firstmate"), firstRow = firstHistory.findIndex((row) => row.role === "user" && row.text.startsWith(first));
  const acknowledged = { ...firstHistory[firstRow]!, awaitingReply: undefined };
  firstHistory[firstRow] = acknowledged;
  runtime.bus.publish("chat.message", { mateId: "firstmate", message: acknowledged });
  const liveNote = { id: "live-note", mateId: "firstmate", role: "assistant" as const, text: liveText, ts: Date.now() };
  runtime.getChatHistory("firstmate").push(liveNote);
  runtime.bus.publish("chat.message", { mateId: "firstmate", message: liveNote });
  await page.getByText(liveText, { exact: true }).waitFor();
  assert.equal(await ackedDrawer?.evaluate((node) => node.isConnected), true, "acknowledging the send while its stream is still busy keeps the same live drawer");
  assert((await seconds()) >= firstElapsed, "acknowledging the send while its stream is still busy keeps the Thinking clock");
  assert.equal(await page.getByRole("button", { name: "Stop", exact: true }).count(), 1, "the turn is still running after the acknowledgement");
  assert.equal(await page.getByText(archived, { exact: true }).count(), 0, "the archived marker exists only in the held history response");
  releaseSnapshot.resolve();
  await page.getByText(archived, { exact: true }).waitFor();
  assert.equal(await page.getByText(liveText, { exact: true }).count(), 1, "consuming an older history response must keep newer live messages");
  await frames(page);
  assert.equal(await firstNode?.evaluate((node) => node.isConnected), true, "an older history response must not remove the confirmed bubble");
  assert.equal(await page.getByRole("button", { name: "Stop", exact: true }).count(), 1, "older history must not replace the active turn");
  await single(bubble(first));

  const steerPost = await delayPost(page, matePath);
  await composer.fill(steer);
  await composer.press("Enter");
  await reached(steerPost.intercepted, "the steer request");
  await single(bubble(steer));
  assert.equal(await page.getByText("Steering · delivered at next step").count(), 0, "an unconfirmed send must not claim a delivery state");
  const steerNode = await bubble(steer).elementHandle();
  assert.equal(await page.getByRole("button", { name: "Remove", exact: true }).count(), 0);
  const steerResponse = page.waitForResponse((r) => new URL(r.url()).pathname === matePath && r.ok());
  steerPost.release();
  await steerResponse;
  await page.getByText("Steering · delivered at next step").waitFor();
  await page.getByRole("button", { name: "Remove", exact: true }).waitFor();
  assert.equal(await steerNode?.evaluate((node) => node.isConnected), true, "confirmed queued steer must reuse the original bubble");
  await single(bubble(steer));
  if (shots) {
    await page.screenshot({ path: join(shots, "optimistic-steer.png") });
  }
  toolRelease.resolve();
  await page.getByText(answer, { exact: true }).waitFor();
  await page.getByRole("button", { name: "Stop", exact: true }).waitFor({ state: "hidden" });
  await thinking.waitFor({ state: "hidden" });
  await single(bubble(steer));
  await single(bubble(first));

  const failedPost = await delayPost(page, matePath, true);
  await attach(page, "draft.txt");
  await composer.fill(failure);
  await composer.press("Enter");
  await reached(failedPost.intercepted, "the rejected send request");
  await single(bubble(failure));
  await thinking.waitFor();
  failedPost.release();
  await page.getByRole("alert").filter({ hasText: "Message not sent. Your draft is ready to resend." }).waitFor();
  await bubble(failure).waitFor({ state: "detached" });
  await thinking.waitFor({ state: "hidden" });
  assert.equal(await composer.inputValue(), failure);
  await page.getByRole("button", { name: "Remove draft.txt" }).waitFor();
  if (shots) await page.screenshot({ path: join(shots, "send-failed-draft-restored.png") });

  const resolveModel = runtime.router.resolve.bind(runtime.router);
  runtime.router.resolve = async () => null;
  try {
    await composer.fill(unrouted);
    await composer.press("Enter");
    await single(bubble(unrouted));
    await thinking.waitFor({ state: "hidden" });
    await frames(page);
    await single(bubble(unrouted));
    await page.getByText(/Mate reply not delivered: .*No authenticated LLM model available/u).waitFor();
    assert.equal(await page.getByRole("alert").count(), 0, "a stored send whose model selection failed is not an unsent draft");
  } finally {
    runtime.router.resolve = resolveModel;
  }

  await composer.fill(busyStart);
  await composer.press("Enter");
  await reached(busyToolStarted.promise, "the second live tool gate");
  await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
  const lateGates = await delayPosts(page, matePath, 2), lateSteer = lateGates[0]!, secondPost = lateGates[1]!;
  await composer.fill(afterBusy);
  await composer.press("Enter");
  await reached(lateSteer.intercepted, "the late steer request");
  await single(bubble(afterBusy));
  busyToolRelease.resolve();
  await page.getByRole("button", { name: "Stop", exact: true }).waitFor({ state: "hidden" });
  await thinking.waitFor();
  await single(bubble(afterBusy));
  assert((await bubble(afterBusy).boundingBox())!.y < (await thinking.boundingBox())!.y, "Thinking for a send appears after that send");
  await composer.fill(idleSecond);
  await composer.press("Enter");
  await reached(secondPost.intercepted, "the second idle send request");
  await single(bubble(idleSecond));
  const inOrder = await page.evaluate(([reply, first, second]) => {
    const chat = document.querySelector(".fleet-chat")!;
    const replyNode = [...chat.querySelectorAll<HTMLElement>("*")].find((node) => node.childElementCount === 0 && node.textContent === reply && node.checkVisibility({ visibilityProperty: true }));
    const bubble = (text: string) => [...chat.querySelectorAll<HTMLElement>(".fleet-user-message")].find((node) => node.textContent?.includes(text));
    const live = chat.querySelector<HTMLElement>('[data-activity-drawer="live"]');
    const before = (a?: Node | null, b?: Node | null) => !!a && !!b && !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    return before(replyNode, bubble(first!)) && before(bubble(first!), bubble(second!)) && before(bubble(second!), live);
  }, [busyReply, afterBusy, idleSecond]);
  assert(inOrder, "the settled reply, then each unconfirmed send in send order, then Thinking");
  await page.locator('[data-activity-drawer="live"] > button').filter({ hasText: /· [1-9]/u }).click();
  const lateElapsed = await seconds();
  lateSteer.release();
  await reached(lateToolStarted.promise, "the late tool gate");
  await page.locator('[data-activity-drawer="live"]').getByText(new RegExp(`:${lateGate.port}`, "u")).first().waitFor();
  await page.locator('[data-activity-drawer="live"] > button[aria-expanded="true"]').filter({ hasText: /· [1-9]/u }).waitFor();
  assert((await seconds()) >= lateElapsed, "the late handoff keeps the optimistic Thinking timer");
  lateToolRelease.resolve();
  const lateReply = page.locator("[data-transcript-row]").filter({ has: page.getByText(afterBusyAnswer, { exact: true }) });
  await lateReply.getByRole("button", { name: "Copy response" }).waitFor();
  const lateTrace = lateReply.getByRole("button", { name: "Thinking · 1 step", exact: true });
  assert.equal(await lateTrace.getAttribute("aria-expanded"), "false", "an open live trace collapses when its answer settles");
  await lateTrace.click();
  await lateReply.getByText(new RegExp(`:${lateGate.port}`, "u")).first().waitFor();
  await lateTrace.click();
  secondPost.release();
  await page.getByText(idleSecondAnswer, { exact: true }).waitFor();
  await thinking.waitFor({ state: "hidden" });
  await single(bubble(afterBusy));

  const heldSend = await delayPost(page, matePath);
  await composer.fill(heldPrompt);
  await composer.press("Enter");
  await reached(heldSend.intercepted, "the held composer request");
  await page.locator('[data-activity-drawer="live"] > button').filter({ hasText: /· [1-9]/u }).click();
  await page.evaluate(() => {
    const tracked = window as typeof window & { inheritedDrawer?: boolean };
    tracked.inheritedDrawer = false;
    new MutationObserver(() => {
      if (document.querySelector('button[aria-label="Stop"]') && document.querySelector('[data-activity-drawer="live"] > button[aria-expanded="true"]')) tracked.inheritedDrawer = true;
    }).observe(document.body, { subtree: true, childList: true, attributes: true });
  });
  void runtime.sendChatMessage("firstmate", otherPrompt);
  await reached(otherToolStarted.promise, "the other turn's tool gate");
  await page.locator('[data-activity-drawer="live"] > button[aria-expanded="false"]').first().waitFor();
  assert.equal(await page.evaluate(() => (window as typeof window & { inheritedDrawer?: boolean }).inheritedDrawer), false, "no frame of a turn from elsewhere shows a pending send's open drawer");
  assert.equal(await page.locator('[data-activity-drawer="live"] > button[aria-expanded="true"]').count(), 0, "a turn from elsewhere does not inherit a pending send's open drawer");
  otherToolRelease.resolve();
  await page.getByText(otherAnswer, { exact: true }).waitFor();
  await page.locator('[data-activity-drawer="live"] > button[aria-expanded="true"]').filter({ hasText: /· [1-9]/u }).waitFor();
  await page.evaluate(() => { (window as typeof window & { holdStamped?: boolean }).holdStamped = true; });
  const heldStored = Promise.withResolvers<number>(), unsubscribe = runtime.bus.subscribe(({ type, data }) => {
    const row = data.message as { role?: string; text?: string; ts?: number } | undefined;
    if (type === "chat.message" && row?.role === "user" && row.text?.startsWith(heldPrompt)) heldStored.resolve(row.ts ?? 0);
  });
  heldSend.release();
  const storedAt = await reached(heldStored.promise, "the stored held send");
  unsubscribe();
  const trailingWake = { id: "trailing-wake", mateId: "firstmate", role: "system" as const, text: "- Routine housekeeping after the held send", ts: storedAt + 1, fleetWake: { status: "delivered" as const } };
  runtime.getChatHistory("firstmate").push(trailingWake);
  runtime.bus.publish("chat.message", { mateId: "firstmate", message: trailingWake });
  await reached(heldToolStarted.promise, "the held turn's tool gate");
  await page.locator("[data-fleet-wake]").waitFor({ state: "attached" });
  assert.equal(await page.locator('[data-activity-drawer="live"] > button[aria-expanded="true"]').count(), 1, "the pending send's drawer stays open while its timestamped frames are held");
  assert.equal(await page.locator('[data-activity-drawer="live"]').getByText(new RegExp(`:${heldGate.port}`, "u")).count(), 0, "the held frames have not reached the page");
  await page.evaluate(() => (window as typeof window & { releaseStamped: () => void }).releaseStamped());
  await page.locator('[data-activity-drawer="live"]').getByText(new RegExp(`:${heldGate.port}`, "u")).first().waitFor();
  await page.locator('[data-activity-drawer="live"] > button[aria-expanded="true"]').waitFor();
  const steerAdmitted = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === matePath);
  await composer.fill(heldSteer);
  await composer.press("Enter");
  await single(bubble(heldSteer));
  assert.equal((await steerAdmitted).ok(), true, "the steer request is accepted while the held tool is still running");
  assert.equal(runtime.getChatHistory("firstmate").find((row) => row.text.startsWith(heldSteer))?.delivery, "steer", "the steer joins the running turn instead of starting a new one");
  heldToolRelease.resolve();
  await page.getByText(heldSteerAnswer, { exact: true }).waitFor();
  await thinking.waitFor({ state: "hidden" });
  const ownedDrawer = page.locator('[data-activity-drawer="history"]').filter({ hasText: /^Thinking · 1 step\d/u });
  await ownedDrawer.waitFor();
  assert.equal(await ownedDrawer.locator(":scope > button").getAttribute("aria-expanded"), "true", "the unanswered pre-steer segment keeps its open tool trace, even with a wake grouped beside it");
  const quietWake = { id: "quiet-wake", mateId: "firstmate", role: "system" as const, text: "- Quiet housekeeping after the held turn", ts: Date.now() + 5, fleetWake: { status: "delivered" as const } };
  const afterWake = { id: "after-wake", mateId: "firstmate", role: "user" as const, text: "Message after the quiet wake", ts: quietWake.ts + 1 };
  for (const message of [quietWake, afterWake]) {
    runtime.getChatHistory("firstmate").push(message);
    runtime.bus.publish("chat.message", { mateId: "firstmate", message });
  }
  const wakeOnly = page.locator('[data-activity-drawer="history"]').filter({ hasText: /^Thinking\d/u });
  await wakeOnly.waitFor();
  assert.equal(await wakeOnly.locator(":scope > button").getAttribute("aria-expanded"), "false", "a background-only wake drawer never inherits a send's open choice");
  await single(bubble(afterBusy));

  const isHistory = (url: URL) => url.pathname === "/api/chats/firstmate";
  const offlineHistory = (route: Route) => route.abort();
  const rapidGates = await delayPosts(page, matePath, 2), rapidA = rapidGates[0]!, rapidB = rapidGates[1]!;
  await page.evaluate(() => { (window as typeof window & { holdRows?: boolean }).holdRows = true; });
  await composer.fill(rapidFirst);
  await composer.press("Enter");
  await reached(rapidA.intercepted, "the first rapid send request");
  await composer.fill(rapidSecond);
  await composer.press("Enter");
  await reached(rapidB.intercepted, "the second rapid send request");
  await drawerButton.click();
  await page.locator('[data-activity-drawer="live"] > button[aria-expanded="true"]').waitFor();
  await page.route(isHistory, offlineHistory);
  await page.evaluate(() => { (window as typeof window & { holdStamped?: boolean }).holdStamped = true; });
  rapidB.release();
  await reached(rapidToolStarted.promise, "the second rapid send's tool gate");
  await page.waitForFunction(([earlier, later]) => {
    const chat = document.querySelector(".fleet-chat")!, bubble = (text: string) => [...chat.querySelectorAll(".fleet-user-message")].find((node) => node.textContent?.includes(text)), live = chat.querySelector('[data-activity-drawer="live"]');
    const before = (a?: Node | null, b?: Node | null) => !!a && !!b && !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    return before(bubble(later!), live) && before(live, bubble(earlier!));
  }, [rapidFirst, rapidSecond]);
  await page.locator('[data-activity-drawer="live"] > button').filter({ hasText: /^Thinking · [1-9]/u }).waitFor();
  assert.equal(await drawerButton.getAttribute("aria-expanded"), "false", "the later send's drawer does not inherit the earlier unsent send's open choice");
  await drawerButton.click();
  await page.locator('[data-activity-drawer="live"] > button[aria-expanded="true"]').waitFor();
  const rapidNode = await drawerButton.elementHandle(), rapidElapsed = await seconds();
  await page.evaluate(() => (window as typeof window & { releaseStamped: () => void }).releaseStamped());
  await page.locator('[data-activity-drawer="live"]').getByText(new RegExp(`:${rapidGate.port}`, "u")).first().waitFor();
  assert.equal(await rapidNode?.evaluate((node) => node.isConnected), true, "the later send's Thinking drawer carries into its live reply");
  assert.equal(await drawerButton.getAttribute("aria-expanded"), "true", "the later send's open drawer stays open through the handoff");
  assert((await seconds()) >= rapidElapsed, "the later send's Thinking clock keeps running through the handoff");
  assert(await page.evaluate(([earlier, later]) => {
    const chat = document.querySelector(".fleet-chat")!, bubble = (text: string) => [...chat.querySelectorAll(".fleet-user-message")].find((node) => node.textContent?.includes(text)), live = chat.querySelector('[data-activity-drawer="live"]');
    const before = (a?: Node | null, b?: Node | null) => !!a && !!b && !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    return before(bubble(later!), live) && before(live, bubble(earlier!));
  }, [rapidFirst, rapidSecond]), "a later send that the server started first stays above its live reply, with the still-unsent earlier send below");
  rapidToolRelease.resolve();
  await page.getByText(rapidSecondAnswer, { exact: true }).waitFor();
  await page.getByRole("button", { name: "Stop", exact: true }).waitFor({ state: "hidden" });
  assert(await page.evaluate(([prompt, answer]) => {
    const chat = document.querySelector(".fleet-chat")!, bubble = [...chat.querySelectorAll(".fleet-user-message")].find((node) => node.textContent?.includes(prompt!));
    const reply = [...chat.querySelectorAll<HTMLElement>("*")].find((node) => node.childElementCount === 0 && node.textContent === answer && node.checkVisibility({ visibilityProperty: true }));
    return !!bubble && !!reply && !!(bubble.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING);
  }, [rapidSecond, rapidSecondAnswer]), "a finished reply stays below the prompt that started it while that prompt is still unconfirmed");
  await page.unroute(isHistory, offlineHistory);
  await page.evaluate(() => (window as typeof window & { releaseRows: () => void }).releaseRows());
  rapidA.release();
  await page.getByText(rapidFirstAnswer, { exact: true }).waitFor();
  await thinking.waitFor({ state: "hidden" });

  await page.evaluate(() => { (window as typeof window & { holdRows?: boolean }).holdRows = true; });
  await page.route(isHistory, offlineHistory);
  await composer.fill(seg1);
  await composer.press("Enter");
  await reached(seg1ToolStarted.promise, "the first segment's tool gate");
  const segSteerAdmitted = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === matePath);
  await composer.fill(seg2);
  await composer.press("Enter");
  assert.equal((await segSteerAdmitted).ok(), true, "the steer is accepted while the first segment's tool is held");
  seg1ToolRelease.resolve();
  await reached(seg2ToolStarted.promise, "the steer segment's tool gate");
  await page.locator('[data-activity-drawer="live"]').getByText(new RegExp(`:${seg2Gate.port}`, "u")).first().waitFor();
  assert(await page.evaluate((steer) => {
    const chat = document.querySelector(".fleet-chat")!, prompt = [...chat.querySelectorAll(".fleet-user-message")].find((node) => node.textContent?.includes(steer)), live = chat.querySelector('[data-activity-drawer="live"]');
    return !!prompt && !!live && !!(prompt.compareDocumentPosition(live) & Node.DOCUMENT_POSITION_FOLLOWING);
  }, seg2), "the live segment belongs to the steer that started it, so that prompt sits above it");
  seg2ToolRelease.resolve();
  await page.getByText(seg2Answer, { exact: true }).waitFor();
  await page.getByRole("button", { name: "Stop", exact: true }).waitFor({ state: "hidden" });
  assert.equal(await page.locator('[data-activity-drawer="live"]').count(), 0, "an answered send stops showing Thinking even before its stored row arrives");
  assert(await page.evaluate(([first, second, answer]) => {
    const chat = document.querySelector(".fleet-chat")!, bubble = (text: string) => [...chat.querySelectorAll(".fleet-user-message")].find((node) => node.textContent?.includes(text));
    const reply = [...chat.querySelectorAll<HTMLElement>("*")].find((node) => node.childElementCount === 0 && node.textContent === answer && node.checkVisibility({ visibilityProperty: true }));
    const before = (a?: Node | null, b?: Node | null) => !!a && !!b && !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    const firstTrace = [...chat.querySelectorAll<HTMLElement>('[data-activity-drawer="history"]')].some((drawer) => before(bubble(first!), drawer) && before(drawer, bubble(second!)));
    return firstTrace && before(bubble(first!), bubble(second!)) && before(bubble(second!), reply);
  }, [seg1, seg2, seg2Answer]), "each unconfirmed prompt stays above the output of its own segment, including the first segment's tool trace");
  await page.unroute(isHistory, offlineHistory);
  await page.evaluate(() => (window as typeof window & { releaseRows: () => void }).releaseRows());
  await thinking.waitFor({ state: "hidden" });

  const openCard = () => page.locator(`aside [data-card-id="${card.id}"] button[title]`).getByText(card.title, { exact: true }).click();
  await openCard();
  const cardComposer = page.getByRole("textbox", { name: `Message ${expectedCardLabel(card.id)}` });
  await cardComposer.waitFor();
  const cardPost = await delayPost(page, cardPath);
  const cardToken = "ghp_0123456789abcdefghijABCDEFGHIJ";
  await cardComposer.fill(`${cardNote} ${cardToken}`);
  await cardComposer.press("Enter");
  await reached(cardPost.intercepted, "the card send request");
  await single(bubble(cardNote));
  assert.equal(await bubble(cardNote).getByText(cardToken, { exact: false }).count(), 1, "the optimistic bubble shows the submitted text");
  await thinking.waitFor();
  const cardNode = await bubble(cardNote).elementHandle();
  cardPost.release();
  await thinking.waitFor({ state: "hidden" });
  await bubble(cardNote).getByText("[REDACTED:GITHUB_TOKEN]", { exact: false }).waitFor();
  assert.equal(await bubble(cardNote).getByText(cardToken, { exact: false }).count(), 0, "the confirmed bubble shows the server-scrubbed text");
  await single(bubble(cardNote));
  assert.equal(await cardNode?.evaluate((node) => node.isConnected), true, "confirmed card message must reuse the original bubble");
  await cardComposer.pressSequentially("Release notes");
  await cardComposer.press("Shift+Enter");
  await cardComposer.pressSequentially("Keep this unsent");
  await cardComposer.press("Home");
  await cardComposer.pressSequentially("Draft: ");
  const savedDraft = "Release notes\nDraft: Keep this unsent";
  assert.equal(await cardComposer.inputValue(), savedDraft);
  const composingPosted: string[] = [];
  const onRequest = (request: import("playwright").Request) => { if (request.method() === "POST" && new URL(request.url()).pathname === cardPath) composingPosted.push(request.url()); };
  page.on("request", onRequest);
  await cardComposer.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await frames(page);
  assert.deepEqual(composingPosted, [], "confirming a composition must not send the draft");
  page.off("request", onRequest);
  for (const [event, name] of [["paste", "pasted.txt"], ["drop", "dropped.txt"]] as const) {
    await cardComposer.evaluate((el, { event, name }) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["Release material"], name, { type: "text/plain" }));
      el.dispatchEvent(event === "paste"
        ? new ClipboardEvent(event, { bubbles: true, cancelable: true, clipboardData: transfer })
        : new DragEvent(event, { bubbles: true, cancelable: true, dataTransfer: transfer }));
    }, { event, name });
    await page.getByRole("button", { name: `Remove ${name}` }).waitFor();
  }
  await page.reload();
  await openCard();
  await single(bubble(cardNote));
  assert.equal(await cardComposer.inputValue(), savedDraft);
  await page.getByRole("button", { name: "Remove pasted.txt" }).waitFor();
  await page.getByRole("button", { name: "Remove dropped.txt" }).click();
  await page.getByRole("button", { name: "Remove dropped.txt" }).waitFor({ state: "hidden" });
  assert.deepEqual(errors, []);
  console.log("PASS history fallback, retry and reconnect repair; delayed sends, Thinking, attachment reconciliation, steer and draft restore");
} finally {
  toolRelease.resolve();
  busyToolRelease.resolve();
  lateToolRelease.resolve();
  otherToolRelease.resolve();
  rapidToolRelease.resolve();
  seg1ToolRelease.resolve();
  seg2ToolRelease.resolve();
  heldToolRelease.resolve();
  releaseSnapshot.resolve();
  releaseResync.resolve();
  await browser.close();
  gate.stop(true);
  busyGate.stop(true);
  lateGate.stop(true);
  otherGate.stop(true);
  heldGate.stop(true);
  rapidGate.stop(true);
  seg1Gate.stop(true);
  seg2Gate.stop(true);
  firstEvents.stop(true);
  server.stop(true);
  await runtime.stop();
  runtime.cards.close();
  rmSync(home, { recursive: true, force: true });
}
