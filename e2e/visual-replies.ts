import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import type { LiveStreamState } from "../src/harness/runtime.ts";
import type { GenerativeUiSpec } from "../src/board/types.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const dir = mkdtempSync(join(tmpdir(), "fleet-visual-proof-"));
const home = join(dir, "home");
process.env.HOME = dir;
process.env.FLEET_HOME = home;
new ConfigStore(home).update({ piAuthPath: join(home, "no-auth"), piTiersPath: join(home, "no-tiers") });

const question = "Walk through the visual proof.";
const emptyQuestion = "Return no final text.";
const visualOnlyQuestion = "Show the visual proof without final text.";
const visualOnlySpec = { title: "Visual-only delivery", blocks: [{ type: "metrics", items: [{ label: "Ready for review", value: "1" }] }] } satisfies GenerativeUiSpec;
const narration = ["First, inspect the release.", "Next, compare the patch.", "Hold release for review."];
const specs: GenerativeUiSpec[] = [
  {
    title: "Release summary",
    blocks: [
      { type: "metrics", items: [{ label: "Active", value: "4", tone: "good" }] },
      { type: "table", columns: ["Machine", "Slots"], rows: [["East", "4"], ["West", "2"]] },
      { type: "options", stateKey: "rollout", prompt: "Rollout pace", options: [{ id: "canary", label: "Canary", recommended: true }, { id: "full", label: "Full" }] },
    ],
  },
  {
    title: "Latency and patch",
    blocks: [
      { type: "chart", title: "Queue wait (minutes)", items: [{ label: "Build", value: 12 }, { label: "Review", value: 35 }] },
      { type: "diff", filename: "retry.ts", hunks: "@@ -1 +1 @@\n-retry();\n+if (failed) retry();" },
      { type: "code", language: "ts", title: "check.ts", code: "export const ok = true;" },
    ],
  },
];

const runtime = await createFleetInstance({
  fleetHome: home,
  peerDiscovery: false,
  startScheduler: false,
  beforeStart: (inst) =>
    installFauxE2eProviders(inst.router.models, {
      scenario: (text, round) => {
        if (text === emptyQuestion) return fauxAssistantMessage("   ");
        if (text === visualOnlyQuestion) return round === 0
          ? fauxAssistantMessage([fauxToolCall("bash", { command: `fleet ui --spec '${JSON.stringify(visualOnlySpec)}'` })], { stopReason: "toolUse" })
          : fauxAssistantMessage("   ");
        if (!text.includes(question)) return;
        const spec = specs[round];
        return spec
          ? fauxAssistantMessage([fauxText(narration[round]!), fauxToolCall("bash", { command: `fleet ui --spec '${JSON.stringify(spec)}'` })], { stopReason: "toolUse" })
          : fauxAssistantMessage(narration[2]!);
      },
    }),
});
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
const base = `http://127.0.0.1:${server.port}`;
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || chromium.executablePath() });

try {
  await runtime.start();
  const invalid = Bun.spawn(
    [join(runtime.configStore.shimsDir, "mate", "fleet"), "ui", "--spec", JSON.stringify({ blocks: [{ type: "diagram", nodes: ["a"], edges: [] }] })],
    { env: { PATH: process.env.PATH, FLEET_HOME: home, FLEET_API_URL: base }, stdout: "pipe" },
  );
  const rejected = await new Response(invalid.stdout).text();
  assert.notEqual(await invalid.exited, 0);
  assert(rejected.includes("blocks.0.type"));

  const page = await browser.newPage();
  const streams: LiveStreamState[] = [];
  const unsubscribe = runtime.bus.subscribe((e) => {
    if (e.type === "chat.stream") streams.push(e.data.stream as LiveStreamState);
  });
  await page.goto(base);
  await page.locator("textarea").first().waitFor();
  const msg = await runtime.sendChatMessage("firstmate", question);
  unsubscribe();

  const publicParts = (blocks: typeof msg.turnContent) => blocks?.filter((b) => b.type === "visual" || b.type === "text") ?? [];
  const labels = (blocks: typeof msg.turnContent) => publicParts(blocks).map((b) => (b.type === "text" ? b.text : b.payload.title));
  const order = [narration[0], "Release summary", narration[1], "Latency and patch", narration[2]];
  assert.deepEqual(labels(msg.turnContent), order);
  const saved = runtime.getChatHistory("firstmate").find((m) => m.id === msg.id)!;
  assert.deepEqual(saved.turnContent, msg.turnContent);
  for (const n of [2, 4]) assert(streams.some((s) => JSON.stringify(labels(s.turnContent)) === JSON.stringify(order.slice(0, n))));
  const live = streams.find((s) => labels(s.turnContent).length === 4 && s.partialText === narration[2]);
  assert(live, "stream should publish both complete visuals and final text");

  const fullBtn = page.getByRole("button", { name: "Full" });
  const patch = page.waitForResponse((r) => r.url().endsWith("/ui-state") && r.request().method() === "PATCH");
  await fullBtn.click();
  assert((await patch).ok());
  const state = runtime.getChatHistory("firstmate").find((m) => m.id === msg.id)?.ui?.uiState;
  assert.deepEqual(state, { [`${publicParts(saved.turnContent)[1]!.partId}/rollout`]: "full" });

  for (const width of [390, 1024]) {
    await page.setViewportSize({ width, height: 850 });
    await page.reload();
    await fullBtn.waitFor();
    const body = await page.locator("main").innerText();
    let pos = -1;
    for (const label of order) {
      pos = body.indexOf(label!, pos + 1);
      assert(pos >= 0, `missing or misplaced ${label}`);
    }
    assert(body.includes("Queue wait (minutes)") && body.includes("export const ok = true;"));
  }
  const input = page.locator("textarea[placeholder*='Message First Mate']");
  async function send(text: string) {
    await input.fill(text);
    const response = page.waitForResponse(r => r.url().endsWith("/api/chats/firstmate/messages") && r.request().method() === "POST");
    await input.press("Enter");
    const res = await response;
    assert(res.ok());
    return (await res.json()).message as typeof msg;
  }
  const visualOnly = await send(visualOnlyQuestion);
  assert.equal(visualOnly.role, "assistant");
  assert.deepEqual(labels(visualOnly.turnContent), [visualOnlySpec.title]);
  assert(!visualOnly.text.includes("not delivered"));
  const diagnostic = await send(emptyQuestion);
  assert.equal(diagnostic.role, "system");
  assert.equal(diagnostic.text, "Mate reply not delivered (no final text).");
  await page.reload();
  await page.getByText("Ready for review", { exact: true }).waitFor();
  await page.getByText(diagnostic.text, { exact: true }).waitFor();
  console.log("Visual replies proof passed:", dir);
} finally {
  await browser.close();
  server.stop(true);
  await runtime.stop();
}
