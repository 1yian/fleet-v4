import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

const TALL_HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>
*{box-sizing:border-box}
html,body{height:100%;margin:0;background:var(--bg-canvas);color:var(--text-primary);font:14px/1.5 system-ui,sans-serif}
main{max-width:850px;margin:auto;padding:clamp(12px,3vw,26px);display:grid;gap:14px}
h1{margin:0;font-size:clamp(22px,4vw,34px);line-height:1.12}
.box{border:1px solid var(--border-subtle);border-radius:12px;background:var(--bg-surface);padding:14px;display:grid;gap:10px}
.shot{width:100%;aspect-ratio:16/9;border-radius:8px;background:var(--bg-elevated)}
</style></head><body><main>
<h1>Tall Inline Canvas Stability Check</h1>
${Array.from({ length: 10 }, (_, i) => `<section class="box"><h2>Block ${i + 1}</h2><div class="shot"></div><p>Row ${i + 1} content.</p></section>`).join("")}
</main></body></html>`;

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

  await page.clickText("button", "Close");
  await page.waitForText("Send 2 annotations");
  await page.clickText("button", "Send 2 annotations");

  await page.waitFor<boolean>(`(async () => {
    const r = await fetch('/api/cards/' + ${JSON.stringify(card!.id)});
    const j = await r.json();
    return j.card?.holder === 'firstmate';
  })()`, "Sending batched annotations resolves captain hold as a decision", 10_000);
  const decisionEntries = runtime.cards.listEntries(card!.id);
  const decisionEntry = decisionEntries.find((e) => e.kind === "decision");
  assert(
    decisionEntry &&
      decisionEntry.text.includes("Annotations (2)") &&
      decisionEntry.text.includes("Tighten Phase 2 and document rollback switch") &&
      decisionEntry.text.includes("Include mobile viewport screenshot too") &&
      decisionEntry.text.includes("staged"),
    `Decision entry missing batched annotations or state: ${JSON.stringify(decisionEntry)}`,
  );
  console.log("PASS: Batched annotations sent together as a first-class decision resolved the captain hold with all pins + state.");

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

  const tallEmit = await runAxi([
    "emit",
    "--title", "Tall Canvas Stability Card",
    "--html", TALL_HTML,
    "--actions", JSON.stringify([{ id: "approve", label: "Approve", style: "primary", isDefault: true, effect: "approve" }]),
  ]);
  assert(tallEmit.status === 200, `Emit tall canvas card failed: ${tallEmit.status} ${tallEmit.text}`);
  const tallCard = runtime.cards.list().find((c) => c.title === "Tall Canvas Stability Card");
  assert(tallCard?.cardUi?.canvas, "Tall canvas card missing canvas metadata");

  const docCheck = await page.eval<string>(`(async () => {
    const scope = ${JSON.stringify(tallCard!.cardUi!.canvas!.scopeId)};
    const inlineHtml = await (await fetch('/api/canvas/' + scope + '/1?theme=dark&mode=inline&channel=chk')).text();
    const expandedHtml = await (await fetch('/api/canvas/' + scope + '/1?theme=dark&mode=expanded&channel=chk')).text();
    return JSON.stringify({
      inlineHasDarkAndInline: /<html[^>]*class="[^"]*\\bdark\\b[^"]*\\bfleet-inline\\b/u.test(inlineHtml),
      expandedHasDarkOnly: /<html[^>]*class="[^"]*\\bdark\\b/u.test(expandedHtml) && !/\\bfleet-inline\\b/u.test(expandedHtml.slice(0, 400)),
    });
  })()`);
  const parsedDocCheck = JSON.parse(docCheck) as { inlineHasDarkAndInline: boolean; expandedHasDarkOnly: boolean };
  assert(parsedDocCheck.inlineHasDarkAndInline && parsedDocCheck.expandedHasDarkOnly, `Canvas document initial theme/mode classes wrong: ${docCheck}`);

  for (const [vpLabel, vpW, vpH] of [["desktop 1440", 1440, 900], ["phone 390", 390, 844]] as const) {
    await page.setViewport(vpW, vpH, 2);
    await page.goto(baseUrl);
    await page.waitForText("Tall Canvas Stability Card");
    const settled = await page.waitFor<boolean>(`(() => {
      const f = document.querySelector('iframe[title*="' + ${JSON.stringify(tallCard!.cardUi!.canvas!.scopeId)} + '"]');
      return Boolean(f && f.getBoundingClientRect().height > 2800 && getComputedStyle(f).opacity === "1");
    })()`, `Tall inline canvas auto-size at ${vpLabel}`, 10_000);
    assert(settled, `Tall inline canvas failed to auto-size past 2800px at ${vpLabel}`);

    const stability = await page.eval<string>(`(async () => {
      const f = document.querySelector('iframe[title*="' + ${JSON.stringify(tallCard!.cardUi!.canvas!.scopeId)} + '"]');
      if (!f) return JSON.stringify({ ok: false });
      const ch = new URL(f.getAttribute('src') || '', location.href).searchParams.get('channel');
      const resizes = [];
      const onMsg = (ev) => { if (ev.data && ev.data.type === 'fleet:resize' && ev.data.channel === ch) resizes.push(ev.data.height); };
      window.addEventListener('message', onMsg);
      const h1 = Math.round(f.getBoundingClientRect().height);
      await new Promise((r) => setTimeout(r, 700));
      const h2 = Math.round(f.getBoundingClientRect().height);
      window.removeEventListener('message', onMsg);
      return JSON.stringify({
        ok: h1 === h2 && h1 > 2800 && resizes.length === 0 && f.getAttribute('scrolling') === 'no' && f.getAttribute('src')?.includes('mode=inline'),
        h1, h2, resizes, scrolling: f.getAttribute('scrolling'), src: f.getAttribute('src'),
      });
    })()`);
    assert(JSON.parse(stability).ok, `Tall inline canvas unstable or scrollable at ${vpLabel}: ${stability}`);
  }

  await page.setViewport(1440, 900, 2);
  const tallExpandClicked = await page.eval<boolean>(`(() => {
    const articles = Array.from(document.querySelectorAll('article'));
    const target = articles.find((a) => a.textContent?.includes('Tall Canvas Stability Card'));
    const btn = target && Array.from(target.querySelectorAll('button')).find((b) => b.textContent?.includes('Expand'));
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  assert(tallExpandClicked, "Could not click Expand on Tall Canvas Stability Card");
  await page.waitForSelector('div[role="dialog"] iframe[data-fleet-canvas-frame]');
  const modalIframeCheck = await page.eval<string>(`(() => {
    const f = document.querySelector('div[role="dialog"] iframe[data-fleet-canvas-frame]');
    if (!f) return JSON.stringify({ ok: false });
    const r = f.getBoundingClientRect();
    return JSON.stringify({
      ok: f.getAttribute('scrolling') === 'auto' && Boolean(f.getAttribute('src')?.includes('mode=expanded')) && r.height > 200 && r.height < 1200,
      scrolling: f.getAttribute('scrolling'), src: f.getAttribute('src'), height: Math.round(r.height),
    });
  })()`);
  assert(JSON.parse(modalIframeCheck).ok, `Expanded modal canvas iframe did not preserve scrolling mode: ${modalIframeCheck}`);
  await page.clickText('div[role="dialog"] button', "Close");
  console.log("PASS: Tall inline canvas auto-sizes stably past 2800px without scrollbars at 1440 & 390, and expanded view preserves scrolling.");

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

  const sampleWav = (() => {
    const rate = 8000, samples = rate;
    const buf = Buffer.alloc(44 + samples * 2);
    buf.write("RIFF", 0); buf.writeUInt32LE(36 + samples * 2, 4); buf.write("WAVE", 8);
    buf.write("fmt ", 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
    buf.write("data", 36); buf.writeUInt32LE(samples * 2, 40);
    return buf;
  })();
  const mediaAttDir = join(runtime.configStore.attachmentsDir, "media-demo");
  mkdirSync(mediaAttDir, { recursive: true });
  copyFileSync(join(import.meta.dir, "fixtures", "sample-clip.mp4"), join(mediaAttDir, "demo.mp4"));
  writeFileSync(join(mediaAttDir, "demo.wav"), sampleWav);

  const mediaOpenUi = `
root = Col([
  Title("Media Review Summary", "md"),
  Metrics([Metric("Clip length", "2.0 s", "16:10 H.264", "good"), Metric("Audio", "1.0 s WAV", "PCM", "neutral")], 2),
  Video("/api/attachments/media-demo/demo.mp4", "OpenUI video preview"),
  Card([Text("Long summary section to ensure OpenUI + Canvas stack cleanly in expanded view.", "sm", "secondary")], "Summary notes")
])
`;
  const mediaHtml = `<!doctype html><html><body><div style="display:grid;gap:14px">
    <section data-section="Canvas Video" style="display:grid;gap:8px">
      <h2 style="margin:0;font-size:15px">Canvas Demo Video</h2>
      <video id="demo-video" src="/api/attachments/media-demo/demo.mp4" controls playsinline preload="metadata" style="width:100%;border-radius:10px;background:#000"></video>
      <p style="margin:0;color:var(--text-secondary)">Caption below video for annotation check.</p>
    </section>
    <section data-section="Canvas Audio" style="display:grid;gap:8px">
      <h2 style="margin:0;font-size:15px">Canvas Demo Audio</h2>
      <audio id="demo-audio" src="/api/attachments/media-demo/demo.wav" controls preload="metadata" style="width:100%"></audio>
    </section>
  </div></body></html>`;

  const mediaEmit = await runAxi([
    "emit",
    "--title", "Media Playback Card",
    "--openui", mediaOpenUi,
    "--html", mediaHtml,
    "--actions", JSON.stringify([{ id: "approve", label: "Approve", style: "primary", isDefault: true, effect: "approve" }]),
  ]);
  assert(mediaEmit.status === 200, `Emit media card failed: ${mediaEmit.status} ${mediaEmit.text}`);
  const mediaCard = runtime.cards.list().find((c) => c.title === "Media Playback Card");
  assert(mediaCard?.cardUi?.canvas && mediaCard.cardUi.openui, "Media card missing openui or canvas");

  const headRes = await fetch(`${baseUrl}/api/attachments/media-demo/demo.mp4`, { method: "HEAD" });
  assert(headRes.ok && headRes.headers.get("content-type")?.includes("video/mp4") && headRes.headers.get("accept-ranges") === "bytes", `HEAD attachment check failed: ${headRes.status} ${headRes.headers.get("content-type")}`);
  const rangeRes = await fetch(`${baseUrl}/api/attachments/media-demo/demo.mp4`, { headers: { Range: "bytes=0-1023" } });
  assert(rangeRes.status === 206 && rangeRes.headers.get("content-range")?.startsWith("bytes 0-1023/"), `Range attachment check failed: ${rangeRes.status}`);

  const httpsProxyRes = await fetch(`${baseUrl}/api/canvas/${encodeURIComponent(mediaCard!.cardUi!.canvas!.scopeId)}/1?theme=dark&mode=inline`, {
    headers: { "X-Forwarded-Proto": "https", Host: "maverick.tail7d4c65.ts.net" },
  });
  const httpsCsp = httpsProxyRes.headers.get("content-security-policy") ?? "";
  const httpsHtml = await httpsProxyRes.text();
  assert(
    httpsCsp.includes("default-src https://maverick.tail7d4c65.ts.net") &&
      httpsCsp.includes("media-src https://maverick.tail7d4c65.ts.net") &&
      httpsHtml.includes("https://maverick.tail7d4c65.ts.net/api/canvas-sdk/react.js"),
    `Forwarded HTTPS origin not honored in Canvas CSP/importmap: csp=${httpsCsp}`,
  );
  console.log("PASS: Attachment HEAD/Range and forwarded HTTPS Canvas CSP/importmap verified.");

  await page.setViewport(1440, 900, 2);
  await page.goto(baseUrl);
  await page.waitForText("Media Playback Card");
  const mediaReady = await page.waitFor<boolean>(`(() => {
    const f = document.querySelector('iframe[title*="' + ${JSON.stringify(mediaCard!.cardUi!.canvas!.scopeId)} + '"]');
    const v = document.querySelector('[data-fleet-openui] video');
    return Boolean(f && f.getBoundingClientRect().height > 300 && v && v.readyState >= 1 && v.getBoundingClientRect().height > 100);
  })()`, "Media card inline OpenUI video + Canvas mount", 15_000);
  assert(mediaReady, "Media card inline OpenUI video or Canvas did not size properly");

  const openUiVideoCheck = await page.eval<string>(`(async () => {
    const v = document.querySelector('[data-fleet-openui] video');
    if (!v) return JSON.stringify({ ok: false });
    v.click();
    await new Promise((r) => setTimeout(r, 150));
    const pinAfterVideoClick = Boolean(document.querySelector('[data-fleet-pin-popover]'));
    const cap = v.parentElement?.querySelector('figcaption');
    cap?.click();
    await new Promise((r) => setTimeout(r, 150));
    const pinAfterCaptionClick = Boolean(document.querySelector('[data-fleet-pin-popover]'));
    document.querySelector('[data-fleet-pin-popover] button[aria-label="Cancel pin"]')?.click();
    return JSON.stringify({ ok: !pinAfterVideoClick && pinAfterCaptionClick, pinAfterVideoClick, pinAfterCaptionClick });
  })()`);
  assert(JSON.parse(openUiVideoCheck).ok, `OpenUI Video click/annotate check failed: ${openUiVideoCheck}`);

  const mediaExpandClicked = await page.eval<boolean>(`(() => {
    const articles = Array.from(document.querySelectorAll('article'));
    const target = articles.find((a) => a.textContent?.includes('Media Playback Card'));
    const btn = target && Array.from(target.querySelectorAll('button')).find((b) => b.textContent?.includes('Expand'));
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  assert(mediaExpandClicked, "Could not click Expand on Media Playback Card");
  await page.waitForSelector('div[role="dialog"] iframe[data-fleet-canvas-frame]');
  const expandedCombinedCheck = await page.waitFor<boolean>(`(() => {
    const openuiEl = document.querySelector('div[role="dialog"] [data-fleet-openui]');
    const f = document.querySelector('div[role="dialog"] iframe[data-fleet-canvas-frame]');
    if (!openuiEl || !f) return false;
    const or = openuiEl.getBoundingClientRect();
    const fr = f.getBoundingClientRect();
    return or.height > 200 && fr.height > 300 && f.hasAttribute('allowfullscreen');
  })()`, "Expanded combined OpenUI + Canvas iframe height > 300", 10_000);
  assert(expandedCombinedCheck, "Expanded combined OpenUI + Canvas iframe collapsed or missing allowfullscreen");
  await page.clickText('div[role="dialog"] button', "Close");
  console.log("PASS: OpenUI Video and combined OpenUI + Canvas media card render visibly both inline and expanded.");

  assert(page.errors.length === 0, `Browser page errors: ${page.errors.join("; ")}`);
  console.log("ALL CANVAS REVIEW E2E CHECKS PASSED (0 page errors)!");
} finally {
  await page.close();
  server.stop(true);
  await runtime.stop();
  runtime.cards.close();
  rmSync(home, { recursive: true, force: true });
}
