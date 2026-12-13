import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { chromium, type Browser, type Locator } from "playwright";
import { CdpPage, findChromeBinary } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const assert = (cond: unknown, msg: string) => { if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`); };
const home = mkdtempSync(join(tmpdir(), "fleet-canvas-e2e-"));
const SHOTS = process.argv.includes("--shots");
const SHOTS_DIR = join(import.meta.dir, "screenshots");

const TSX_V1 = `
import { useState } from "react";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";

export default function PlanCanvas() {
  const [selected, setSelected] = useState("phase-1");
  const pick = (next: string) => {
    setSelected(next);
    (window as any).fleetCanvas?.setState({ activePhase: next });
  };
  return (
    <div style={{ display: "grid", gap: 16 }}>
      <header data-section="Migration Header" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 18 }}>Unified Canvas Rollout</h2>
          <p style={{ margin: "4px 0 0", color: "var(--text-secondary)", fontSize: 13 }}>Version 1 proposal built with React + @ui-sdk/react</p>
        </div>
        <span style={{ padding: "4px 10px", borderRadius: 999, background: "var(--brand-soft)", color: "var(--brand)", fontSize: 12, fontWeight: 600 }}>v1 draft</span>
      </header>
      <Tabs value={selected} onValueChange={(v) => typeof v === "string" && pick(v)}>
        <TabsList style={{ display: "flex", gap: 8, marginBottom: 12 }}>
          <TabsTab value="phase-1" style={{ padding: "6px 12px", borderRadius: 8, border: "1px solid var(--border-subtle)", background: selected === "phase-1" ? "var(--brand)" : "var(--bg-surface)", color: selected === "phase-1" ? "#fff" : "var(--text-primary)", cursor: "pointer" }}>Phase 1: Core</TabsTab>
          <TabsTab value="phase-2" style={{ padding: "6px 12px", borderRadius: 8, border: "1px solid var(--border-subtle)", background: selected === "phase-2" ? "var(--brand)" : "var(--bg-surface)", color: selected === "phase-2" ? "#fff" : "var(--text-primary)", cursor: "pointer" }}>Phase 2: Rollout</TabsTab>
        </TabsList>
        <TabsPanel value="phase-1">
          <section data-section="Phase 1 Scope" style={{ padding: 14, borderRadius: 10, border: "1px solid var(--border-subtle)", background: "var(--bg-surface)" }}>
            <strong>Phase 1</strong>: Ship OpenUI catalog and sandboxed TSX Canvas runtime.
          </section>
        </TabsPanel>
        <TabsPanel value="phase-2">
          <section data-section="Phase 2 Scope" style={{ padding: 14, borderRadius: 10, border: "1px solid var(--border-subtle)", background: "var(--bg-surface)" }}>
            <strong>Phase 2</strong>: Roll out live annotation pins and revision diffs across all lanes.
          </section>
        </TabsPanel>
      </Tabs>
    </div>
  );
}
`;

const TSX_V2 = `
export default function PlanCanvasV2() {
  return (
    <div style={{ display: "grid", gap: 12 }}>
      <section data-section="Revised Phase 2" style={{ padding: 14, borderRadius: 10, border: "1px solid var(--border-subtle)", background: "var(--bg-surface)" }}>
        <h2 style={{ margin: 0, fontSize: 17 }}>Unified Canvas Rollout (v2)</h2>
        <p style={{ margin: "6px 0 0", color: "var(--text-secondary)", fontSize: 13 }}>Tightened Phase 2 with explicit rollback flag and zero breaking changes.</p>
      </section>
    </div>
  );
}
`;

const OPENUI_SUMMARY = `
$rollout = "canary"
root = Col([
  Row([Title("Rollout Metrics", "md"), Badge("Interactive", "brand")], 2, "center", "between"),
  Metrics([
    Metric("Suites", "7 passing", "0 page errors", "good"),
    Metric("Canvas Engine", "TSX + UI SDK", "v1 ready", "brand")
  ]),
  SegmentedControl($rollout, ["canary", "staged", "all"], "Rollout mode")
])
`;

const TALL_HTML = `${Array.from({ length: 48 }, (_, i) => `<!-- Layout note ${i + 1} -->`).join("\n")}
<style>
*{box-sizing:border-box}
html,body{height:100%;margin:0;background:var(--bg-canvas);color:var(--text-primary);font:14px/1.5 system-ui,sans-serif}
main{max-width:850px;margin:auto;padding:clamp(12px,3vw,26px);display:grid;gap:14px}
h1{margin:0;font-size:clamp(22px,4vw,34px);line-height:1.12}
.box{border:1px solid var(--border-subtle);border-radius:12px;background:var(--bg-surface);padding:14px;display:grid;gap:10px}
.shot{width:100%;aspect-ratio:16/9;border-radius:8px;background:var(--bg-elevated)}
</style><main>
<h1 tabindex="0">Tall Inline Canvas Stability Check</h1>
${Array.from({ length: 10 }, (_, i) => `<section class="box"><h2>Block ${i + 1}</h2><div class="shot"></div><p>Row ${i + 1} content.</p></section>`).join("")}
</main>`;

const annotationAck = "I received both annotations and will review the plan before making changes.";
const runtime = await createFleetInstance({
  fleetHome: home,
  pollIntervalMs: 600_000,
  peerDiscovery: () => [],
  beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
    scenario: (text) => {
      if (text.startsWith("Captain message from card ") && text.includes("Canvas Rollout Plan") && text.includes("Tighten Phase 2 and document rollback switch") && text.includes("Include mobile viewport screenshot too") && text.includes('"$rollout":"staged"')) return fauxAssistantMessage(annotationAck);
    },
  }),
});
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
const baseUrl = server.url.href.replace(/\/$/u, "");
const page = await CdpPage.launch({ userDataDir: join(home, "chrome"), captureShots: SHOTS });
let visualBrowser: Browser | undefined;

try {
  const opTok = runtime.getOperatorToken();
  const runAxi = async (argv: string[]) => {
    const res = await fetch(`${baseUrl}/api/axi`, {
      method: "POST",
      headers: { Authorization: `Bearer ${opTok}`, "Content-Type": "application/json" },
      body: JSON.stringify({ args: argv }),
    });
    return { status: res.status, text: await res.text() };
  };

  for (const topic of [undefined, "openui", "canvas", "ui-sdk", "plan", "comparison", "merge-review", "diagram"]) {
    const r = await runAxi(topic ? ["ui", "guide", topic] : ["ui", "guide"]);
    assert(r.status === 200 && r.text.length > 100, `AXI ui guide ${topic ?? "index"} failed: ${r.status}`);
  }
  console.log("PASS: All AXI ui guide topics served cleanly.");

  const emitRes = await runAxi([
    "card", "create", "--ask",
    "--title", "Canvas Rollout Plan",
    "--openui", OPENUI_SUMMARY,
    "--tsx", TSX_V1,
    "--actions", JSON.stringify([
      { id: "approve", label: "Approve plan", style: "primary", isDefault: true, effect: "approve" },
      { id: "decline", label: "Reject", style: "danger", declines: true, effect: "decline" },
    ]),
  ]);
  assert(emitRes.status === 200, `Emit canvas card failed: ${emitRes.status} ${emitRes.text}`);
  const card = runtime.cards.list().find((c) => c.title === "Canvas Rollout Plan");
  assert(card && card.cardUi?.openui && card.cardUi?.canvas?.version === 1 && card.cardUi.canvas.kind === "tsx", "Emitted card missing OpenUI or TSX Canvas v1");

  await page.setViewport(1440, 900, 2);
  await page.goto(baseUrl);
  await page.waitForText("Canvas Rollout Plan");
  await page.waitForText("Rollout Metrics");

  const defaultOffCheck = await page.eval<boolean>(`(() => {
    const sw = document.querySelector('button[role="switch"]');
    const txt = document.body.innerText;
    return Boolean(sw && sw.getAttribute("aria-checked") === "false" && sw.textContent?.includes("Annotate")) &&
      !txt.includes("Click anything or highlight text to annotate") &&
      !txt.includes("INTERACTIVE CANVAS · TSX") &&
      !txt.includes("Click anything to pin");
  })()`);
  assert(defaultOffCheck, "Visual card Annotate toggle must default OFF without old plumbing chrome");

  await page.clickText("[data-fleet-openui] h3", "Rollout Metrics");
  const noPinWhenOff = await page.eval<boolean>(`!document.querySelector('[data-fleet-pin-popover]')`);
  assert(noPinWhenOff, "Clicking visual content with Annotate toggle OFF must not open annotation popover");

  visualBrowser = await chromium.launch({ executablePath: findChromeBinary() });
  const visualPage = await visualBrowser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  visualPage.setDefaultTimeout(10_000);
  await visualPage.route(/https:\/\/fonts\.(googleapis|gstatic)\.com\//u, (route) => route.abort());
  await visualPage.goto(baseUrl);
  const frame = "iframe[data-fleet-canvas-frame]";
  const plan = visualPage.getByRole("article", { name: "Canvas Rollout Plan", exact: true });
  const checkTabs = async (surface: Locator) => {
    const canvas = surface.frameLocator(frame);
    await canvas.getByText("Ship OpenUI catalog and sandboxed TSX Canvas runtime.", { exact: false }).waitFor({ state: "visible" });
    const phaseTwo = canvas.getByRole("tab", { name: "Phase 2: Rollout" });
    await phaseTwo.hover();
    await phaseTwo.click({ modifiers: ["Alt"] });
    await canvas.getByRole("tabpanel").filter({ hasText: "Roll out live annotation pins and revision diffs across all lanes." }).waitFor({ state: "visible" });
    assert((await visualPage.getByRole("textbox", { name: "Annotation comment" }).count()) === 0, "Alt-clicking a Canvas tab with Annotate OFF must not open a pin composer");
  };
  await checkTabs(plan);
  await plan.getByRole("button", { name: "Expand", exact: true }).click();
  const expandedPlan = visualPage.getByRole("dialog", { name: "Canvas: Canvas Rollout Plan" });
  assert((await expandedPlan.getByRole("switch", { name: "Annotate", exact: true }).getAttribute("aria-checked")) === "false", "Expanded Annotate toggle must stay OFF");
  await expandedPlan.getByRole("textbox", { name: "Overall feedback note" }).waitFor({ state: "visible" });
  assert((await expandedPlan.getByText("Annotations (0)", { exact: true }).count()) === 0, "Empty annotation controls must stay hidden while Annotate is OFF");
  await checkTabs(expandedPlan);
  await expandedPlan.getByRole("button", { name: "Close", exact: true }).click();
  console.log("PASS: Alt-click activates TSX Canvas tabs inline and expanded without annotation capture.");

  await page.clickText("button", "staged");
  await page.waitFor<boolean>(`(async () => {
    const r = await fetch('/api/cards/' + ${JSON.stringify(card!.id)});
    const j = await r.json();
    return j.card?.cardUi?.uiState?.["$rollout"] === 'staged';
  })()`, "OpenUI reactive state persisted", 10_000);
  const noPinOnControl = await page.eval<boolean>(`!document.querySelector('input[aria-label="Annotation comment"]')`);
  assert(noPinOnControl, "Clicking interactive SegmentedControl should not trigger annotation composer");

  await page.clickText('button[role="switch"]', "Annotate");
  await page.waitForText("Click anything or highlight text to annotate");
  console.log("PASS: Annotate toggle defaults OFF and activates annotation mode when switched ON.");

  await page.clickText("[data-fleet-openui] h3", "Rollout Metrics");
  await page.waitForSelector('[data-fleet-pin-popover] input[aria-label="Annotation comment"]');
  const inlinePosCheck = await page.eval<string>(`(() => {
    const h = document.querySelector('[data-fleet-openui] h3')?.getBoundingClientRect();
    const p = document.querySelector('[data-fleet-pin-popover]')?.getBoundingClientRect();
    if (!h || !p) return JSON.stringify({ ok: false });
    const dx = Math.abs(p.left - (h.left + h.width / 2));
    const dy = Math.abs(p.top - (h.top + h.height / 2));
    return JSON.stringify({ ok: dx < 260 && dy < 180 && p.left >= 8 && p.right <= window.innerWidth - 8 && p.top >= 8 && p.bottom <= window.innerHeight - 8, dx, dy });
  })()`);
  assert(JSON.parse(inlinePosCheck).ok, `Inline pin popover not positioned near click: ${inlinePosCheck}`);
  if (SHOTS) await page.screenshot(join(SHOTS_DIR, "canvas-01-inline.png"));
  await page.fill('input[aria-label="Annotation comment"]', "Tighten Phase 2 and document rollback switch");
  await page.clickText("button", "Add pin");
  await page.waitForText("Tighten Phase 2 and document rollback switch");

  await page.clickText('[data-section="Suites"]', "7 passing");
  await page.waitForSelector('[data-fleet-pin-popover] input[aria-label="Annotation comment"]');
  await page.fill('input[aria-label="Annotation comment"]', "Include mobile viewport screenshot too");
  await page.clickText("button", "Add pin");
  await page.waitForText("Include mobile viewport screenshot too");
  await page.waitForText("Send 2 annotations");
  const noInlineRevise = await page.eval<boolean>(`!document.body.innerText.includes("Revise in place")`);
  assert(noInlineRevise, "Revise in place button must not render inline on decision cards");

  await page.clickText("button", "Expand");
  await page.waitForSelector('div[role="dialog"]');
  await page.waitForText("Annotations (2)");
  await page.waitForText("To First Mate");
  await page.waitForText("Send 2 annotations");
  const noModalRevise = await page.eval<boolean>(`!document.querySelector('div[role="dialog"]')?.textContent?.includes("Revise in place")`);
  assert(noModalRevise, "Revise in place button must not render in expanded decision modal");
  await page.clickText('div[role="dialog"] [data-section="Canvas Engine"]', "TSX + UI SDK");
  await page.waitForSelector('[data-fleet-pin-popover] input[aria-label="Annotation comment"]');
  const modalPosCheck = await page.eval<string>(`(() => {
    const t = document.querySelector('div[role="dialog"] [data-section="Canvas Engine"]')?.getBoundingClientRect();
    const p = document.querySelector('[data-fleet-pin-popover]')?.getBoundingClientRect();
    const aside = document.querySelector('div[role="dialog"] aside')?.getBoundingClientRect();
    if (!t || !p || !aside) return JSON.stringify({ ok: false });
    const dy = Math.abs(p.top - (t.top + t.height / 2));
    return JSON.stringify({ ok: dy < 200 && p.left < aside.left, dy, pLeft: p.left, asideLeft: aside.left });
  })()`);
  assert(JSON.parse(modalPosCheck).ok, `Expanded pin popover not positioned near click instead of sidebar: ${modalPosCheck}`);
  if (SHOTS) await page.screenshot(join(SHOTS_DIR, "canvas-02-modal-dark.png"));
  await page.clickText('[data-fleet-pin-popover] button[aria-label="Cancel pin"]', "");

  const v2Res = await runAxi(["ui", "--card", card!.id, "--tsx", TSX_V2, "--summary", "Tightened Phase 2"]);
  assert(v2Res.status === 200 && v2Res.text.includes("v2"), `Updating canvas to v2 failed: ${v2Res.status} ${v2Res.text}`);
  await page.waitForText("v2");
  console.log("PASS: Live canvas revision v2 pushed via AXI and reflected in UI.");

  await page.waitForSelector('div[role="dialog"] iframe[title$="v2"]');
  assert(await page.eval<boolean>(`!document.body.innerText.includes("Send 2 annotations")`), "The expanded viewer stays open, but unsent pins on the old prompt are gone");
  await page.clickText('div[role="dialog"] button', "Close");
  await page.clickText('button[role="switch"]', "Annotate");
  await page.waitForText("Click anything or highlight text to annotate");
  await page.clickText("[data-fleet-openui] h3", "Rollout Metrics");
  await page.waitForSelector('[data-fleet-pin-popover] input[aria-label="Annotation comment"]');
  await page.fill('input[aria-label="Annotation comment"]', "Tighten Phase 2 and document rollback switch");
  await page.clickText("button", "Add pin");
  await page.waitForText("Tighten Phase 2 and document rollback switch");
  await page.clickText('[data-section="Suites"]', "7 passing");
  await page.waitForSelector('[data-fleet-pin-popover] input[aria-label="Annotation comment"]');
  await page.fill('input[aria-label="Annotation comment"]', "Include mobile viewport screenshot too");
  await page.clickText("button", "Add pin");
  await page.waitForText("Include mobile viewport screenshot too");
  await page.waitForText("Send 2 annotations");
  await page.clickText("button", "staged");
  await page.waitFor<boolean>(`(async () => {
    const r = await fetch('/api/cards/' + ${JSON.stringify(card!.id)});
    const j = await r.json();
    return j.card?.cardUi?.uiState?.["$rollout"] === 'staged';
  })()`, "The revised prompt saves its own form state", 10_000);
  const dependent = runtime.cards.create({ mate: "firstmate", title: "Implement the rollout plan", body: "Wait for approval of the plan.", needs: [card!.id] });
  await page.clickText("button", "Send 2 annotations");
  await page.waitForText(annotationAck);
  await page.waitForText("Sent to First Mate");
  assert(runtime.cards.get(card!.id)?.holder === "captain", "Sending annotations iterates in place without closing the card");
  assert(runtime.cards.get(card!.id)?.cardUi?.uiState["$rollout"] === "staged", "In-place iteration must preserve saved interactive state");
  assert(runtime.cards.get(dependent.id)?.state === "waiting" && !runtime.cards.listEntries(dependent.id).some((entry) => entry.by === "captain"), "First Mate receives the pins without starting or forwarding them to dependent work");

  const iteratedEntries = runtime.cards.listEntries(card!.id);
  const iterationEntry = iteratedEntries.find((e) => e.kind === "reply" && e.text.includes("Annotations (2)"));
  assert(
    iterationEntry &&
      iterationEntry.text.includes("Tighten Phase 2 and document rollback switch") &&
      iterationEntry.text.includes("Include mobile viewport screenshot too") &&
      !iterationEntry.text.includes("staged"),
    `Iteration entry should include annotations without private form state: ${JSON.stringify(iterationEntry)}`,
  );
  assert(
    iterationEntry && iterationEntry.text.includes("(openui, selector") && !iterationEntry.text.includes("(v2)"),
    `Iteration entry should label each pin with its source and target: ${JSON.stringify(iterationEntry)}`,
  );
  console.log("PASS: Batched annotations iterated in place with First Mate while preserving card state and keeping the card open.");

  await page.clickText("button", "Approve plan");
  await page.waitForText("You picked: Approve plan");
  await page.waitFor<boolean>(`(async () => {
    const r = await fetch('/api/cards/' + ${JSON.stringify(card!.id)});
    const j = await r.json();
    return j.card?.holder === 'firstmate';
  })()`, "Clicking Approve plan resolves captain hold as a decision", 10_000);
  const decisionEntry = runtime.cards.listEntries(card!.id).find((e) => e.kind === "decision");
  assert(decisionEntry && decisionEntry.text.includes("Approve plan"), `Decision entry missing action label: ${JSON.stringify(decisionEntry)}`);
  console.log("PASS: Action click resolved the captain hold to First Mate.");

  await visualPage.getByRole("button", { name: "Open command palette" }).click();
  await visualPage.getByRole("combobox", { name: "Search commands" }).fill(card!.id);
  await visualPage.getByRole("option").filter({ hasText: "Canvas Rollout Plan" }).click();
  await visualPage.getByRole("button", { name: "Card actions", exact: true }).click();
  await visualPage.getByRole("menuitem", { name: "Cancel card", exact: true }).click();
  await visualPage.locator("main header").filter({ hasText: "Canceled" }).waitFor({ state: "visible" });
  await visualPage.getByRole("button", { name: "Expand", exact: true }).click();
  await expandedPlan.getByRole("button", { name: "Close", exact: true }).waitFor({ state: "visible" });
  assert((await expandedPlan.getByText("Interactive state", { exact: true }).count()) === 0, "A consumed decision must not keep the saved form state on the card");
  assert((await expandedPlan.getByText('"$rollout": "staged"', { exact: false }).count()) === 0, "The saved form value must not be shown after the decision was delivered");
  assert((await expandedPlan.getByRole("switch", { name: "Annotate", exact: true }).count()) === 0, "Canceled cards must not offer annotation capture");
  assert((await expandedPlan.getByRole("textbox", { name: "Overall feedback note" }).count()) === 0, "Canceled cards must not offer a feedback form");
  await expandedPlan.getByRole("button", { name: "Close", exact: true }).click();
  console.log("PASS: Expanded canceled cards hide consumed form state and offer no annotation or feedback controls.");

  const workerCard = runtime.cards.create({ mate: "firstmate", title: "Crewmate Visual Plan", body: "Design sidebar layout", project: "demo" });
  const claimed = runtime.cards.claimCard(workerCard.id)!;
  const workerTok = runtime.mintAxiToken({ role: "worker", cardId: claimed.id, mateId: "firstmate", epoch: claimed.epoch, convId: "dogfood-conv" });
  const runWorkerAxi = async (argv: string[]) => {
    const res = await fetch(`${baseUrl}/api/axi`, {
      method: "POST",
      headers: { Authorization: `Bearer ${workerTok}`, "Content-Type": "application/json" },
      body: JSON.stringify({ args: argv }),
    });
    return { status: res.status, text: await res.text() };
  };
  const attachRes = await runWorkerAxi(["ui", "--tsx", TSX_V2, "--title", "Pre-code visual plan"]);
  assert(attachRes.status === 200 && attachRes.text.includes("Canvas v1 (tsx)"), `Worker ui attach failed: ${attachRes.status} ${attachRes.text}`);
  const handoffRes = await runWorkerAxi(["handoff", "--status", "needs-decision", "--summary", "Visual plan ready before coding", "--actions", JSON.stringify([{ id: "approve", label: "Build this", style: "primary", isDefault: true }])]);
  assert(handoffRes.status === 200, `Worker handoff failed: ${handoffRes.status} ${handoffRes.text}`);
  const afterHandoff = runtime.cards.get(claimed.id)!;
  assert(afterHandoff.state === "held" && afterHandoff.holder === "firstmate" && afterHandoff.cardUi?.canvas?.version === 1 && afterHandoff.cardUi.actions.length === 1, `Handoff failed to preserve worker Canvas: ${JSON.stringify(afterHandoff.cardUi)}`);
  const cardDetail = await runAxi(["card", "get", claimed.id]);
  assert(cardDetail.status === 200 && cardDetail.text.includes("canvas v1 (tsx)") && cardDetail.text.includes("visual_author: worker") && cardDetail.text.includes("Build this"), `Mate card detail missing visual metadata: ${cardDetail.text}`);
  const escRes = await runAxi(["card", "escalate", claimed.id]);
  assert(escRes.status === 200, `Mate escalate failed: ${escRes.status} ${escRes.text}`);
  const escalated = runtime.cards.get(claimed.id)!;
  assert(escalated.state === "held" && escalated.holder === "captain" && escalated.cardUi?.canvas?.version === 1 && escalated.cardUi.visualAuthor === "worker" && escalated.cardUi.actions[0]?.label === "Build this", `Escalation dropped worker Canvas or actions: ${JSON.stringify(escalated.cardUi)}`);
  console.log("PASS: Worker ui -> handoff merge, Mate card visual visibility, and escalate passthrough verified.");

  const tallEmit = await runAxi([
    "card", "create", "--ask",
    "--title", "Tall Canvas Stability Card",
    "--html", TALL_HTML,
    "--actions", JSON.stringify([{ id: "approve", label: "Approve", style: "primary", isDefault: true, effect: "approve" }]),
  ]);
  assert(tallEmit.status === 200, `Emit tall canvas card failed: ${tallEmit.status} ${tallEmit.text}`);
  const tallCard = runtime.cards.list().find((c) => c.title === "Tall Canvas Stability Card");
  assert(tallCard?.cardUi?.canvas, "Tall canvas card missing canvas metadata");

  const readTallRow = (row: Locator) => row.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    const theme = getComputedStyle(document.body);
    return { height: innerHeight, top: rect.top, bottom: rect.bottom, scroll: scrollY, background: theme.backgroundColor, text: theme.color };
  });
  const checkDarkTheme = ({ background, text }: { background: string; text: string }) => {
    assert(background === "rgb(14, 14, 14)" && text === "rgb(237, 237, 237)", `Expected dark Canvas colors, got ${background} and ${text}`);
  };
  const tallSurface = visualPage.getByRole("article", { name: "Tall Canvas Stability Card", exact: true });
  const dialog = visualPage.getByRole("dialog", { name: "Canvas: Tall Canvas Stability Card" });
  for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    await visualPage.setViewportSize({ width, height });
    await visualPage.goto(baseUrl);
    const inline = tallSurface.frameLocator(frame).getByText("Row 10 content.", { exact: true });
    const inlineHeight = await inline.evaluate(async (node) => {
      const fits = () => innerHeight > 2800 && node.getBoundingClientRect().bottom <= innerHeight;
      if (!fits()) await new Promise<void>((resolve, reject) => {
        const signal = AbortSignal.timeout(3000);
        signal.addEventListener("abort", () => reject(new Error(`Last inline row did not fit: viewport=${innerHeight}`)), { once: true });
        window.addEventListener("resize", () => { if (fits()) resolve(); }, { signal });
      });
      const settledHeight = innerHeight;
      window.scrollTo(0, document.scrollingElement!.scrollHeight);
      await new Promise((resolve) => setTimeout(resolve, 700));
      return settledHeight;
    });
    const settled = await readTallRow(inline);
    checkDarkTheme(settled);
    assert(settled.top >= 0 && settled.bottom <= settled.height && settled.scroll === 0 && settled.height === inlineHeight,
      `Last row must fit without inner scrolling inline at ${width}px: ${JSON.stringify(settled)}`);
    await tallSurface.getByRole("button", { name: "Expand", exact: true }).click();
    const expanded = dialog.frameLocator(frame);
    const lastRow = expanded.getByText("Row 10 content.", { exact: true });
    const expandedStart = await readTallRow(lastRow);
    checkDarkTheme(expandedStart);
    assert(expandedStart.scroll === 0 && expandedStart.top >= expandedStart.height && expandedStart.height <= height,
      `Last row must start below the expanded fold at ${width}px: ${JSON.stringify(expandedStart)}`);
    await expanded.getByRole("heading", { name: "Tall Inline Canvas Stability Check" }).press("End");
    await lastRow.evaluate(async (node) => {
      const reached = () => scrollY > 0 && node.getBoundingClientRect().bottom <= innerHeight;
      if (reached()) return;
      await new Promise<void>((resolve, reject) => {
        const signal = AbortSignal.timeout(3000);
        signal.addEventListener("abort", () => reject(new Error("End did not scroll to the last Canvas row")), { once: true });
        window.addEventListener("scroll", () => { if (reached()) resolve(); }, { signal });
      });
    });
    const expandedEnd = await readTallRow(lastRow);
    assert(expandedEnd.scroll > 0 && expandedEnd.top >= 0 && expandedEnd.bottom <= expandedEnd.height,
      `Last row must be reachable by scrolling the expanded Canvas at ${width}px: ${JSON.stringify(expandedEnd)}`);
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
  }
  console.log("PASS: Tall Canvas fits inline, scrolls when expanded, and uses dark colors on desktop and phone.");

  const attRes = await fetch(`${baseUrl}/api/cards/${encodeURIComponent(tallCard!.id)}/attachments`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "demo-clip.mp4", contentBase64: Buffer.from("mp4").toString("base64") }),
  });
  assert(attRes.status === 200, `Card attachment upload without mime failed: ${attRes.status}`);
  const attJson = (await attRes.json()) as { card: { attachments: Array<{ name: string; mimeType: string }> } };
  assert(attJson.card.attachments.some((a) => a.name === "demo-clip.mp4" && a.mimeType === "video/mp4"), `Expected inferred video/mp4 mimeType: ${JSON.stringify(attJson.card.attachments)}`);
  await page.goto(baseUrl);
  await page.waitForText("demo-clip.mp4");
  console.log("PASS: Card attachment upload without mime infers mimeType and renders cleanly.");

  assert(page.errors.length === 0, `Browser page errors: ${page.errors.join("; ")}`);
  console.log("ALL CANVAS REVIEW E2E CHECKS PASSED (0 page errors)!");
} finally {
  await visualBrowser?.close();
  await page.close();
  server.stop(true);
  await runtime.stop();
  runtime.cards.close();
  rmSync(home, { recursive: true, force: true });
}
