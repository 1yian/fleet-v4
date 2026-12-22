import assert from "node:assert/strict";
import { existsSync, mkdirSync, statSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createFleetInstance } from "../src/lifecycle.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { createGitFixture } from "../test-support/gitFixture.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const fixture = createGitFixture(), home = fixture.root, reserve = join(home, ".fleet-emergency-reserve");
const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
const gate = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() { started.resolve(); await release.promise; return new Response("released"); } });
async function boot(freeGiB: number) {
  const rt = await createFleetInstance({ fleetHome: home, startScheduler: false, pollIntervalMs: 100, peerDiscovery: () => [] });
  rt.availableDiskBytes = () => freeGiB * 1024 ** 3;
  installFauxE2eProviders(rt.router.models, { scenario(user, round) {
    if (!user.includes("Pressure check") || user.startsWith("Fleet inbox")) return fauxAssistantMessage("Noted.");
    return fauxAssistantMessage([fauxToolCall("bash", { command: round ? 'fleet-worker report --status done --summary "Survived storage full"' : `curl -fsS ${gate.url.href}` })], { stopReason: "toolUse" });
  } });
  const server = startFleetHttpServer(rt, { host: "127.0.0.1", port: 0 });
  return { rt, server, async close() { server.stop(true); await rt.stop(); rt.cards.close(); } };
}
let app = await boot(25);
const timer = setTimeout(() => { throw Error("Disk pressure scenario did not settle"); }, 45_000);
try {
  const { rt } = app, local = rt.configStore.getLocalHost();
  const path = join(home, "demo"), managed = rt.configStore.managedRepoPath("managed", local.id);
  for (const [id, dir] of [["demo", path], ["managed", managed]] as const) {
    mkdirSync(dir, { recursive: true }); fixture.init(dir);
    writeFileSync(join(dir, ".gitignore"), "artifacts\n"); fixture.git(dir, "add", "."); fixture.git(dir, "commit", "-m", "init");
    rt.configStore.upsertRepo({ id, name: id, source: dir, path: dir, hostId: local.id, pinMachine: true, cloneHostId: local.id, baseBranch: "main", cowPaths: [], startupScript: "" });
  }
  await rt.start();
  assert(statSync(reserve).blocks * 512 >= 16 * 1024 ** 2);
  const folder = join(home, "workspaces", "managed");
  mkdirSync(folder);
  for (const n of [1, 2, 3]) {
    const id = `c-${n}`, worktreePath = join(folder, id);
    fixture.worktree(managed, worktreePath, id);
    if (n === 2) writeFileSync(join(worktreePath, "artifacts"), "do not remove");
    if (n === 3) continue;
    rt.cards.create({ id, mate: "firstmate", title: id, body: id, project: "managed", state: "done", branchName: id, worktreePath, host: local.id });
  }
  rt.cards["db"].run("UPDATE cards SET updated_at = 1 WHERE state = 'done'");
  const slot = join(home, "dependency-slots", "0");
  mkdirSync(join(slot, "node_modules"), { recursive: true }); writeFileSync(join(slot, "stamp"), "");
  await app.close();
  app = await boot(9);
  const queued = app.rt.cards.create({ mate: "firstmate", title: "Pressure check", body: "Pressure check", project: "demo" });
  const reclaimed = Promise.withResolvers<void>();
  const watcher = watch(folder, () => { if (!existsSync(join(folder, "c-1"))) reclaimed.resolve(); });
  await app.rt.start();
  await reclaimed.promise; watcher.close();
  assert.equal(app.rt.readiness().storage.level, "paused");
  assert.equal(app.rt.cards.get(queued.id)?.attempts, 0);
  await app.close();
  assert(!existsSync(slot)); assert(!existsSync(join(folder, "c-1")));
  assert(existsSync(join(folder, "c-2", "artifacts"))); assert(existsSync(join(folder, "c-3")));
  app = await boot(15); await app.rt.start();
  assert.equal(app.rt.cards.get(queued.id)?.attempts, 0);
  await app.close();
  app = await boot(21); await app.rt.start();
  await started.promise;
  const db = app.rt.cards["db"];
  db.run(`PRAGMA max_page_count=2048; CREATE TABLE volume (data BLOB); CREATE TRIGGER exhaust AFTER UPDATE OF lease_until ON cards WHEN NEW.state = 'running' BEGIN INSERT INTO volume VALUES (zeroblob(16777216)); END;`);
  const survived = Promise.withResolvers<void>();
  const unsubscribe = app.rt.bus.subscribe(e => {
    if (e.type === "worker.error" && String(e.data.reason).includes("database or disk is full")) db.run("DROP TRIGGER IF EXISTS exhaust");
    if (e.type === "card.held" && e.data.cardId === queued.id) survived.resolve();
  });
  release.resolve(); await survived.promise; unsubscribe();
  assert(!existsSync(reserve));
  assert(app.rt.cards.listEntries(queued.id).some(e => e.text === "Survived storage full"));
  assert.equal(app.rt.cards.get(queued.id)?.attempts, 1);
  assert((await fetch(new URL("/api/ready", app.server.url))).ok);
  console.log("PASS: disk pause persisted at 9/15 GiB, resumed at 21, protected ignored evidence and unknown trees, released allocated reserve on real SQLITE_FULL during worker renewal, finished in one attempt.");
} finally { clearTimeout(timer); release.resolve(); gate.stop(true); await app.close(); fixture.close(); }
