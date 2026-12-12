import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

export async function verifyTriggers(root: string) {
  const home = join(root, "trigger-home"), ready = join(root, "ready");
  const start = async () => {
    const runtime = await createFleetInstance({ fleetHome: home, pollIntervalMs: 50, minWakeGapMs: 5, wakeCoalesceMs: 5, peerDiscovery: () => [], beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
      scenario: (text) => {
        const notes = [...text.matchAll(/^- (Watch ready|Timer ready|Landing ready [^\n]+|Removed watch)$/gmu)].map((m) => m[1]);
        if (notes.length) return fauxAssistantMessage(`Received: ${notes.join(", ")}`);
      },
    }) });
    const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
    const cli = async (...args: string[]) => {
      const proc = Bun.spawn([process.execPath, "src/cli.ts", "trigger", ...args], { env: { ...process.env, FLEET_HOME: home, FLEET_API_URL: server.url.href.replace(/\/$/u, ""), FLEET_AXI_TOKEN: runtime.getOperatorToken() }, stdout: "pipe", stderr: "inherit" });
      const output = await new Response(proc.stdout).text(); assert.equal(await proc.exited, 0, output); return output;
    };
    const received = (note: string) => runtime.getChatHistory("firstmate").some((m) => m.role === "assistant" && m.text.startsWith("Received:") && m.text.includes(note));
    const expectWake = async (note: string) => {
      for (const end = Date.now() + 15000; Date.now() < end; ) { if (received(note)) return; await Bun.sleep(30); }
      assert.fail(`Mate did not acknowledge ${note}`);
    };
    return { runtime, cli, server, received, expectWake, stop: async () => { await runtime.stopAtQuietPoint(); server.stop(true); runtime.cards.close(); } };
  };
  let app = await start();
  const add = async (when: string, note: string, ...flags: string[]) => {
    const output = await app.cli("add", "--when", when, "--note", note, ...flags);
    const id = output.match(/\bt-[\da-f]{8}\b/u)?.[0]; assert(id, output); return id;
  };
  try {
    await add(`check:test -f '${ready}'`, "Watch ready", "--every", "1s");
    const timer = await add("every:2s", "Timer ready", "--repeat", "--max-fires", "1");
    await app.cli("pause", timer);
    const removed = await add(`check:test -f '${ready}'`, "Removed watch", "--every", "1s"); await app.cli("rm", removed);
    const event = await add("event:merge.landed project=demo", "Landing ready {{event.card.id}}");
    await app.stop(); writeFileSync(ready, "ready"); app = await start();
    await app.expectWake("Watch ready");
    const land = async (project: string) => {
      const { runtime } = app;
      const candidate = runtime.cards.create({ title: "Feature", body: "Feature", mate: "firstmate", project, state: "running" });
      runtime.cards.recordWorkerReport(candidate.id, candidate.epoch, { status: "ready-to-merge", summary: "Feature verified" });
      runtime.cards.returnWorker(candidate.id, "firstmate", "Land the feature", { approve: true });
      const card = runtime.cards.claimCard(candidate.id)!;
      const token = runtime.mintAxiToken({ role: "worker", mateId: "firstmate", cardId: card.id, epoch: card.epoch, convId: card.id });
      const report = await runtime.executeAxi(token, ["report", "--status", "merged", "--summary", "Landed", "--commit", "0123456789abcdef0123456789abcdef01234567"]);
      assert.equal(report.exitCode, 0, report.stdout); return card.id;
    };
    const mismatch = await land("other"), match = await land("demo"); await app.expectWake(`Landing ready ${match}`);
    assert(!app.received(`Landing ready ${mismatch}`)); assert.match(await app.cli("show", event), /fires: 1/u);
    await Bun.sleep(2100); assert(!app.received("Timer ready")); assert(!app.received("Removed watch"));
    await app.cli("resume", timer); await app.expectWake("Timer ready");
    assert.match(await app.cli("show", timer), /state: fired/u); assert(!(await app.cli("ls")).includes(removed));
    console.log("PASS: Persistent check, schedule and filtered merge wakes reached the mate; pause, resume and remove verified.");
  } finally { await app.stop(); }
}
