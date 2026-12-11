import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { CdpPage } from "./cdp.ts";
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

const runtime = await createFleetInstance({
  fleetHome: home,
  pollIntervalMs: 600_000,
  peerDiscovery: () => [],
  beforeStart: (inst) => { installFauxE2eProviders(inst.router.models, {}); },
});
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
const baseUrl = server.url.href.replace(/\/$/u, "");
const page = await CdpPage.launch({ userDataDir: join(home, "chrome"), captureShots: SHOTS });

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
    "emit",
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
  await page.waitForText("Click anything or highlight text to annotate");

  const noPlumbing = await page.eval<boolean>(`(() => {
    const txt = document.body.innerText;
    return !txt.includes("INTERACTIVE CANVAS · TSX") && !txt.includes("Click anything to pin");
  })()`);
  assert(noPlumbing, "Old plumbing chrome or manual annotate toggle still rendered");

  const iframeLoaded = await page.waitFor<boolean>(`(() => {
    const f = document.querySelector('iframe[title*="Fleet Canvas"]');
    return Boolean(f && f.getBoundingClientRect().height >= 140);
  })()`, "Canvas iframe mount", 15_000);
  assert(iframeLoaded, "Canvas iframe did not mount");

  const sdkCheck = await page.eval<string>(`(async () => {
    const res = await fetch('/api/canvas/' + ${JSON.stringify(card!.cardUi!.canvas!.scopeId)} + '/1?theme=dark&channel=test');
    const html = await res.text();
    const entry = await fetch('/api/canvas/' + ${JSON.stringify(card!.cardUi!.canvas!.scopeId)} + '/1/entry.js');
    const js = await entry.text();
    const tabsRes = await fetch('/api/canvas-sdk/ui-sdk__react__tabs.js');
    return JSON.stringify({ docOk: res.ok && html.includes('importmap'), entryOk: entry.ok && js.includes('@ui-sdk/react/tabs'), tabsOk: tabsRes.ok });
  })()`);
  const parsedSdk = JSON.parse(sdkCheck) as { docOk: boolean; entryOk: boolean; tabsOk: boolean };
  assert(parsedSdk.docOk && parsedSdk.entryOk && parsedSdk.tabsOk, `Canvas SDK/module serving failed: ${sdkCheck}`);
  console.log("PASS: Sandboxed TSX Canvas with bundled @ui-sdk/react/tabs compiled and served cleanly.");

  await page.clickText("button", "staged");
  await page.waitFor<boolean>(`(async () => {
    const r = await fetch('/api/cards/' + ${JSON.stringify(card!.id)});
    const j = await r.json();
    return j.card?.cardUi?.uiState?.["$rollout"] === 'staged';
  })()`, "OpenUI reactive state persisted", 10_000);
  const noPinOnControl = await page.eval<boolean>(`!document.querySelector('input[aria-label="Annotation comment"]')`);
  assert(noPinOnControl, "Clicking interactive SegmentedControl should not trigger annotation composer");
  console.log("PASS: Interactive controls work natively while annotation is enabled by default.");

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

  await page.clickText("button", "Expand");
  await page.waitForSelector('div[role="dialog"]');
  await page.waitForText("Annotations (2)");
  await page.waitForText("To First Mate");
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

  await page.clickText('div[role="dialog"] button', "Revise in place");
  await page.waitForText("Sent feedback to First Mate.");

  const afterIterate = runtime.cards.get(card!.id);
  assert(afterIterate?.state === "held" && afterIterate.holder === "captain", `Iterate must keep card held for captain, got ${afterIterate?.state}/${afterIterate?.holder}`);
  const entries = runtime.cards.listEntries(card!.id);
  assert(entries.some((e) => e.text.includes("Tighten Phase 2 and document rollback switch") && e.text.includes("Include mobile viewport screenshot too")), "Batched annotation feedback not recorded in card entries");
  const wakeBatch = runtime.cards.dequeueWakes("firstmate");
  assert(wakeBatch && wakeBatch.notes.some((n) => n.includes("Tighten Phase 2") && n.includes("Include mobile viewport screenshot too") && n.includes("staged")), `First Mate wake missing batched annotations or state: ${JSON.stringify(wakeBatch)}`);
  console.log("PASS: Always-on multi-annotation iterate loop kept card open and woke First Mate with all pins + state.");

  const v2Res = await runAxi(["ui", "--card", card!.id, "--tsx", TSX_V2, "--summary", "Tightened Phase 2"]);
  assert(v2Res.status === 200 && v2Res.text.includes("v2"), `Updating canvas to v2 failed: ${v2Res.status} ${v2Res.text}`);
  await page.waitForText("v2");
  console.log("PASS: Live canvas revision v2 pushed via AXI and reflected in UI.");

  await page.clickText("button", "Close");
  await page.clickText("[data-fleet-openui] h3", "Rollout Metrics");
  await page.waitForSelector('input[aria-label="Annotation comment"]');
  await page.fill('input[aria-label="Annotation comment"]', "Ship canary first then staged");
  await page.clickText("button", "Add pin");
  await page.clickText('[data-section="Canvas Engine"]', "TSX + UI SDK");
  await page.waitForSelector('input[aria-label="Annotation comment"]');
  await page.fill('input[aria-label="Annotation comment"]', "Keep @ui-sdk/react tabs bundled locally");
  await page.clickText("button", "Add pin");
  await page.clickText("button", "Send 2 annotations");

  await page.waitFor<boolean>(`(async () => {
    const r = await fetch('/api/cards/' + ${JSON.stringify(card!.id)});
    const j = await r.json();
    return j.card?.holder === 'firstmate';
  })()`, "Sending batched annotations resolves captain hold as a decision", 10_000);
  const decisionEntries = runtime.cards.listEntries(card!.id);
  const decisionEntry = decisionEntries.find((e) => e.kind === "decision");
  assert(decisionEntry && decisionEntry.text.includes("Annotations (2)") && decisionEntry.text.includes("Ship canary first then staged") && decisionEntry.text.includes("Keep @ui-sdk/react tabs bundled locally"), `Decision entry missing batched annotations: ${JSON.stringify(decisionEntry)}`);
  console.log("PASS: Batched annotations sent together as a first-class decision resolved the captain hold.");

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
  const cardDetail = await runAxi(["card", claimed.id]);
  assert(cardDetail.status === 200 && cardDetail.text.includes("canvas v1 (tsx)") && cardDetail.text.includes("Build this"), `Mate card detail missing visual metadata: ${cardDetail.text}`);
  const escRes = await runAxi(["escalate", claimed.id]);
  assert(escRes.status === 200, `Mate escalate failed: ${escRes.status} ${escRes.text}`);
  const escalated = runtime.cards.get(claimed.id)!;
  assert(escalated.state === "held" && escalated.holder === "captain" && escalated.cardUi?.canvas?.version === 1 && escalated.cardUi.actions[0]?.label === "Build this", `Escalation dropped worker Canvas or actions: ${JSON.stringify(escalated.cardUi)}`);
  console.log("PASS: Worker ui -> handoff merge, Mate card visual visibility, and escalate passthrough verified.");

  assert(page.errors.length === 0, `Browser page errors: ${page.errors.join("; ")}`);
  console.log("ALL CANVAS REVIEW E2E CHECKS PASSED (0 page errors)!");
} finally {
  await page.close();
  server.stop(true);
  await runtime.stop();
  runtime.cards.close();
  rmSync(home, { recursive: true, force: true });
}
