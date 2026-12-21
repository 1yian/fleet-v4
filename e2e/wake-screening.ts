import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-wake-screening-"));
new ConfigStore(home).update({ piAuthPath: join(home, "no-auth"), piTiersPath: join(home, "no-tiers") });
const screening = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
const next = async <T>(promise: Promise<T>, label: string) => {
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => deadline.reject(Error(`Timed out waiting for ${label}`)), 5_000);
  try { return await Promise.race([promise, deadline.promise]); } finally { clearTimeout(timer); }
};
const runtime = await createFleetInstance({
  fleetHome: home, peerDiscovery: () => [], pollIntervalMs: 20, minWakeGapMs: 0, wakeCoalesceMs: 0, dreamEveryNTurns: 0, dreamEveryNCards: 0,
  beforeStart(inst) {
    inst.router.applyTiers({ orchestrator: { chain: ["google-vertex/gemini-4-neon:medium"] } });
    installFauxE2eProviders(inst.router.models, {
      screenGate: async () => { screening.resolve(); await release.promise; },
      scenario: (text) => fauxAssistantMessage(`Handled: ${text.slice(-30)}`),
    });
  },
});
try {
  await runtime.runDiagnostics();
  const ignored = Promise.withResolvers<void>();
  runtime.bus.subscribe((e) => { if (e.type === "wake.screened_ignored") ignored.resolve(); });
  runtime.cards.presence.update({ action: "afk" });
  runtime.cards.enqueueSystemWake("firstmate", "test.note", "Routine noise from a worker");
  await next(screening.promise, "wake screening to start");
  const reply = await next(runtime.sendChatMessage("firstmate", "Captain asks while screening"), "captain reply during pending screening");
  assert.equal(runtime.cards.presence.current.mode, "active");
  assert.match(reply.text, /Handled: /u);
  release.resolve();
  await next(ignored.promise, "screened wake to be ignored after the captain turn");
  console.log("PASS: Captain chat ran while wake screening was pending; the screened wake was then ignored.");
} finally {
  release.resolve();
  await runtime.stopAtQuietPoint();
  runtime.cards.close();
  rmSync(home, { recursive: true, force: true });
}
