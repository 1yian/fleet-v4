import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import type { ChatMessage } from "../src/harness/runtime.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { installReviewFixture } from "../test-support/reviewFixture.ts";

const root = mkdtempSync(join(tmpdir(), "fleet-handoff-upgrade-"));
const bin = join(root, "bin"), note = "Please sign in to the journal.";
installReviewFixture(bin);
process.env.PATH = `${bin}:${process.env.PATH}`;
process.env.REVIEW_HOME = root;

try {
  for (const representation of ["plain", "text block", "visual block", "attached UI", "prose only"] as const) {
    const home = join(root, representation);
    new ConfigStore(home).update({ piAuthPath: join(home, "auth.json"), piTiersPath: join(home, "tiers.json") });
    let cardId = "";
    const runtime = await createFleetInstance({ fleetHome: home, peerDiscovery: () => [], beforeStart(instance) {
      cardId = instance.cards.requestBrowserHandoff(note).id;
      const number = Number(cardId.slice(2)), program = `root = Col([handoff])\nhandoff = CardEmbed(${number})`;
      const message: ChatMessage = { id: "legacy-reply", mateId: "firstmate", role: "assistant", ts: 1, text: `Please take over browser for #${number}.` };
      const legacy: ChatMessage = representation === "plain" ? { ...message, text: `root = CardEmbed(" ${cardId.toUpperCase()} ")` }
        : representation === "text block" ? { ...message, turnContent: [{ type: "text", text: program }] }
        : representation === "visual block" ? { ...message, turnContent: [{ type: "visual", version: 1, turnId: "turn", partId: "part", seq: 1, kind: "visual", payload: { openui: program }, fallbackText: message.text }] }
        : representation === "attached UI" ? { ...message, ui: { openui: `root = CardEmbed("#${number}")` } }
        : message;
      const chats = join(home, "harness", "chats");
      mkdirSync(chats, { recursive: true });
      writeFileSync(join(chats, "firstmate.json"), JSON.stringify([legacy]));
    } });
    const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
    try {
      const chat = async () => {
        const response = await fetch(new URL("/api/chats/firstmate", server.url));
        assert.equal(response.status, 200);
        return ((await response.json()) as { messages: ChatMessage[] }).messages;
      };
      const before = await chat();
      assert.equal(before.length, representation === "prose only" ? 2 : 1, representation);
      assert.equal(before[0]?.id, "legacy-reply");
      const token = runtime.mintAxiToken({ role: "mate", mateId: "firstmate", captain: true });
      const retry = await fetch(new URL("/api/browser/handoff", server.url), {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ note }),
      });
      assert.equal(retry.status, 200);
      assert.deepEqual(await retry.json(), { cardId, note });
      assert.deepEqual(await chat(), before, `Retry changed the chat for ${representation}`);
    } finally {
      server.stop(true);
      await runtime.stop();
      runtime.cards.close();
    }
  }
  console.log("PASS: startup and retry preserve existing handoff embeds and project a missing embed");
} finally {
  rmSync(root, { recursive: true, force: true });
}
