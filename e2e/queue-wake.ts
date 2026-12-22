import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFleetInstance } from "../src/lifecycle.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-queue-"));
const boot = () => createFleetInstance({ fleetHome: home, startScheduler: false, pollIntervalMs: 100, wakeCoalesceMs: 0, peerDiscovery: () => [], beforeStart: rt => installFauxE2eProviders(rt.router.models) });
let runtime = await boot();
const db = new Database(runtime.cards.dbPath);
try {
  const create = (title: string, needs: string[] = []) => runtime.cards.create({ mate: "firstmate", project: "demo", title, body: title, host: "offline", needs });
  const first = create("offline machine"), blocked = create("intentionally waiting", [first.id]);
  const age = (id: string) => db.query("UPDATE cards SET queued_since = ? WHERE id = ?").run(Date.now() - 65_000, id);
  age(first.id); age(blocked.id);
  runtime.cards.addEntry(first.id, { by: "captain", kind: "reply", text: "Any progress?" });
  const second = create("not old enough");
  for (const card of [first, second]) {
    const wake = Promise.withResolvers<void>();
    const unsubscribe = runtime.bus.subscribe(e => { if (e.type === "worker.queued" && e.data.cardId === card.id) wake.resolve(); });
    await runtime.start();
    const timer = setTimeout(() => wake.reject(Error("Missed stuck queue wake")), 5_000);
    await wake.promise;
    clearTimeout(timer); unsubscribe();
    const batch = runtime.cards.dequeueWakes("firstmate");
    assert(batch?.terminal);
    assert.match(batch.notes.join("\n"), /queued for 6\ds after scheduling retry\. Host: offline/u);
    runtime.cards.ackWakes("firstmate", batch.batchId);
    assert.equal(runtime.cards.get(card.id)?.attempts, 0);
    assert.equal(runtime.cards.get(blocked.id)?.state, "waiting");
    await runtime.stop(); runtime.cards.close();
    if (card === first) { age(second.id); runtime = await boot(); }
  }
  assert.deepEqual(db.query("SELECT card_id FROM events WHERE type = 'worker.queued' ORDER BY seq").all(), [{ card_id: first.id }, { card_id: second.id }]);
  console.log("PASS: Overdue queue wakes once across restart, preserves age after a reply, excludes fresh and blocked cards.");
} finally { await runtime.stop(); runtime.cards.close(); db.close(); rmSync(home, { recursive: true, force: true }); }
