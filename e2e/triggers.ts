import { expectedCardLabel } from "./expectedCardLabel.ts";
import { chatCopyText } from "../src/harness/chatTranscript.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

export async function verifyTriggers(root: string) {
  const home = join(root, "trigger-home"), ready = join(root, "ready"), refFile = join(root, "origin-main-ref");
  const start = async () => {
    const runtime = await createFleetInstance({ fleetHome: home, pollIntervalMs: 50, minWakeGapMs: 5, wakeCoalesceMs: 5, peerDiscovery: () => [], beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
      scenario: (text) => {
        const notes = [...text.matchAll(/^- (Watch ready|Timer ready|Landing ready [^\n]+|Removed watch|Repo origin\/main moved)$/gmu)].map((m) => m[1]);
        if (notes.length) return fauxAssistantMessage(`Received: ${notes.join(", ")}`);
      },
    }) });
    const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
    const cli = async (...args: string[]) => {
      const proc = Bun.spawn([process.execPath, "src/cli.ts", "trigger", ...args], { env: { ...process.env, FLEET_HOME: home, FLEET_API_URL: server.url.href.replace(/\/$/u, ""), FLEET_AXI_TOKEN: runtime.getOperatorToken() }, stdout: "pipe", stderr: "inherit" });
      const output = await new Response(proc.stdout).text(); assert.equal(await proc.exited, 0, output); return output;
    };
    const received = (note: string) => runtime.getChatHistory("firstmate").some((m) => m.role === "assistant" && chatCopyText(m).startsWith("Received:") && chatCopyText(m).includes(note));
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
      const card = runtime.cards.create({ title: "Feature", body: "Feature", mate: "firstmate", project, state: "running" });
      const token = runtime.mintAxiToken({ role: "worker", mateId: "firstmate", cardId: card.id, epoch: card.epoch, convId: card.id });
      const report = await runtime.executeAxi(token, ["report", "--status", "merged", "--summary", "Landed", "--commit", "0123456789abcdef0123456789abcdef01234567"]);
      assert.equal(report.exitCode, 0, report.stdout); return expectedCardLabel(card.id);
    };
    const mismatch = await land("other"), match = await land("demo"); await app.expectWake(`Landing ready ${match}`);
    assert(!app.received(`Landing ready ${mismatch}`)); assert.match(await app.cli("show", event), /fires: 1/u);
    await Bun.sleep(2100); assert(!app.received("Timer ready")); assert(!app.received("Removed watch"));
    await app.cli("resume", timer); await app.expectWake("Timer ready");
    assert.match(await app.cli("show", timer), /state: fired/u); assert(!(await app.cli("ls")).includes(removed));

    const initialSha = "1111111111111111111111111111111111111111";
    const fleetMergeSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const externalSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    writeFileSync(refFile, `${initialSha}\trefs/heads/main\n`);
    const branchWatch = await add(`check:cat '${refFile}'`, "Repo origin/main moved", "--mode", "changed", "--every", "1s", "--repeat");
    for (const end = Date.now() + 5_000; Date.now() < end && app.runtime.cards.triggers.get(branchWatch).hash === null; ) await Bun.sleep(40);
    assert(app.runtime.cards.triggers.get(branchWatch).hash !== null, "Baseline hash for changed trigger was not recorded");
    const selfCard = app.runtime.cards.create({ title: "Self merge", body: "Self merge", mate: "firstmate", project: "fleet-v4", state: "running" });
    const selfTok = app.runtime.mintAxiToken({ role: "worker", mateId: "firstmate", cardId: selfCard.id, epoch: selfCard.epoch, convId: selfCard.id });
    const selfReport = await app.runtime.executeAxi(selfTok, ["report", "--status", "merged", "--summary", "Landed self merge", "--commit", fleetMergeSha]);
    assert.equal(selfReport.exitCode, 0, selfReport.stdout);
    writeFileSync(refFile, `${fleetMergeSha}\trefs/heads/main\n`);
    for (const end = Date.now() + 5_000; Date.now() < end && !app.runtime.cards.triggers.log(branchWatch, 5).some((l) => l.result === "self-merge"); ) await Bun.sleep(50);
    assert(app.runtime.cards.triggers.log(branchWatch, 5).some((l) => l.result === "self-merge"), "Expected self-merge suppression log entry");
    assert.equal(app.runtime.cards.triggers.get(branchWatch).fires, 0, "Self-merge must not fire changed ref trigger");
    await Bun.sleep(200);
    assert(!app.received("Repo origin/main moved"), "Self-merge must not wake First Mate");
    writeFileSync(refFile, `${externalSha}\trefs/heads/main\n`);
    await app.expectWake("Repo origin/main moved");
    assert.equal(app.runtime.cards.triggers.get(branchWatch).fires, 1, "External commit must still fire changed ref trigger");
    writeFileSync(refFile, `commit ${fleetMergeSha}: 4 failing checks\n`);
    for (const end = Date.now() + 5_000; Date.now() < end && app.runtime.cards.triggers.get(branchWatch).fires < 2; ) await Bun.sleep(50);
    assert.equal(app.runtime.cards.triggers.get(branchWatch).fires, 2, "Non-ref single-line output mentioning a Fleet commit must not be suppressed");
    writeFileSync(refFile, `${fleetMergeSha.slice(0, 8)} Fleet merge\n${externalSha.slice(0, 8)} External commit\n`);
    for (const end = Date.now() + 5_000; Date.now() < end && app.runtime.cards.triggers.get(branchWatch).fires < 3; ) await Bun.sleep(50);
    assert.equal(app.runtime.cards.triggers.get(branchWatch).fires, 3, "Multi-line non-ref output starting with a Fleet commit must not be suppressed");
    console.log("PASS: Persistent check, schedule, filtered merge wakes, and self-merge suppression verified; pause, resume and remove verified.");
  } finally { await app.stop(); }
}
