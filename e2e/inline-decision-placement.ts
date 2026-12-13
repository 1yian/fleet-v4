import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { chromium, type Page } from "playwright";
import { findChromeBinary } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

if (process.argv[2] !== "--fixture") {
  const home = mkdtempSync(join(tmpdir(), "fleet-inline-placement-"));
  try {
    const child = Bun.spawn([process.execPath, import.meta.filename, "--fixture", ...process.argv.slice(2)], {
      env: {
        ...process.env,
        HOME: home,
        FLEET_HOME: home,
        CHROME_PATH: findChromeBinary(),
      },
      stdout: "inherit",
      stderr: "inherit",
    });
    process.exitCode = await child.exited;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  process.exit(process.exitCode ?? 0);
}

const home = process.env.FLEET_HOME!;
assert(home === process.env.HOME && home.startsWith(join(tmpdir(), "fleet-inline-placement-")));

const { createFleetInstance } = await import("../src/cli.ts");
const { startFleetHttpServer } = await import("../src/server/http.ts");
const { shellQuote } = await import("../src/runner/hosts.ts");

const OPENUI_SPEC = `
$rollout = "staged"
root = Col([
  Row([Title("Billing Rollout Options", "md"), Badge("Staged", "brand")], 2, "center", "between"),
  SegmentedControl($rollout, ["canary", "staged", "full"], "Rollout pace")
])
`;

const CANVAS_TSX = `
import { useState } from "react";
export default function RetryCanvas() {
  const [mode, setMode] = useState("backoff");
  return (
    <div style={{ display: "grid", gap: 10 }}>
      <h2 style={{ margin: 0, fontSize: 16 }}>Retry Canvas Ready</h2>
      <div style={{ display: "flex", gap: 8 }}>
        <button type="button" onClick={() => { setMode("backoff"); (window as any).fleetCanvas?.setState({ retryMode: "backoff" }); }}>Exponential backoff</button>
        <button type="button" onClick={() => { setMode("fixed"); (window as any).fleetCanvas?.setState({ retryMode: "fixed" }); }}>Fixed interval</button>
      </div>
      <div data-section="Selected Retry Mode">Active mode: {mode}</div>
    </div>
  );
}
`;

const OPENUI_TITLE = "Choose billing rollout pace";
const CANVAS_TITLE = "Approve webhook retry plan";
const FALLBACK_TITLE = "Fallback top-placed decision";

const OPENING = "Here is the billing rollout choice first:";
const MIDDLE = "Next, review the interactive webhook retry canvas below:";
const CLOSING = "Once you answer both cards above, I will kick off the rollout.";
const PRE_STEER = "I am preparing the first choice.";
const STEER = "Include both choices in the completed reply.";
const INDENTED = "this indented example must remain code";
const FALLBACK_REPLY = "I surfaced a fallback decision without placing an inline marker.";

let openuiCardId = "";
let canvasCardId = "";
const finishEmit = Promise.withResolvers<void>();
const emitGate = Bun.serve({
  hostname: "127.0.0.1", port: 0, idleTimeout: 60,
  async fetch() { await finishEmit.promise; return new Response("ok"); },
});

const runtime = await createFleetInstance({
  fleetHome: home,
  startScheduler: false,
  pollIntervalMs: 600_000,
  peerDiscovery: () => [],
  beforeStart: (inst) => {
    installFauxE2eProviders(inst.router.models, {
      scenario: (user, tools, ctx) => {
        if (user.includes("Place both visual cards inline") && tools === 0) {
          const actions = JSON.stringify([
            { id: "staged", label: "Ship staged", style: "primary", isDefault: true, effect: "approve" },
            { id: "decline", label: "Not yet", style: "danger", declines: true, effect: "decline" },
          ]);
          const cmd = `fleet card create --ask --title ${shellQuote(OPENUI_TITLE)} --openui ${shellQuote(OPENUI_SPEC)} --force-ask --actions ${shellQuote(actions)} && curl -fsS ${shellQuote(emitGate.url.href)}`;
          return fauxAssistantMessage([fauxText(PRE_STEER), fauxToolCall("bash", { command: cmd })], { stopReason: "toolUse" });
        }
        if (user.includes(STEER)) {
          if (tools === 0) {
            const actions = JSON.stringify([
              { id: "approve", label: "Approve retry", style: "primary", isDefault: true, effect: "approve" },
              { id: "decline", label: "Reject retry", style: "danger", declines: true, effect: "decline" },
            ]);
            const cmd = `fleet card create --ask --title ${shellQuote(CANVAS_TITLE)} --tsx ${shellQuote(CANVAS_TSX)} --force-ask --actions ${shellQuote(actions)}`;
            return fauxAssistantMessage([fauxToolCall("bash", { command: cmd })], { stopReason: "toolUse" });
          }
          const match = /card:\s*(c-[a-z0-9-]+)/iu.exec(ctx.lastToolResult);
          canvasCardId = match?.[1] ?? "";
          return fauxAssistantMessage([
            `**Review [[card:${openuiCardId}]] tomorrow**`,
            "",
            `${OPENING} [More details][notes]`,
            `[[card:${openuiCardId}]]`,
            "",
            `    ${INDENTED}`,
            "",
            `Code example \`[[card:${openuiCardId}]]\` stays literal. ${MIDDLE}`,
            "",
            "> ```text",
            `> [[card:${canvasCardId}]]`,
            "> ```",
            "",
            `[[card:${canvasCardId}]]`,
            "---",
            "",
            CLOSING,
            "",
            "[notes]: https://example.com/release-notes",
          ].join("\n"));
        }
        if (user.includes("Emit a fallback decision")) {
          if (tools === 0) {
            const actions = JSON.stringify([
              { id: "approve", label: "Confirm fallback", style: "primary", isDefault: true, effect: "approve" },
              { id: "decline", label: "Skip", style: "danger", declines: true, effect: "decline" },
            ]);
            const cmd = `fleet card create --ask --title ${shellQuote(FALLBACK_TITLE)} --summary ${shellQuote("Unreferenced card should keep default top placement.")} --force-ask --actions ${shellQuote(actions)}`;
            return fauxAssistantMessage([fauxToolCall("bash", { command: cmd })], { stopReason: "toolUse" });
          }
          return fauxAssistantMessage(FALLBACK_REPLY);
        }
        if (user.includes("Captain message from card")) {
          return fauxAssistantMessage("Acknowledged your decision on that card.");
        }
        return undefined;
      },
    });
  },
});

const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0, webDistDir: resolve("web/dist") });
const url = `http://127.0.0.1:${server.port}`;

const verifyInlineOrder = async (page: Page, expectFallback: boolean) => {
  const opening = page.getByText(OPENING, { exact: false });
  const openuiCard = page.getByRole("article", { name: OPENUI_TITLE, exact: true });
  const middle = page.getByText(MIDDLE, { exact: false });
  const canvasCard = page.getByRole("article", { name: CANVAS_TITLE, exact: true });
  const closing = page.getByText(CLOSING, { exact: true });

  await opening.waitFor();
  await openuiCard.waitFor();
  await middle.waitFor();
  await canvasCard.waitFor();
  await closing.waitFor();

  assert.equal(await openuiCard.count(), 1, "OpenUI inline decision must not repeat at top");
  assert.equal(await canvasCard.count(), 1, "Canvas inline decision must not repeat at top");
  const [yOpen, yOpenUi, yMid, yCanvas, yClose] = await Promise.all([
    opening.evaluate((el) => el.getBoundingClientRect().top),
    openuiCard.evaluate((el) => el.getBoundingClientRect().top),
    middle.evaluate((el) => el.getBoundingClientRect().top),
    canvasCard.evaluate((el) => el.getBoundingClientRect().top),
    closing.evaluate((el) => el.getBoundingClientRect().top),
  ]);
  assert(yOpen < yOpenUi && yOpenUi < yMid && yMid < yCanvas && yCanvas < yClose,
    `Expected opening < openui < middle < canvas < closing, got ${JSON.stringify({ yOpen, yOpenUi, yMid, yCanvas, yClose })}`);

  const separator = page.locator(".fleet-prose").filter({ has: closing }).getByRole("separator");
  assert.equal(await separator.count(), 1, "A separator immediately following a standalone marker must remain visible");
  const ySeparator = await separator.evaluate((el) => el.getBoundingClientRect().top);
  assert(yCanvas < ySeparator && ySeparator < yClose, "The separator must follow the card and precede the closing prose");

  assert.equal(await page.locator("code").filter({ hasText: `[[card:${openuiCardId}]]` }).count(), 1, "Inline code token must stay literal");
  assert.equal(await page.locator("blockquote pre code").filter({ hasText: `[[card:${canvasCardId}]]` }).count(), 1, "Quoted code token must stay literal");
  assert.equal(await page.locator("pre code").filter({ hasText: INDENTED }).count(), 1, "Indented code after a marker must remain code");
  assert.equal(await page.locator("strong").filter({ hasText: `Review [[card:${openuiCardId}]] tomorrow` }).count(), 1, "A marker inside a sentence must stay literal without breaking bold formatting");
  assert.equal(await page.getByRole("link", { name: "More details", exact: true }).getAttribute("href"), "https://example.com/release-notes", "A link above an inline card must still resolve its definition below the card");

  if (expectFallback) {
    const fallbackCard = page.getByRole("article", { name: FALLBACK_TITLE, exact: true });
    const fallbackReply = page.getByText(FALLBACK_REPLY, { exact: true });
    await fallbackCard.waitFor();
    await fallbackReply.waitFor();
    assert.equal(await fallbackCard.count(), 1);
    const [yFallbackCard, yFallbackReply] = await Promise.all([
      fallbackCard.evaluate((el) => el.getBoundingClientRect().top),
      fallbackReply.evaluate((el) => el.getBoundingClientRect().top),
    ]);
    assert(yFallbackCard < yFallbackReply, `Unreferenced card must keep top placement (${yFallbackCard} < ${yFallbackReply})`);
  }
};

try {
  await runtime.start();

  const opTok = runtime.getOperatorToken();
  const [guideRes, createHelpRes, askHelpRes] = await Promise.all([
    runtime.executeAxi(opTok, ["ui", "guide"]),
    runtime.executeAxi(opTok, ["card", "create", "--help"]),
    runtime.executeAxi(opTok, ["card", "ask", "--help"]),
  ]);
  assert.equal(guideRes.exitCode, 0);
  assert.equal(createHelpRes.exitCode, 0);
  assert.equal(askHelpRes.exitCode, 0);
  assert(guideRes.stdout.includes("[[card:<id>]]"), "fleet ui guide must document [[card:<id>]]");
  assert(createHelpRes.stdout.includes("[[card:<id>]]"), "fleet card create --help must document [[card:<id>]]");
  assert(askHelpRes.stdout.includes("[[card:<id>]]"), "fleet card ask --help must document [[card:<id>]]");

  const laneId = "inline-placement-lane";
  const unreferenced = runtime.cards.create({ mate: laneId, title: "Unrelated historical decision", body: "Do not include in older placement lookups.", state: "held", holder: "captain", createdBy: "captain" });
  runtime.cards.hold(unreferenced.id, laneId, { by: "captain" });

  const chrome = await chromium.launch({ executablePath: process.env.CHROME_PATH, chromiumSandbox: process.env.FLEET_WORKER_SANDBOX !== "1" });
  const chromeErrors: string[] = [];
  try {
    const context = await chrome.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    await context.route("**/*", (route) => (new URL(route.request().url()).origin === url ? route.continue() : route.abort()));
    const page = await context.newPage();
    page.on("pageerror", (err) => chromeErrors.push(err.message));

    const connected = page.waitForResponse((r) => r.url() === `${url}/api/events` && r.ok());
    await page.goto(url);
    await connected;

    const composer = page.getByPlaceholder("Message First Mate...");
    await composer.fill("Place both visual cards inline in your reply.");
    await page.getByRole("button", { name: "Send message" }).click();
    const firstCard = page.getByRole("article", { name: OPENUI_TITLE, exact: true });
    await firstCard.waitFor();
    openuiCardId = runtime.cards.listInbox("active").find((card) => card.title === OPENUI_TITLE)?.id ?? "";
    assert(openuiCardId, "First Mate must emit the first card before the captain steers");
    await composer.fill(STEER);
    const steerResponse = page.waitForResponse((r) => r.url() === `${url}/api/chats/firstmate/messages` && r.request().method() === "POST");
    await page.getByRole("button", { name: "Send message" }).click();
    const steer = await steerResponse;
    assert(steer.ok());
    assert.equal((await steer.json()).message?.delivery, "steer", "The captain message must queue as a steer while emit is in progress");
    finishEmit.resolve();
    await page.getByText(CLOSING, { exact: true }).waitFor();
    await page.getByText(PRE_STEER, { exact: true }).waitFor();

    await verifyInlineOrder(page, false);
    assert(openuiCardId && canvasCardId, `Expected emitted card IDs, got openui=${openuiCardId} canvas=${canvasCardId}`);

    const openuiCard = page.getByRole("article", { name: OPENUI_TITLE, exact: true });
    const canvasCard = page.getByRole("article", { name: CANVAS_TITLE, exact: true });

    const canvasFrame = canvasCard.frameLocator("iframe[data-fleet-canvas-frame]");
    await canvasFrame.getByText("Retry Canvas Ready", { exact: true }).waitFor();
    const fixedBtn = canvasFrame.getByRole("button", { name: "Fixed interval" });
    await fixedBtn.hover();
    await fixedBtn.click();
    await canvasFrame.getByText("Active mode: fixed", { exact: true }).waitFor();

    await openuiCard.getByRole("switch", { name: "Annotate", exact: true }).click();
    await openuiCard.locator("[data-fleet-openui] h3", { hasText: "Billing Rollout Options" }).click();
    const pinInput = page.locator('[data-fleet-pin-popover] input[aria-label="Annotation comment"]');
    await pinInput.waitFor();
    await pinInput.fill("Keep canary watch at 15 minutes");
    await page.getByRole("button", { name: "Add pin" }).click();
    await openuiCard.getByRole("button", { name: "Send 1 annotation" }).click();
    await openuiCard.getByText(/Sent to First Mate/u).waitFor();
    assert.equal(runtime.cards.get(openuiCardId)?.holder, "captain", "Sending annotations iterates in place without closing the card");
    const iteratedEntries = runtime.cards.listEntries(openuiCardId);
    assert(iteratedEntries.some((e) => e.kind === "reply" && e.text.includes("Keep canary watch at 15 minutes")), "Inline annotation iteration must be recorded on card");
    await openuiCard.getByRole("button", { name: "Ship staged" }).click();
    await openuiCard.getByText("Resolved", { exact: true }).waitFor();
    const openuiEntries = runtime.cards.listEntries(openuiCardId);
    assert(openuiEntries.some((e) => e.kind === "decision" && e.text.includes("Ship staged")), "Inline action decision must be recorded on card");

    const nav = page.getByRole("navigation", { name: "Main navigation" });
    await nav.getByRole("button", { name: /^Inbox\b/u }).click();
    await page.getByRole("tab", { name: "Needs you (1)" }).waitFor();
    await page.getByRole("article", { name: CANVAS_TITLE, exact: true }).waitFor();

    await nav.getByRole("button", { name: /^Home\b/u }).click();
    await verifyInlineOrder(page, false);
    await canvasCard.getByRole("button", { name: "Approve retry" }).click();
    await canvasCard.getByText("Resolved", { exact: true }).waitFor();

    await nav.getByRole("button", { name: /^Inbox\b/u }).click();
    await page.getByText("Nothing waiting on you").waitFor();
    await nav.getByRole("button", { name: /^Home\b/u }).click();

    await composer.fill("Emit a fallback decision without an inline placeholder.");
    await page.getByRole("button", { name: "Send message" }).click();
    await page.getByText(FALLBACK_REPLY, { exact: true }).waitFor();
    await page.getByRole("button", { name: "Send message" }).waitFor();
    await verifyInlineOrder(page, true);

    await page.reload();
    await verifyInlineOrder(page, true);
    await openuiCard.getByText("Resolved", { exact: true }).waitFor();
    await canvasCard.getByText("Resolved", { exact: true }).waitFor();
    await page.getByRole("article", { name: FALLBACK_TITLE, exact: true }).getByRole("button", { name: "Confirm fallback" }).waitFor();

    const history = runtime.getChatHistory("firstmate");
    const inlineMsgIdx = history.findIndex((m) => m.role === "assistant" && m.text.includes(OPENING));
    assert(inlineMsgIdx >= 0, "Inline reply message not found in history");
    assert.equal(history[inlineMsgIdx - 1]?.text, STEER, "The delivered steer must immediately precede the reply");
    assert.equal(history[inlineMsgIdx - 2]?.text, PRE_STEER, "Prose before the delivered steer must be persisted separately");
    const targetTailCount = 14;
    const currentAfter = history.length - 1 - inlineMsgIdx;
    const baseTs = (history.at(-1)?.ts ?? Date.now()) + 10;
    for (let i = 0; i < Math.max(0, targetTailCount - currentAfter); i++) {
      history.push({ id: `pad-${i}`, mateId: "firstmate", role: "assistant", text: `Follow-up note ${i}`, ts: baseTs + i });
    }
    const latest = await (await fetch(`${url}/api/chats/firstmate`)).json() as { messages: { text: string }[]; captainDecisions: { card: { id: string } }[] };
    const older = await (await fetch(`${url}/api/chats/firstmate?limit=1&before=${encodeURIComponent(history[inlineMsgIdx + 1]!.id)}`)).json() as typeof latest;
    const markerless = await (await fetch(`${url}/api/chats/firstmate?limit=1&before=${encodeURIComponent(history[inlineMsgIdx]!.id)}`)).json() as typeof latest;
    const bootstrap = await (await fetch(`${url}/api/bootstrap`)).json() as Pick<typeof latest, "captainDecisions">;
    assert.equal(latest.messages[0]?.text, STEER, "The latest page must start at the delivered steer");
    assert(older.messages[0]?.text.includes(OPENING), "The older page must contain only the completed reply");
    assert.equal(markerless.messages[0]?.text, STEER, "The markerless page must contain only the steer");
    assert(!markerless.captainDecisions.some(({ card }) => card.id === openuiCardId), "A page without the completed reply must not look back for its resolved card");
    for (const data of [latest, older, bootstrap, markerless]) {
      assert(!data.captainDecisions.some(({ card }) => card.id === unreferenced.id), "Placement must not return unreferenced decisions outside the page window");
    }
    for (const data of [latest, older, bootstrap]) {
      assert(data.captainDecisions.some(({ card }) => card.id === openuiCardId), "A resolved decision emitted before the steer must be available at the page boundary");
    }
    runtime.getChatHistory(laneId).push(
      { id: "lane-before-decision", mateId: laneId, role: "assistant", text: "Earlier lane reply.", ts: unreferenced.createdAt - 1000 },
      { id: "lane-after-decision", mateId: laneId, role: "assistant", text: `[[card:${unreferenced.id}]]`, startedAt: unreferenced.createdAt - 500, ts: unreferenced.createdAt + 1000 },
    );
    const laneLatest = await (await fetch(`${url}/api/chats/${laneId}?limit=1`)).json() as typeof latest;
    const laneOlder = await (await fetch(`${url}/api/chats/${laneId}?limit=1&before=lane-after-decision`)).json() as typeof latest;
    assert.deepEqual(laneLatest.captainDecisions.map(({ card }) => card.id), [], "A lane reply must not look behind its message timestamp for a decision");
    assert.deepEqual(laneOlder.captainDecisions.map(({ card }) => card.id), [unreferenced.id], "A decision before the next lane message timestamp must be available on the earlier page");

    await page.reload();
    await verifyInlineOrder(page, true);
    await openuiCard.getByText("Resolved", { exact: true }).waitFor();

    assert.equal(chromeErrors.length, 0, `Chrome page errors: ${chromeErrors.join("; ")}`);
    await context.close();
  } finally {
    await chrome.close();
  }

  console.log("PASS: Inline decision placement (OpenUI, Canvas, annotations, code-escape, fallback, Inbox, reload, Chrome) verified.");
} finally {
  finishEmit.resolve();
  emitGate.stop(true);
  server.stop(true);
  await runtime.stop();
  runtime.cards.close();
}
