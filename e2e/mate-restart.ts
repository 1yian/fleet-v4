import assert from "node:assert/strict";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { serveFleet } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import type { ChatMessage } from "../src/harness/runtime.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

if (import.meta.main) {
  const home = process.env.FLEET_HOME!;
  new ConfigStore(home).update({ piAuthPath: join(home, "no-auth"), piTiersPath: join(home, "no-tiers") });
  await serveFleet(home, "127.0.0.1", Number(process.env.PROOF_PORT ?? 0), {
    restartGraceMs: Number(process.env.PROOF_GRACE),
    beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
      scenario(text, round) {
        if (text.includes("Use the captain's correction")) return fauxAssistantMessage("Verification resumed with the captain's correction.");
        if (text.includes("Check the host")) return round || text.includes("Continuing:") ? fauxAssistantMessage("Host verification finished.") : fauxAssistantMessage([fauxToolCall("bash", { command: `curl -fsS ${process.env.PROOF_GATE}` })], { stopReason: "toolUse" });
      },
    }),
  });
}

export async function verifyMateRestart(root: string) {
  let entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), chat = "";
  const gate = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() { entered.resolve(); await release.promise; return new Response("Verified"); } });
  const start = (graceMs = 600_000) => Bun.spawn([process.execPath, import.meta.path], { env: { ...process.env, HOME: root, FLEET_HOME: join(root, "restart-home"), PROOF_GATE: gate.url.href, PROOF_GRACE: String(graceMs) }, stdout: "pipe", stderr: "inherit" });
  let child = start(), timer: ReturnType<typeof setTimeout> | undefined;
  const ready = async () => {
    let out = "";
    const reader = child.stdout.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out += new TextDecoder().decode(value);
      const url = out.match(/Fleet running at (http:\/\/[^ ]+) /u)?.[1];
      if (url) return `${url}/api/chats/firstmate`;
    }
    throw new Error("Fleet exited before opening its chat endpoint");
  };
  const history = async () => ((await (await fetch(chat)).json()) as { messages: ChatMessage[] }).messages;
  const send = (text: string) => fetch(`${chat}/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
  const sequence = async () => {
    chat = await ready();
    const quiet = send("Check the host before deploy").then((r) => r.json()).catch(() => undefined);
    await entered.promise;
    child.kill("SIGTERM");
    assert.equal((await history()).at(-1)?.text, "Check the host before deploy");
    release.resolve();
    assert.equal(await child.exited, 0);
    assert.equal((await quiet)?.message.text, "Host verification finished.");
    entered = Promise.withResolvers<void>(); release = Promise.withResolvers<void>();
    child = start(75);
    chat = await ready();
    assert.equal((await history()).at(-1)?.text, "Host verification finished.");
    const forced = send("Check the host again").catch(() => undefined);
    await entered.promise;
    assert.equal((await (await send("Use the captain's correction")).json()).message.delivery, "steer");
    child.kill("SIGTERM");
    assert.equal(await child.exited, 0);
    await forced; release.resolve();
    child = start();
    chat = await ready();
    for (;;) {
      const messages = await history();
      assert(!messages.some((m) => m.text.includes("Mate reply not delivered")));
      if (messages.at(-1)?.text === "Verification resumed with the captain's correction." && !messages.some((m) => m.delivery === "steer")) {
        assert(messages.some((m) => m.role === "system" && m.text.includes("Tool work may be incomplete: $ curl") && m.text.includes("Continuing: Check the host again")));
        assert.equal(messages.filter((m) => m.role === "user" && m.text === "Use the captain's correction").length, 1);
        console.log("Mate restart proof passed: deploy drained the host command; forced restart delivered the interrupted turn and captain correction.");
        return;
      }
      await Bun.sleep(50);
    }
  };
  try { await Promise.race([sequence(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Mate restart proof timed out")), 45_000); })]); }
  finally { clearTimeout(timer); release.resolve(); child.kill("SIGKILL"); await child.exited; gate.stop(true); }
}
