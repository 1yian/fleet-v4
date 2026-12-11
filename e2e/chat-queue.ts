import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { CdpPage } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const shots = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
const baseline = process.argv.includes("--baseline");
const home = mkdtempSync(join(tmpdir(), "fleet-chat-queue-"));
type GateSignal = ReturnType<typeof Promise.withResolvers<void>>;
const gates = new Map<string, { entered: GateSignal; release: GateSignal }>();
const gateServer = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 45, async fetch(req) {
  const name = new URL(req.url).pathname.slice(1), gate = gates.get(name);
  if (!gate) return new Response(null, { status: 404 });
  gate.entered.resolve();
  await gate.release.promise;
  return new Response(`Released ${name}`);
} });
const pause = (gate: string) => fauxAssistantMessage([fauxToolCall("bash", { command: `curl -fsS ${gateServer.url.href}${gate}` })], { stopReason: "toolUse" });
const composer = 'main textarea[placeholder*="Message First Mate"]';
const queuedNotes = ["Include the API status", "Include the iOS status", "Include the Android status"];
const priorReply = "Initial status check complete.";
const waitForGate = (gate: string) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  gates.set(gate, { entered, release });
  const wait = async () => {
    const timeout = setTimeout(() => entered.reject(new Error(`Timed out waiting for ${gate}`)), 15_000);
    try { await entered.promise; } finally { clearTimeout(timeout); }
  };
  return { wait, release: release.resolve };
};

try {
  new ConfigStore(home).update({ piAuthPath: join(home, "no-auth"), piTiersPath: join(home, "no-tiers") });
  const runtime = await createFleetInstance({ fleetHome: home, peerDiscovery: () => [],
    beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
      scenario(text, round, { messages }) {
        if (text.startsWith("Check initial status for ")) {
          return round === 0 ? pause(text.slice("Check initial status for ".length)) : fauxAssistantMessage(priorReply);
        }
        if (!queuedNotes.includes(text)) return;
        const lastUser = messages.findLastIndex((message) => message.role === "user");
        const boundary = messages.slice(0, lastUser).findLastIndex((message) => message.role === "assistant");
        const received = messages.slice(boundary + 1).flatMap((message) => message.role !== "user" ? [] : typeof message.content === "string" ? [message.content] : message.content.flatMap((block) => block.type === "text" ? [block.text] : []));
        if (round === 0 && received.includes(queuedNotes[0]!)) return pause("batch");
        return fauxAssistantMessage(`Status checked: ${received.map((note) => note.replace(/^Include the (.+) status$/u, "$1")).join(", ")}.`);
      },
    }),
  });
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  const url = `http://127.0.0.1:${server.port}`;
  let page: CdpPage | undefined;
  try {
    page = await CdpPage.launch({ userDataDir: join(home, "chrome"), captureShots: Boolean(shots) });
    const send = async (text: string) => {
      await page!.fill(composer, text);
      await page!.clickSelector('button[aria-label="Send message"]:not(:disabled)');
    };
    for (const [viewport, width, height] of [["desktop", 1440, 900], ["phone", 390, 844]] as const) {
      for (const mode of ["steer", "followUp"] as const) {
        const key = `${viewport}-${mode}`, busyName = `busy-${key}`;
        const first = `Check initial status for ${busyName}`;
        const busy = waitForGate(busyName), batch = waitForGate("batch");
        const pendingLabel = mode === "steer" ? "Steering · delivered at next step" : "Queued · after this turn";
        const pendingCount = `([...document.querySelectorAll('main small')].filter(el => el.textContent.includes(${JSON.stringify(pendingLabel)})).length)`;
        const expected = baseline ? 2 : 0;
        const reply = baseline ? "Status checked: Android." : "Status checked: API, iOS, Android.";
        const timeline = `(() => {
          const rows = Array.from(document.querySelectorAll('main .fleet-user-message, main .fleet-prose'), el => el.textContent.trim());
          const start = rows.indexOf(${JSON.stringify(first)});
          return start < 0 ? [] : rows.slice(start);
        })()`;
        await page.setViewport(width, height, shots ? 2 : 1);
        await page.goto(url);
        await send(first);
        await busy.wait();
        for (const [i, note] of queuedNotes.entries()) {
          if (mode === "steer") await send(note);
          else {
            const res = await fetch(`${url}/api/chats/firstmate/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: note, whenBusy: mode }) });
            assert.equal(res.status, 200);
          }
          await page.waitFor(`${pendingCount} === ${i + 1}`, `${i + 1} messages visibly queued`);
        }
        await page.waitFor(`(() => {
          const composer = document.querySelector('main form').getBoundingClientRect();
          return [...document.querySelectorAll('main small')].filter(el => el.textContent.includes(${JSON.stringify(pendingLabel)})).every(el => el.getBoundingClientRect().bottom <= composer.top + 1);
        })()`, `${key}: pending messages are above the composer`);
        if (shots) await page.screenshot(join(shots, `${key}-queued.png`));

        busy.release();
        await batch.wait();
        await page.waitFor(`${pendingCount} === ${expected}`, `${key}: ${expected} pending after the first opening`);
        console.log(`${key}: ${3 - expected} delivered, ${expected} still queued at the first opening`);
        if (shots) await page.screenshot(join(shots, `${key}-first-opening.png`));
        batch.release();
        const settled = `!document.querySelector('button[aria-label="Stop"]') && (${pendingCount} === 0)`;
        await page.waitFor(`${timeline}.includes(${JSON.stringify(reply)})`, `${key}: reply ${reply}`);
        await page.waitFor(settled, `${key}: chat settled`);
        if (shots) await page.screenshot(join(shots, `${key}-reply.png`));
        if (!baseline) {
          const expectedOrder = [first, ...(mode === "followUp" ? [priorReply] : []), ...queuedNotes, reply];
          const order = `${timeline}.filter(text => text.startsWith('Status checked: ') || ${JSON.stringify([first, priorReply, ...queuedNotes])}.includes(text))`;
          for (const stage of ["delivered", "reloaded"]) {
            if (stage === "reloaded") { await page.reload(); await page.waitFor(`${timeline}.includes(${JSON.stringify(reply)})`, `${key}: reloaded reply`); }
            assert.deepEqual(await page.eval(order), expectedOrder, `${key}: separate captain messages and one ordered reply (${stage})`);
          }
        }
      }
    }
    assert.deepEqual(page.errors, []);
  } finally {
    for (const gate of gates.values()) gate.release.resolve();
    await page?.close();
    server.stop(true);
    await runtime.stop();
    runtime.cards.close();
  }
} finally {
  gateServer.stop(true);
  rmSync(home, { recursive: true, force: true });
}
