import { expectedCardLabel } from "./expectedCardLabel.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { chatCopyText } from "../src/harness/chatTranscript.ts";
import { markdownOpenUi } from "../src/ui/openIntelligentUi.tsx";
import { findChromeBinary } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-openui-"));
const shots = process.env["FLEET_OPENUI_SHOTS"];
const gate = Promise.withResolvers<void>();
const prefix = 'root = Col([Markdown("Interactive reply ready."), count, controls])\n$count = 2\ncount = Title(@Plural($count, "reviewer"), "md")\n';
const rest = 'controls = Row([Button("Add reviewer", @Set($count, $count + 1)), Button("Reset count", @Reset($count)), Button("Copy count", @CopyToClipboard(@Plural($count, "reviewer"))), Button("Use this count", @ToAssistant("Use this reviewer count", {view: "review"})), Button("Open notes", @OpenUrl("https://example.invalid/notes"))], 2, null, null, true)';
const seen: string[] = [];
let cardId = "";
const runtime = await createFleetInstance({ fleetHome: home, peerDiscovery: () => [], pollIntervalMs: 30, wakeCoalesceMs: 10, minWakeGapMs: 10,
  beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
    async *textChunks(text) {
      if (text === prefix + rest) { yield prefix; await gate.promise; yield rest; }
      else yield text;
    },
    scenario(text, round, { systemText }) {
      if (text === "Build a reviewer counter") {
        assert(systemText.includes("Your ENTIRE response must be valid openui-lang code"));
        assert(systemText.includes("@CopyToClipboard"));
        assert(!systemText.includes("SearchImage"));
        return fauxAssistantMessage(prefix + rest);
      }
      if (text.includes("Wake with a visual")) return fauxAssistantMessage([fauxText('root = Col([Title("Wake visual card"), Markdown("Finished while you were away.")])'), fauxToolCall("yield", {})], { stopReason: "toolUse" });
      if (text === "Report then fail") {
        if (round === 0) return fauxAssistantMessage([fauxText('root = Col([Title("Round two card"), Markdown("Checking before the failure.")])'), fauxToolCall("bash", { command: "printf checked" })], { stopReason: "toolUse" });
        return fauxAssistantMessage([], { stopReason: "error", errorMessage: "401 Unauthorized" });
      }
      if (text === "Report with a status check") {
        if (round === 0) return fauxAssistantMessage([fauxText('root = Col([Title("Round one card"), Markdown("Checking status.")])'), fauxToolCall("bash", { command: "printf checked" })], { stopReason: "toolUse" });
        return fauxAssistantMessage('root = Col([Markdown("Status follow-up")])');
      }
      if (text === "Show the conditional") return fauxAssistantMessage('$show = true\nroot = $show ? Title("Conditional ready") : Title("Conditional waiting")');
      if (text === "Show the release review") return fauxAssistantMessage(`root = Col([Text("Here is the "live" release review."), CardEmbed(${JSON.stringify(cardId)})])`);
      if (text.startsWith("Use this reviewer count") || text.startsWith("Captain message from card ")) {
        if (text.includes("Confirm zone")) return fauxAssistantMessage(markdownOpenUi("Zone confirmed."));
        if (text.includes("Explain this zone")) return fauxAssistantMessage(markdownOpenUi("Zone feedback noted."));
        seen.push(text);
        return fauxAssistantMessage(markdownOpenUi("Received and recorded."));
      }
    },
  }),
});
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
const url = `http://127.0.0.1:${server.port}`;
const browser = await chromium.launch({ executablePath: findChromeBinary(), headless: true, args: ["--no-sandbox"] });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 980 }, permissions: ["clipboard-read", "clipboard-write"] });
  context.setDefaultTimeout(7000);
  await context.route("https://example.invalid/notes", (route) => route.fulfill({ body: "Review notes" }));
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const nav = page.getByRole("navigation", { name: "Main navigation" });
  const send = async (text: string) => {
    await page.getByRole("textbox", { name: "Message First Mate" }).fill(text);
    await page.getByRole("button", { name: "Send message", exact: true }).click();
  };
  const waitFor = async (condition: () => boolean, message: string) => {
    if (condition()) return;
    const done = Promise.withResolvers<void>();
    const unsubscribe = runtime.bus.subscribe(() => { if (condition()) done.resolve(); });
    const timeout = setTimeout(() => done.reject(new Error(message)), 12_000);
    try { await done.promise; } finally { clearTimeout(timeout); unsubscribe(); }
  };
  const token = runtime.getOperatorToken();
  mkdirSync(join(runtime.configStore.attachmentsDir, "review"), { recursive: true });
  const icon = Bun.file(join(import.meta.dirname, "../web/public/icon-512.png"));
  await Bun.write(join(runtime.configStore.attachmentsDir, "review", "icon.png"), icon);
  const buffer = Buffer.from(await icon.bytes());
  const upload = await context.request.post(`${url}/api/attachments`, {
    headers: { Origin: url }, multipart: { file: { name: "icon.png", mimeType: "image/png", buffer } },
  });
  assert.equal(upload.status(), 201);
  const uploadId = (await upload.json()).id as string;
  for (const path of ["review/icon.png", uploadId]) {
    const endpoint = `${url}/api/attachments/${path}`;
    const headers = { Referer: `${url}/` };
    const head = await context.request.head(endpoint, { headers });
    assert.equal(head.status(), 200);
    assert.equal(head.headers()["content-type"], "image/png");
    assert.equal(head.headers()["content-length"], String(icon.size));
    assert.deepEqual(await (await context.request.get(endpoint, { headers })).body(), buffer);
  }
  const cardProgram = `root = Col([Title("Release preview", "lg"), Markdown("Review the deployment before approving the release."), Row([Image("/api/attachments/review/icon.png", "Fleet logo"), Markdown("Fleet logo details")]), Row([Image("/api/attachments/${uploadId}", "Uploaded logo"), Markdown("Uploaded logo details")]), Row([Image("${url}/api/attachments/review/icon.png", "Absolute logo"), Image("${url}/api/attachments/review/icon.png?probe", "Uncached absolute logo")]), Video("/api/attachments/review/sample.webm", "Deployment walkthrough"), Diff("@@ -1 +1 @@\\n-region: staging\\n+region: production", "deploy.yml"), Form([RadioGroup($region, ["staging", "production"], "Deployment region", "pills"), SecretLink("global", "DEMO_LINK", "Open review link"), Button("Confirm release", @ToAssistant("Confirm release", {source: "review"}))])])\n$region = "staging"`;
  const sourcePath = join(home, "release.oui");
  writeFileSync(sourcePath, cardProgram);
  runtime.secretStore.set("global", "DEMO_LINK", `${url}/?review=ready`);
  const emitted = await runtime.executeAxi(token, ["card", "create", "--title", "Release decision", "--ask", "--file", sourcePath]);
  assert.equal(emitted.exitCode, 0, emitted.stdout);
  const card = runtime.cards.listInbox("active").find((c) => c.title === "Release decision");
  assert(card, emitted.stdout); cardId = card.id;
  await Bun.write(join(runtime.configStore.attachmentsDir, "review", "sample.webm"), Bun.file(join(import.meta.dirname, "fixtures", "sample-clip.webm")));
  runtime.getChatHistory("firstmate").push({ id: "legacy-plain", mateId: "firstmate", role: "assistant", ts: Date.now() - 1000, text: "Historical **Markdown** message." });
  runtime.getChatHistory("firstmate").push({ id: "legacy-visual", mateId: "firstmate", role: "assistant", ts: Date.now() - 500, text: "", ui: { openui: 'root = Col([Title("Historical review")])' } });
  const quoted = String.raw`root = Col([Markdown("**Listen for the difference.**\n\n*"Hi, this is Sarah..."* live vs *\"Hi, you've reached Sarah...\"* voicemail.")])`;
  runtime.getChatHistory("firstmate").push({ id: "legacy-quotes", mateId: "firstmate", role: "assistant", ts: Date.now(), text: markdownOpenUi(quoted) });
  await page.goto(url);
  await page.locator("[data-ready]").waitFor();
  await page.locator(".fleet-prose strong").getByText("Markdown", { exact: true }).waitFor();
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 980 });
    const greeting = page.locator(".fleet-prose em").getByText('"Hi, this is Sarah..."', { exact: true });
    await greeting.scrollIntoViewIfNeeded();
    assert.equal(await greeting.locator("..").innerText(), '"Hi, this is Sarah..." live vs "Hi, you\'ve reached Sarah..." voicemail.');
    assert.equal(await page.getByText("root = Col", { exact: false }).count(), 0);
    if (shots) await page.screenshot({ path: join(shots, `quotes-${width}.png`), animations: "disabled" });
  }
  const reviewTools = page.getByRole("button", { name: "Expand", exact: true }).or(page.getByRole("switch", { name: "Annotate" }));
  await page.getByText("Historical review", { exact: true }).waitFor();
  assert.equal(await reviewTools.count(), 0, "Stored chat visuals have no Expand or Annotate controls");
  await send("Build a reviewer counter");
  const counter = page.locator("[data-fleet-openui]").filter({ hasText: "Interactive reply ready." });
  await counter.getByText("2 reviewers", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Stop", exact: true }).count(), 1, "OpenUI should paint while the mate is still streaming");
  assert.equal(await counter.getByRole("button", { name: "Copy count" }).count(), 0);
  assert.equal(await counter.evaluate((el) => (el as HTMLElement).inert), true, "A streaming reply is not interactive before it settles");
  assert.equal(await reviewTools.count(), 0, "A streaming reply offers no Expand or Annotate");
  gate.resolve();
  await counter.getByRole("button", { name: "Add reviewer" }).click();
  assert.equal(await reviewTools.count(), 0, "Settled interactive chat replies have no Expand or Annotate controls");
  const [notes] = await Promise.all([context.waitForEvent("page"), counter.getByRole("button", { name: "Open notes" }).click()]);
  await notes.getByText("Review notes", { exact: true }).waitFor();
  assert.equal(await notes.evaluate(() => window.opener), null);
  await notes.close();
  await counter.getByText("3 reviewers", { exact: true }).waitFor();
  await waitFor(() => runtime.getChatHistory("firstmate").some((message) => message.ui?.uiState && Object.values(message.ui.uiState).includes(3)), "The counter state is stored with its chat message");
  const counterMessage = runtime.getChatHistory("firstmate").find((message) => message.role === "assistant" && message.ui?.uiState && Object.values(message.ui.uiState).includes(3));
  assert(counterMessage && chatCopyText(counterMessage).includes("3 reviewers"), "Copy returns the state the captain sees, not the declared default");
  await counter.getByRole("button", { name: "Copy count" }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "3 reviewers");
  await counter.getByRole("button", { name: "Reset count" }).click();
  await counter.getByText("2 reviewers", { exact: true }).waitFor();
  await counter.getByRole("button", { name: "Use this count" }).click();
  await waitFor(() => seen.some((text) => text.includes('"$count":2') && text.includes('"view":"review"')), "Inline action delivered the form values and action context to the mate");
  await page.getByText("Received and recorded.", { exact: true }).waitFor();

  const replyCount = runtime.getChatHistory("firstmate").filter((message) => message.role === "assistant").length;
  runtime.cards.enqueueSystemWake("firstmate", "openui.e2e", "Routine housekeeping: nothing new to report", {}, { terminal: true });
  await waitFor(() => runtime.getChatHistory("firstmate").some((message) => message.fleetWake?.status === "quiet" && message.tools?.some((tool) => tool.name === "yield" && tool.input === "{}")), "A successful no-arg yield marks a wake quiet");
  assert.equal(runtime.getChatHistory("firstmate").filter((message) => message.role === "assistant").length, replyCount, "Yield does not create an assistant chat row");
  assert(!runtime.getRegisteredTools("worker").includes("yield"));
  const worker = runtime.mintAxiToken({ role: "worker", mateId: "firstmate", cardId, epoch: card.epoch, convId: "openui-e2e-worker" });
  for (const args of [["ui"], ["report", "--status", "note", "--summary", "No visual", "--openui", cardProgram], ["handoff", "--summary", "No visual", "--file", sourcePath]]) {
    assert.equal((await runtime.executeAxi(worker, args)).exitCode, 2, `Worker should reject ${args[0]} visual authoring`);
  }

  const imageRequest = (path: string) => page.waitForRequest((request) => request.resourceType() === "image" && request.url() === `${url}/api/attachments/${path}`);
  const requests = Promise.all([imageRequest("review/icon.png"), imageRequest(uploadId), imageRequest("review/icon.png?probe")]);
  await send("Show the release review");
  await page.getByText('Here is the "live" release review.', { exact: true }).waitFor();
  const releases = page.getByRole("article", { name: "Release decision" });
  await releases.nth(1).waitFor();
  const releaseCard = releases.last();
  const openReview = releaseCard.getByRole("button", { name: "Open", exact: true });
  await openReview.waitFor();
  assert.equal(await reviewTools.count(), 0, "Chat previews keep review tools inside the dialog");
  await openReview.click();
  const review = page.getByRole("dialog", { name: "Release decision" });
  await review.getByText("Release preview", { exact: true }).waitFor();
  const logo = review.getByRole("img", { name: "Fleet logo" });
  const uploaded = review.getByRole("img", { name: "Uploaded logo" });
  for (const image of [logo, uploaded]) {
    await image.waitFor();
    await image.scrollIntoViewIfNeeded();
    assert.equal(await image.evaluate(async (img: HTMLImageElement) => { await img.decode(); return img.naturalWidth; }), 512);
  }
  for (const image of [logo, uploaded]) {
    const photo = await image.evaluate((img) => { const root = img.parentElement!, box = root.getBoundingClientRect(); return { width: box.width, height: box.height, top: box.top, textTop: root.nextElementSibling!.getBoundingClientRect().top }; });
    assert(photo.width >= 120 && photo.width <= 200, "An attachment image in a media row keeps the library's 120-200px width");
    assert(Math.abs(photo.width / photo.height - 4 / 3) < 0.02, "An attachment image in a media row keeps the library's 4:3 ratio");
    assert(Math.abs(photo.textTop - photo.top) < 2, "Media row text starts at the image's top edge");
  }
  const absolute = review.getByRole("img", { name: "Absolute logo", exact: true });
  await absolute.scrollIntoViewIfNeeded();
  assert.equal(await absolute.evaluate((img: HTMLImageElement) => img.referrerPolicy), "no-referrer");
  const referers = await Promise.all((await requests).map((request) => request.headerValue("referer")));
  assert.deepEqual(referers, [`${url}/`, `${url}/`, null], "Only relative attachments send the Fleet referrer");
  await review.getByRole("switch", { name: "Annotate" }).waitFor();
  assert.equal(await reviewTools.count(), 1, "The open decision offers Annotate without Expand");
  const video = review.locator("video");
  assert.notEqual(await video.evaluate((el) => getComputedStyle(el).maxHeight), "none", "Video element must have a bounded max-height from Tailwind");
  await video.evaluate(async (el: HTMLVideoElement) => { el.muted = true; await el.play(); });
  await page.waitForFunction(() => ((document.querySelector('[role="dialog"] video') as HTMLVideoElement | null)?.currentTime ?? 0) > 0);
  await video.evaluate((el: HTMLVideoElement) => el.pause());
  await review.getByText("+region: production").waitFor();
  if (shots) {
    mkdirSync(shots, { recursive: true });
    for (const width of [1440, 390]) for (const theme of ["dark", "light"]) {
      await page.setViewportSize({ width, height: 980 });
      await page.evaluate((theme) => localStorage.setItem("fleet-theme", theme), theme);
      await page.reload();
      await openReview.click();
      await review.getByText("Release preview", { exact: true }).waitFor();
      for (const image of [logo, uploaded]) await image.evaluate((img: HTMLImageElement) => img.decode());
      await page.waitForFunction(() => (document.querySelector('[role="dialog"] video') as HTMLVideoElement | null)?.readyState === 4);
      await page.mouse.move(width / 2, 500);
      await page.mouse.wheel(0, -500);
      await logo.hover();
      await logo.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
      await page.screenshot({ path: join(shots, `openui-${theme}-${width}.png`), animations: "disabled" });
      assert(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth));
      if (width === 390) {
        await review.getByRole("button", { name: "Confirm release" }).evaluate((el) => el.scrollIntoView({ block: "center" }));
        await page.screenshot({ path: join(shots, `openui-${theme}-${width}-form.png`), animations: "disabled" });
      }
    }
    await page.setViewportSize({ width: 1440, height: 980 });
  }
  await review.getByText("Release preview", { exact: true }).click();
  assert.equal(await page.getByRole("textbox", { name: "Annotation comment" }).count(), 0);
  const [popup] = await Promise.all([context.waitForEvent("page"), review.getByRole("button", { name: "Open review link" }).click()]);
  await popup.waitForURL(`${url}/?review=ready`, { timeout: 7000 });
  await popup.close();
  assert.deepEqual(runtime.cards.get(cardId)?.cardUi?.uiState, {}, "Declaring a variable does not write card state");
  await review.getByText("production", { exact: true }).click();
  await waitFor(() => runtime.cards.get(cardId)?.cardUi?.uiState["$region"] === "production", "Radio edit persisted without saving declared defaults first");
  await review.getByRole("button", { name: "Close", exact: true }).click();
  await nav.getByRole("button", { name: /^Inbox\b/u }).click();
  await page.getByRole("heading", { name: "Inbox", level: 1 }).waitFor();
  await page.locator(`[data-inbox-row="${cardId}"]`).getByText("Release preview", { exact: true }).waitFor();
  await openReview.click();
  await review.getByText("Release preview", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Inspect", exact: true }).last().click();
  await page.getByRole("heading", { level: 1, name: "Release decision" }).waitFor();
  await openReview.waitFor();
  assert.equal(await page.locator("main [data-fleet-openui]").count(), 0, "The full decision is not in the card transcript");
  await releaseCard.getByRole("heading").click();
  assert.equal(await review.getByRole("button", { name: "Inspect" }).count(), 0);
  await review.getByRole("switch", { name: "Annotate" }).click();
  await review.getByText("Release preview", { exact: true }).click();
  await page.getByRole("textbox", { name: "Annotation comment" }).fill("Match the release title to the deployment.");
  await page.getByRole("button", { name: "Add pin" }).click();
  await review.getByRole("button", { name: "Confirm release" }).click();
  await review.waitFor({ state: "hidden" });
  await waitFor(() => seen.some((text) => text.startsWith(`Captain message from card ${expectedCardLabel(cardId)} `) && text.includes('"$region":"production"') && text.includes('"source":"review"') && text.includes("Match the release title to the deployment.")), "First Mate received the answer, pin, action context and persisted selection");
  assert.equal(runtime.cards.get(cardId)?.holder, "firstmate");
  const dispatch = await runtime.executeAxi(token, ["card", "dispatch", cardId, "--body", "Use the approved release region."]);
  assert.equal(dispatch.exitCode, 0, dispatch.stdout);
  assert.equal(runtime.cards.get(cardId)?.plan?.openui, cardProgram);
  assert.equal(runtime.cards.get(cardId)?.plan?.uiState["$region"], "production");
  const openPlan = page.getByRole("article", { name: "Approved Plan" }).getByRole("button", { name: "Open" });
  const plan = page.getByRole("dialog", { name: "Approved Plan" });
  await openPlan.waitFor();
  assert.equal(await page.locator("main [data-fleet-openui]").count(), 0, "Approved plans and answered cards stay compact");
  await openPlan.click();
  await plan.getByText("Approved selections").waitFor();
  await plan.getByText("Already answered").waitFor();
  assert(await plan.locator('input[type="radio"]').nth(1).isChecked());
  assert(await plan.getByText("Confirm release").isDisabled());
  await plan.locator("video").evaluate(async (el: HTMLVideoElement) => { el.muted = true; await el.play(); el.pause(); });
  await page.keyboard.press("Escape");
  await plan.waitFor({ state: "hidden" });
  await openPlan.waitFor();
  const secretProgram = 'root = Col([Markdown("Paste the deployment token."), SecretInput("global", "DEMO_INPUT", "Deployment token")])';
  const secretEmitted = await runtime.executeAxi(token, ["card", "create", "--title", "Deployment token", "--ask", "--openui", secretProgram]);
  assert.equal(secretEmitted.exitCode, 0, secretEmitted.stdout);
  const secretCard = runtime.cards.listInbox("active").find((c) => c.title === "Deployment token");
  assert(secretCard, secretEmitted.stdout);
  const doubled = await runtime.executeAxi(token, ["card", "create", "--title", "Two secrets", "--ask", "--openui", 'root = Col([SecretInput("global", "A_KEY", "A"), SecretInput("global", "B_KEY", "B")])']);
  assert.notEqual(doubled.exitCode, 0, "A card requests at most one secret");
  const edited = await runtime.executeAxi(token, ["card", "update", secretCard.id, "--summary", "Paste the deployment token again."]);
  assert.equal(edited.exitCode, 0, edited.stdout);
  assert.equal(runtime.cards.get(secretCard.id)?.cardUi?.openui, secretProgram, "A metadata edit keeps the authored program");
  assert.equal(runtime.cards.get(secretCard.id)?.cardUi?.summary, "Paste the deployment token again.");
  const secretPrompt = runtime.cards.get(secretCard.id)?.cardUi?.promptId;
  assert.equal(secretPrompt, secretCard.cardUi?.promptId, "A summary edit on an authored card keeps the prompt and the captain's draft");
  const runtimeChoice = await runtime.executeAxi(token, ["card", "create", "--title", "Runtime choice", "--ask", "--openui", '$show = true\nroot = $show ? Title("Ready") : Title("Waiting")']);
  assert.equal(runtimeChoice.exitCode, 0, "A runtime root choice is a valid program");
  for (const [label, program] of [
    ["a conditional secret input", '$s = true\nroot = $s ? SecretInput("global", "A_KEY", "A") : Title("Waiting")'],
    ["a conditional secret link", 'root = Col([$s ? SecretLink("global", "A_LINK", "A") : Title("Waiting")])\n$s = true'],
    ["an empty scope", 'root = Col([SecretInput("", "A_KEY", "A")])'],
    ["a dot-segment scope", 'root = Col([SecretInput("..", "A_KEY", "A")])'],
    ["a scope with a path separator", 'root = Col([SecretLink("a/b", "A_LINK", "A")])'],
    ["an invalid name", 'root = Col([SecretLink("global", "bad name", "A")])'],
    ["an unfinished program", 'root = Col([Title("Ready")'],
    ["an undefined name", 'root = Col([Title("Ready"), missing])'],
    ["a root that renders nothing at first", '$show = false\nroot = $show ? Title("Ready") : null'],
  ] as const) {
    const rejected = await runtime.executeAxi(token, ["card", "create", "--title", "Rejected program", "--ask", "--openui", program]);
    assert.notEqual(rejected.exitCode, 0, `A card cannot contain ${label}`);
  }
  assert(!runtime.cards.list().some((c) => c.title === "Rejected program"));
  const sameOrigin = { "Content-Type": "application/json", Origin: url };
  const postSecret = (id: string, promptId: string | undefined, scope: string, name: string, value: string) => fetch(`${url}/api/cards/${id}/secrets/${scope}/${name}`, { method: "POST", headers: sameOrigin, body: JSON.stringify({ promptId, value }) });
  assert.equal((await postSecret(secretCard.id, "stale-prompt", "global", "DEMO_INPUT", "x")).status, 400, "A stale prompt cannot write the vault");
  assert.equal((await postSecret(secretCard.id, secretPrompt, "global", "OTHER_NAME", "x")).status, 400, "A card can write only the secret it declares");
  assert.equal((await postSecret(cardId, runtime.cards.get(cardId)?.cardUi?.promptId, "global", "DEMO_INPUT", "x")).status, 400, "A card that declares no SecretInput cannot write the vault");
  assert.equal(runtime.secretStore.get("global", "DEMO_INPUT"), undefined);
  assert.equal((await fetch(`${url}/api/cards/${secretCard.id}/secrets/global/DEMO_INPUT`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ promptId: secretPrompt, value: "x" }) })).status, 403, "A caller outside the Fleet page cannot write the vault");
  assert.equal(runtime.secretStore.get("global", "DEMO_INPUT"), undefined);
  assert.equal((await fetch(`${url}/api/cards/${secretCard.id}/secrets/global/DEMO_LINK/open-link?prompt=${secretPrompt}`, { method: "POST", headers: { Origin: url } })).status, 404, "A card cannot open a link secret it does not declare");
  const clientId = "0123456789abcdef0123456789abcdef";
  for (let attempt = 0; attempt < 2; attempt++) {
    const help: Response = await fetch(`${url}/api/cards/${secretCard.id}/resolve`, { method: "POST", headers: sameOrigin, body: JSON.stringify({ promptId: secretPrompt, clientId, reply: "The link expired, can you resend?" }) });
    assert.equal(help.status, 200);
  }
  assert.equal(runtime.cards.listEntries(secretCard.id).filter((entry) => entry.meta?.chatClientId === clientId).length, 1, "A resent help reply is recorded once");
  const helpReceipt = await fetch(`${url}/api/cards/${secretCard.id}/messages/receipt/${clientId}`);
  assert.deepEqual(await helpReceipt.json(), { stored: true, outcome: "reply" }, "A help reply has a receipt that identifies it as feedback");
  assert.equal(runtime.cards.get(secretCard.id)?.holder, "captain", "A reply without a saved secret leaves the request open");
  await nav.getByRole("button", { name: /^Inbox\b/u }).click();
  await page.getByRole("article", { name: "Deployment token" }).getByRole("button", { name: "Open", exact: true }).click();
  const request = page.getByRole("dialog", { name: "Deployment token" });
  await request.getByRole("textbox", { name: "Deployment token" }).fill("fixture-value-never-in-chat");
  await request.getByRole("button", { name: "Save secret" }).click();
  await waitFor(() => runtime.cards.get(secretCard.id)?.holder === "firstmate", "Saving the secret completes the request");
  assert.equal(runtime.secretStore.get("global", "DEMO_INPUT"), "fixture-value-never-in-chat");
  assert.deepEqual(runtime.cards.listPriorCaptainDecisions({ cardId: secretCard.id, prUrl: null, branch: null }), [], "Saving a secret never becomes a repeatable decision");
  assert.equal(runtime.cards.get(secretCard.id)?.cardUi?.openui, secretProgram, "Saving a secret keeps the authored program");
  assert.equal(runtime.cards.get(secretCard.id)?.cardUi?.secretSaved, true);
  const reasked = await runtime.executeAxi(token, ["card", "ask", secretCard.id, "--summary", "Anything else before the deploy?", "--force-ask"]);
  assert.equal(reasked.exitCode, 0, reasked.stdout);
  assert.equal(runtime.cards.get(secretCard.id)?.cardUi?.openui, secretProgram, "Asking again keeps the authored program");
  assert.equal(runtime.cards.get(secretCard.id)?.holder, "captain");
  assert.equal((await postSecret(secretCard.id, runtime.cards.get(secretCard.id)?.cardUi?.promptId, "global", "DEMO_INPUT", "overwritten")).status, 400, "Asking again does not revive a consumed secret request");
  assert.equal(runtime.secretStore.get("global", "DEMO_INPUT"), "fixture-value-never-in-chat");

  assert.equal((await runtime.executeAxi(token, ["card", "update", secretCard.id, "--openui", secretProgram])).exitCode, 0);
  assert.equal(runtime.cards.get(secretCard.id)?.cardUi?.secretSaved, true, "Reapplying the same program keeps the secret request consumed");
  assert.equal((await runtime.executeAxi(token, ["card", "ask", secretCard.id, "--openui", secretProgram, "--force-ask"])).exitCode, 0);
  assert.equal((await postSecret(secretCard.id, runtime.cards.get(secretCard.id)?.cardUi?.promptId, "global", "DEMO_INPUT", "overwritten")).status, 400, "Re-asking with the same program does not revive the request");

  const reworded = 'root = Col([Markdown("The link expired. Paste a fresh deployment token only if the old one fails."), SecretLink("global", "DEMO_LINK", "Open the new link"), SecretInput("global", "DEMO_INPUT", "Deployment token (renamed label)")])';
  assert.equal((await runtime.executeAxi(token, ["card", "update", secretCard.id, "--openui", reworded])).exitCode, 0);
  assert.equal(runtime.cards.get(secretCard.id)?.cardUi?.secretSaved, true, "Editing the instructions, link or label keeps a saved secret request consumed");
  assert.equal((await postSecret(secretCard.id, runtime.cards.get(secretCard.id)?.cardUi?.promptId, "global", "DEMO_INPUT", "overwritten")).status, 400);
  assert.equal((await runtime.executeAxi(token, ["card", "update", secretCard.id, "--openui", 'root = Col([SecretInput("global", "SECOND_KEY", "Second token")])'])).exitCode, 0);
  assert.equal(runtime.cards.get(secretCard.id)?.cardUi?.secretSaved, undefined, "A different secret target is a new request");
  assert.equal((await postSecret(secretCard.id, runtime.cards.get(secretCard.id)?.cardUi?.promptId, "global", "SECOND_KEY", "second-value")).status, 201);
  assert.equal(runtime.secretStore.get("global", "DEMO_INPUT"), "fixture-value-never-in-chat");

  const pairProgram = 'root = Col([Markdown("Paste the token, then use the link."), SecretInput("global", "PAIR_KEY", "Pair token"), SecretLink("global", "DEMO_LINK", "Open the portal")])';
  const pairEmitted = await runtime.executeAxi(token, ["card", "create", "--title", "Token and portal", "--ask", "--openui", pairProgram]);
  assert.equal(pairEmitted.exitCode, 0, pairEmitted.stdout);
  const pair = runtime.cards.listInbox("active").find((c) => c.title === "Token and portal");
  assert(pair, pairEmitted.stdout);
  assert.equal((await postSecret(pair.id, pair.cardUi?.promptId, "global", "PAIR_KEY", "pair-value")).status, 201);
  assert.equal(runtime.cards.get(pair.id)?.cardUi?.openui, pairProgram, "Consuming the secret request keeps the rest of the card");
  assert.equal((await runtime.executeAxi(token, ["card", "ask", pair.id, "--summary", "Use the portal again.", "--force-ask"])).exitCode, 0);
  const reheld = runtime.cards.get(pair.id);
  assert.equal(reheld?.holder, "captain");
  assert.equal((await fetch(`${url}/api/cards/${pair.id}/secrets/global/DEMO_LINK/open-link?prompt=${reheld?.cardUi?.promptId}`, { method: "POST", headers: { Origin: url }, redirect: "manual" })).status, 303, "The portal link on the same card keeps working");
  assert.equal((await postSecret(pair.id, reheld?.cardUi?.promptId, "global", "PAIR_KEY", "again")).status, 400);

  const linkEmitted = await runtime.executeAxi(token, ["card", "create", "--title", "Open the portal", "--ask", "--openui", 'root = Col([Markdown("Open the portal and confirm."), SecretLink("global", "DEMO_LINK", "Open")])']);
  assert.equal(linkEmitted.exitCode, 0, linkEmitted.stdout);
  const linkCard = runtime.cards.listInbox("active").find((c) => c.title === "Open the portal");
  assert(linkCard, linkEmitted.stdout);
  const confirmed = await fetch(`${url}/api/cards/${linkCard.id}/resolve`, { method: "POST", headers: sameOrigin, body: JSON.stringify({ promptId: linkCard.cardUi?.promptId, reply: "Opened and confirmed" }) });
  assert.equal(confirmed.status, 200);
  assert.deepEqual(runtime.cards.listPriorCaptainDecisions({ cardId: linkCard.id, prUrl: null, branch: null }), [], "A manual link task never becomes a repeatable decision");
  assert(!JSON.stringify(runtime.getChatHistory("firstmate")).includes("fixture-value-never-in-chat"));
  await page.goto(url);
  await send("Show the conditional");
  await page.getByText("Conditional ready", { exact: true }).waitFor();
  const conditional = runtime.getChatHistory("firstmate").findLast((message) => message.role === "assistant" && message.text.includes("Conditional ready"));
  assert(conditional, "The conditional reply is stored");
  assert.equal(chatCopyText(conditional), "Conditional ready", "Copy returns the evaluated visible text, not the source program");
  await send("Report with a status check");
  await page.getByText("Round one card", { exact: true }).waitFor();
  await page.getByText("Status follow-up", { exact: true }).waitFor();
  const statusReply = runtime.getChatHistory("firstmate").findLast((message) => message.role === "assistant" && message.text.includes("Status follow-up"));
  assert(statusReply, "The status reply is stored");
  assert(chatCopyText(statusReply).includes("Round one card") && chatCopyText(statusReply).includes("Status follow-up"), "An OpenUI block that precedes a plain tool call stays in the reply");
  runtime.cards.enqueueSystemWake("firstmate", "openui.e2e.visual", "Wake with a visual: summarize the overnight run", {}, { terminal: true });
  await waitFor(() => runtime.getChatHistory("firstmate").some((message) => message.role === "assistant" && chatCopyText(message).includes("Wake visual card")), "A wake that yields after showing a visual keeps the visual");
  assert(runtime.getChatHistory("firstmate").some((message) => message.fleetWake?.status === "delivered"), "That wake is delivered, not quiet");
  await send("Report then fail");
  await page.getByText("Round two card", { exact: true }).waitFor();
  await page.getByText(/Mate reply not delivered/u).first().waitFor();
  const failedReply = runtime.getChatHistory("firstmate").findLast((message) => message.text.includes("Mate reply not delivered") && message.turnContent?.length);
  assert(failedReply, "The failed turn keeps its earlier OpenUI block in the stored row");
  assert(chatCopyText(failedReply).includes("Round two card") && chatCopyText(failedReply).includes("Mate reply not delivered"), "Copy returns the retained block with the failure notice");
  runtime.secretStore.set("global", "NOT_A_URL", "just text");
  for (const [label, program] of [
    ["a missing secret", 'root = Col([SecretLink("global", "MISSING_PORTAL", "Open")])'],
    ["a secret that is not an http(s) URL", 'root = Col([SecretLink("global", "NOT_A_URL", "Open")])'],
  ] as const) {
    const refused = await runtime.executeAxi(token, ["card", "create", "--title", "Dead link", "--ask", "--openui", program]);
    assert(refused.exitCode !== 0 || /status: ?failed/u.test(refused.stdout), `A card cannot link to ${label}: ${refused.stdout}`);
    assert(!runtime.cards.list().some((c) => c.title === "Dead link"), `No card is surfaced for ${label}`);
    assert(!refused.stdout.includes("just text"), "The refusal never echoes the secret value");
  }
  assert.equal((await runtime.executeAxi(token, ["card", "create", "--title", "Title only", "--ask"])).exitCode, 2, "An ask needs a program, summary, or body");
  const recommendation = await runtime.executeAxi(runtime.mintAxiToken({ role: "worker", mateId: "firstmate", cardId, epoch: runtime.cards.get(cardId)!.epoch, convId: "openui-e2e-worker-2" }), ["handoff", "--summary", "Needs a call", "--recommendation", "Pick staging"]);
  assert.notEqual(recommendation.exitCode, 2, "A plain-text --recommendation is still accepted by worker handoff");
  const bare = join(home, "extensionless-program");
  writeFileSync(bare, 'root = Col([Markdown("An extensionless program file.")])');
  const fromBare = await runtime.executeAxi(token, ["card", "create", "--title", "Extensionless program", "--ask", "--file", bare]);
  assert.equal(fromBare.exitCode, 0, "A readable program file is validated by content, not by its suffix");
  const zone = runtime.cards.create({ mate: "firstmate", state: "held", holder: "firstmate", title: "Deployment zone", body: "Select a zone." });
  runtime.cards.hold(zone.id, "captain", { by: "firstmate", cardUi: {
    uiState: {}, openui: '$zone = ""\n$left = 30\nroot = Col([Title("Choose a zone"), RadioGroup($zone, ["East", "West"], "Zone", "pills"), Timer($left, "Review timer"), Button("Confirm zone"), Pressable([Text("Zone shortcut"), Button("Zone details", @OpenUrl("https://example.invalid/notes"))], @Set($zone, "East"))])',
  } });
  const checkpoints = Array.from({ length: 36 }, (_, i) => [`Check ${i}`, "Ready"]);
  runtime.getChatHistory("firstmate").push({ id: "zone-review", mateId: "firstmate", role: "assistant", ts: Date.now(), text: `root = Col([CardEmbed("${zone.id}"), Table(["Check", "Status"], ${JSON.stringify(checkpoints)})])` });
  await page.goto(url);
  const openZone = page.getByRole("article", { name: zone.title }).last().getByRole("button", { name: "Open" });
  const modal = page.getByRole("dialog", { name: zone.title });
  const transcript = page.locator(".fleet-chat .overflow-y-auto.overscroll-y-none");
  const jumpToLatest = page.getByRole("button", { name: "Jump to latest" });
  await page.getByText("Check 35", { exact: true }).waitFor({ state: "attached" });
  for (const annotate of [true, false]) {
    await page.waitForFunction(() => {
      const el = document.querySelector(".fleet-chat .overflow-y-auto.overscroll-y-none")!;
      return el.scrollHeight - el.scrollTop - el.clientHeight < 3;
    });
    await transcript.hover();
    await page.mouse.wheel(0, -10_000);
    await jumpToLatest.waitFor();
    await openZone.click();
    await modal.getByText("Choose a zone", { exact: true }).waitFor();
    assert(await transcript.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight > 47), "The open card must leave the chat detached before submission");
    if (annotate) {
      await modal.getByRole("switch", { name: "Annotate" }).click();
      await modal.getByText("Choose a zone", { exact: true }).click();
      await page.getByRole("textbox", { name: "Annotation comment" }).fill("Explain this zone");
      await page.getByRole("button", { name: "Add pin" }).click();
      await modal.getByRole("button", { name: "Send", exact: true }).click();
    } else {
      await modal.getByText("West").click();
      await modal.getByText("Confirm zone").click();
    }
    await modal.waitFor({ state: "hidden" });
    await page.getByText(annotate ? "Zone feedback noted." : "Zone confirmed.").waitFor();
    await page.waitForFunction(() => {
      const el = document.querySelector(".fleet-chat .overflow-y-auto.overscroll-y-none")!;
      return !document.getElementById("root")!.inert && el.scrollHeight - el.scrollTop - el.clientHeight < 3;
    });
  }
  await openZone.click();
  await modal.getByText("Already answered").waitFor();
  const assertWestReview = async (surface: typeof modal) => {
    await surface.getByText("Zone shortcut", { exact: true }).click();
    const [details] = await Promise.all([context.waitForEvent("page"), surface.getByText("Zone details", { exact: true }).click()]);
    await details.waitForURL("https://example.invalid/notes");
    await details.close();
    assert(await surface.getByRole("radio", { name: "West", checked: true }).isDisabled());
    assert(await surface.getByRole("radio", { name: "East", checked: false }).isDisabled());
    const timer = surface.getByRole("timer", { name: "Review timer" });
    assert(await timer.getByRole("button", { name: "Start" }).isDisabled());
    assert.equal(await timer.getByText("0:30", { exact: true }).textContent(), "0:30");
    assert(await surface.getByRole("button", { name: "Confirm zone" }).isDisabled());
  };
  await assertWestReview(modal);
  await modal.getByRole("button", { name: "Inspect" }).click();
  await openZone.click();
  await modal.getByText("Already answered").waitFor();
  await assertWestReview(modal);
  await modal.getByRole("button", { name: "Close" }).click();

  const cardUrl = `${url}/api/cards/${zone.id}`;
  const reviewUrl = `${cardUrl}/summary?review=1`, fleetPage = { Referer: `${url}/` };
  const reviewResponse = await context.request.get(reviewUrl, { headers: fleetPage });
  assert.equal(reviewResponse.status(), 200);
  assert.equal(reviewResponse.headers()["access-control-allow-origin"], undefined);
  assert.deepEqual((await reviewResponse.json()).submittedState, { $zone: "West", $left: 30 });
  for (const headers of [undefined, { Origin: "http://elsewhere.invalid", ...fleetPage }]) {
    const denied = await context.request.get(reviewUrl, { headers });
    assert.equal(denied.status(), 403);
    assert.equal(denied.headers()["access-control-allow-origin"], undefined);
  }
  for (const path of ["", "?review=1", "/summary", "/diff", "/worker-logs"]) {
    const response = await context.request.get(`${cardUrl}${path}`);
    assert.equal(response.status(), 200);
    assert.equal((await response.json()).submittedState, undefined);
  }

  for (const query of ["review", "review=", "review=0", "review=other"]) {
    const response = await context.request.get(`${cardUrl}/summary?${query}`);
    assert.equal(response.status(), 200);
    const summary = await response.json();
    assert.equal(summary.card.title, "Deployment zone");
    assert.equal(summary.submittedState, undefined);
  }

  runtime.cards.addEntry(zone.id, { by: "firstmate", kind: "reply", text: "Zone review transcript retained." });
  const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: (request) => {
    const { pathname, search } = new URL(request.url);
    return fetch(`${url}${pathname}${search}`, { headers: request.headers, signal: request.signal });
  } });
  const proxiedPage = await context.newPage();
  try {
    await proxiedPage.goto(proxy.url.href);
    await proxiedPage.getByRole("article", { name: zone.title }).getByRole("button", { name: "Open" }).click();
    const proxiedModal = proxiedPage.getByRole("dialog", { name: zone.title });
    await proxiedModal.getByText("Saved answer unavailable", { exact: true }).waitFor();
    await proxiedModal.getByRole("button", { name: "Inspect" }).click();
    await proxiedPage.getByText("Zone review transcript retained.", { exact: true }).waitFor();
    await proxiedPage.getByRole("article", { name: zone.title }).getByRole("button", { name: "Open" }).click();
    await proxiedModal.getByText("Saved answer unavailable", { exact: true }).waitFor();
  } finally {
    await proxiedPage.close();
    proxy.stop(true);
  }

  const planned = await runtime.executeAxi(token, ["card", "dispatch", zone.id]);
  assert.equal(planned.exitCode, 0, planned.stdout);
  const reaskZone = async () => {
    const result = await runtime.executeAxi(token, ["card", "ask", zone.id, "--force-ask"]);
    assert.equal(result.exitCode, 0, result.stdout);
  };
  await reaskZone();
  await page.goto(url);
  await openZone.click();
  await modal.getByText("East", { exact: true }).click();
  await modal.getByText("Confirm zone", { exact: true }).click();
  await modal.waitFor({ state: "hidden" });
  await openZone.click();
  await modal.getByText("Already answered").waitFor();
  assert(await modal.locator('input[type="radio"]').first().isChecked());
  await modal.getByRole("button", { name: "Inspect" }).click();
  await openZone.click();
  await modal.getByText("Already answered").waitFor();
  assert(await modal.locator('input[type="radio"]').first().isChecked());
  await modal.getByRole("button", { name: "Close" }).click();
  await openPlan.click();
  await plan.getByText("Already answered").waitFor();
  await assertWestReview(plan);
  await plan.getByRole("button", { name: "Close" }).click();

  await reaskZone();
  const canceled = await context.request.post(`${cardUrl}/cancel`, { data: { reason: "No new zone needed" } });
  assert.equal(canceled.status(), 200);
  const canceledReview = await context.request.get(reviewUrl, { headers: fleetPage });
  assert.equal(canceledReview.status(), 200);
  assert.equal((await canceledReview.json()).submittedState, undefined);
  await page.goto(url);
  await openZone.click();
  await modal.getByText("Read only", { exact: true }).waitFor();
  assert.equal(await modal.locator('input[type="radio"]:checked').count(), 0);
  await modal.getByRole("button", { name: "Inspect" }).click();
  await openZone.click();
  await modal.getByText("Read only", { exact: true }).waitFor();
  assert.equal(await modal.locator('input[type="radio"]:checked').count(), 0);
  const layoutCard = runtime.cards.create({
    mate: "firstmate",
    title: "Layout audit card",
    body: "## Raw worker brief\n\n**Should not leak** into Inbox preview.",
    state: "held",
    holder: "captain",
    cardUi: {
      promptId: "layout-audit-1",
      uiState: {},
      openui: '$pick = "a"\n$tab = "email"\nroot = Col([Title("Clean preview heading", "lg"), Card([Markdown("First card paragraph.\\n\\nSecond card paragraph."), Row([Caption("Planned files"), Spacer(), Text("New src/discord/{types,gateway,store,openui,triage,bridge}.ts and hooks across runtime.ts, voice.ts, and SettingsView.tsx.")]), Table(["Surface", "Notes"], [["Fleet Workers", "Long multi-line technical description that wraps across several lines on a narrow mobile viewport to verify top alignment."]])]), Card([Form([RadioGroup($pick, [{value: "a", label: "Option A", description: "First option description."}, {value: "b", label: "Option B", description: "Second option description."}], "Pick one", "cards")])]), SegmentedControl($tab, [{value: "email", label: "Email to Cox"}, {value: "json", label: "Request log JSON"}, {value: "next", label: "PR #3228 & next steps"}], true)])',
    },
  });
  runtime.getChatHistory("firstmate").push({
    id: "chat-lists-check",
    mateId: "firstmate",
    role: "assistant",
    ts: Date.now() + 1000,
    text: 'root = Col([Markdown("Steps:\\n\\n1. Open Safari.\\n2. Toggle Web App:\\n   - **ON** = standalone.\\n   - **OFF** = browser tab.\\n\\nExtras:\\n\\n- Bullet item one.\\n- Bullet item two.")])',
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url);
  await page.locator("[data-ready]").waitFor();
  const listSurface = page.locator("[data-fleet-openui]").filter({ hasText: "Open Safari." });
  await listSurface.waitFor();
  const listCheck = await listSurface.evaluate((el) => {
    const ol = el.querySelector("ol");
    const nested = el.querySelector("ol ul");
    const topUl = Array.from(el.querySelectorAll("ul")).find((u) => !u.closest("ol"));
    return {
      ol: ol ? getComputedStyle(ol).listStyleType : null,
      nested: nested ? getComputedStyle(nested).listStyleType : null,
      ul: topUl ? getComputedStyle(topUl).listStyleType : null,
    };
  });
  assert.equal(listCheck.ol, "decimal", "OpenUI Markdown ordered lists keep numeric markers");
  assert.equal(listCheck.ul, "disc", "OpenUI Markdown unordered lists keep bullet markers");
  assert(listCheck.nested && listCheck.nested !== "none", "Nested sub-lists render as real lists with markers");
  await nav.getByRole("button", { name: /^Inbox\b/u }).click();
  const layoutRow = page.locator(`[data-inbox-row="${layoutCard.id}"]`);
  await layoutRow.getByText("Clean preview heading", { exact: true }).waitFor();
  assert.equal(await layoutRow.getByText("Raw worker brief").count(), 0, "Inbox row uses cardPreview instead of raw worker brief body");
  await layoutRow.getByRole("button", { name: "Open", exact: true }).click();
  const layoutDialog = page.getByRole("dialog", { name: "Layout audit card" });
  await layoutDialog.waitFor();
  const desktopMetrics = await layoutDialog.evaluate((dlg) => {
    const cards = Array.from(dlg.querySelectorAll<HTMLElement>(".openui-option-cards-card")).map((c) => Math.round(c.getBoundingClientRect().width));
    const cap = dlg.querySelector<HTMLElement>(".openui-intelligent-caption")!;
    const cardParagraphs = Array.from(dlg.querySelectorAll<HTMLElement>(".openui-intelligent-card .fleet-prose p"));
    const firstStyle = cardParagraphs[0] ? getComputedStyle(cardParagraphs[0]) : null;
    const lastStyle = cardParagraphs.at(-1) ? getComputedStyle(cardParagraphs.at(-1)!) : null;
    return {
      cards,
      capW: Math.round(cap.getBoundingClientRect().width),
      pCount: cardParagraphs.length,
      firstTop: firstStyle?.marginTop ?? null,
      firstBottom: firstStyle ? parseFloat(firstStyle.marginBottom) : null,
      lastBottom: lastStyle?.marginBottom ?? null,
    };
  });
  assert(desktopMetrics.cards.length === 2 && desktopMetrics.cards.every((w) => w > 350), `2-option RadioGroup cards must fill desktop width via auto-fit, got ${desktopMetrics.cards}`);
  assert(desktopMetrics.capW >= 60, `Caption in Row must not crush on desktop, got ${desktopMetrics.capW}px`);
  assert.equal(desktopMetrics.pCount, 2, "Card Markdown renders two paragraphs");
  assert.equal(desktopMetrics.firstTop, "0px", "First paragraph inside card Markdown keeps zero top margin");
  assert.equal(desktopMetrics.lastBottom, "0px", "Last paragraph inside card Markdown keeps zero bottom margin");
  assert(desktopMetrics.firstBottom !== null && Math.abs(desktopMetrics.firstBottom - 9.1) < 0.5, `Card Markdown keeps 0.65em paragraph spacing, got ${desktopMetrics.firstBottom}px`);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  const mobileMetrics = await layoutDialog.evaluate((dlg) => {
    const cap = dlg.querySelector<HTMLElement>(".openui-intelligent-caption")!;
    const td = dlg.querySelector<HTMLElement>(".openui-table-cell")!;
    const seg = dlg.querySelector<HTMLElement>(".openui-intelligent-segmented-control")!;
    return {
      capW: Math.round(cap.getBoundingClientRect().width),
      tdValign: getComputedStyle(td).verticalAlign,
      segScrollW: seg.scrollWidth,
      segClientW: seg.clientWidth,
    };
  });
  assert(mobileMetrics.capW >= 60, `Caption in Row must not crush on 390px mobile, got ${mobileMetrics.capW}px`);
  assert.equal(mobileMetrics.tdValign, "top", "OpenUI Table cells must top-align");
  assert(mobileMetrics.segScrollW <= mobileMetrics.segClientW + 1, `SegmentedControl must not clip horizontally on mobile: ${mobileMetrics.segScrollW} > ${mobileMetrics.segClientW}`);
  await page.setViewportSize({ width: 1440, height: 900 });
  await layoutDialog.getByRole("button", { name: "Close", exact: true }).click();

  assert.deepEqual(errors, []);
  console.log("PASS: live OpenUI, clipboard, actions, state, quiet yield, write-only secrets, attachment images, video, diff, annotations and the same card across all three surfaces.");
} catch (error) {
  console.error(error);
  throw error;
} finally {
  gate.resolve();
  await browser.close();
  server.stop(true);
  await runtime.stop();
  runtime.cards.close();
  rmSync(home, { recursive: true, force: true });
}
