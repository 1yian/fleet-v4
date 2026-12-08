import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CardStore } from "./store.ts";
import { startFleetHttpServer } from "../server/http.ts";
import type { FleetRuntime } from "../harness/runtime.ts";
import { runAxi, type AxiBackend } from "../axi/engine.ts";
import { runOnHost } from "../runner/hosts.ts";
import { EventBus } from "./bus.ts";
let home: string, board: CardStore;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "fleet-triggers-"));
  mkdirSync(join(home, "board"));
  board = new CardStore(home, new EventBus());
});
afterEach(() => {
  board.close();
  rmSync(home, { recursive: true, force: true });
});
const tick = (now: number, exitCode = 0) =>
  board.triggers.tick(
    async () => ({ exitCode, stdout: "raw", stderr: "" }),
    () => "<redacted>",
    () => now,
  );
test("missed intervals coalesce, occurrence and wake survive reopen", async () => {
  const t = board.triggers.add("firstmate", { when: "every:1m", note: "ready", repeat: true }, 0);
  board.close();
  board = new CardStore(home, new EventBus());
  await tick(900000);
  await tick(900000);
  expect(board.triggers.get(t.id).fires).toBe(1);
  expect(board.nextWakeBatch("firstmate")?.notes).toEqual(["ready"]);
});
test("failed occurrence insert rolls back its wake and can be retried", async () => {
  const t = board.triggers.add("a", { when: "every:1s", note: "wake" }, 0);
  const db = new Database(board.dbPath);
  try {
    db.run("CREATE TRIGGER reject_log BEFORE INSERT ON trigger_log BEGIN SELECT RAISE(ABORT,'test crash'); END");
    await expect(tick(1000)).rejects.toThrow("test crash");
    expect(board.nextWakeBatch("a")).toBeNull();
    expect(board.triggers.get(t.id).state).toBe("active");
    db.run("DROP TRIGGER reject_log");
    await tick(1000);
    expect(board.nextWakeBatch("a")?.notes).toEqual(["wake"]);
  } finally {
    db.close();
  }
});
test("checks back off, scrub output and expire without waking", async () => {
  const t = board.triggers.add("a", { when: "check:false", every: "1s", until: "3s", note: "ready" }, 0);
  await tick(0, 127);
  expect(board.triggers.get(t.id).next).toBe(2000);
  expect(board.triggers.log(t.id)[0]?.["tail"]).toBe("<redacted>");
  await tick(3000);
  expect(board.triggers.get(t.id).state).toBe("expired");
  expect(board.nextWakeBatch("a")).toBeNull();
});
test("board event dispatch and cursor commit together, creates Keep/Pause FYI", async () => {
  const t = board.triggers.add("a", {
    when: "event:card.done project=p",
    do: "dispatch",
    project: "p",
    note: "follow up",
    body: "Review {{event.card.id}}",
    repeat: true,
  });
  expect(board.listInbox()).toEqual([]);
  expect(board.list({ holder: "a" })[0]?.cardUi?.actions.map((a) => a.label)).toEqual(["Keep", "Pause"]);
  const c = board.create({ mate: "a", project: "p", title: "source", body: "" });
  board.closeCard(c.id, "done", "a");
  board.close();
  board = new CardStore(home, new EventBus());
  await tick(Date.now());
  await tick(Date.now());
  expect(board.triggers.get(t.id).fires).toBe(1);
  expect(board.list().filter((x) => x.body === `Review ${c.id}`)).toHaveLength(1);
});
test("captain mutation route rejects non-operator credentials; edits preserve identity", async () => {
  const runtime = {
    cards: board,
    configStore: { get: () => ({ lanes: [] }) },
    getOperatorToken: () => "test-only",
    diagnostics: { setServerAddress() {} },
    scrubber: { scrubText: (s: string) => s },
  } as unknown as FleetRuntime;
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  const post = (id: string, payload: unknown, authorization = "Bearer test-only") =>
    fetch(new URL(`/api/triggers/${id}`, server.url), {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  const spec = { when: "every:1m", note: "remind" };
  try {
    expect((await post("new", { op: "add", owner: "firstmate", spec }, "Bearer worker")).status).toBe(403);
    const r = await post("new", { op: "add", owner: "firstmate", spec });
    expect(r.status).toBe(200);
    const t = (await r.json()) as { id: string };
    expect((await post(t.id, { op: "edit", spec: { ...spec, note: "updated" } })).status).toBe(200);
    expect(board.triggers.get(t.id).spec.note).toBe("updated");
  } finally {
    await server.stop(true);
  }
});
test("worker AXI cannot reach trigger backend", async () => {
  const result = await runAxi(
    { role: "worker", convId: "cv", cardId: "c-1", epoch: 1, mateId: "a" },
    {} as AxiBackend,
    ["trigger", "add"],
  );
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).toContain("unknown command");
});
test("local check has clean environment and enforces process-tree timeout", async () => {
  process.env.FLEET_TRIGGER_TEST_SENTINEL = "yes";
  try {
    const r = await runOnHost(undefined, 'test -z "$FLEET_TRIGGER_TEST_SENTINEL" && test "$PWD" = "$HOME"', {
      isolatedCheck: true,
    });
    expect(r.ok).toBe(true);
  } finally {
    delete process.env.FLEET_TRIGGER_TEST_SENTINEL;
  }
  const timeout = await runOnHost(undefined, "sleep 20 & wait", { isolatedCheck: true, timeoutMs: 100 });
  expect(timeout.ok).toBe(false);
  expect(timeout.durationMs).toBeLessThan(4000);
});
test("pause invalidates an in-flight check", async () => {
  const t = board.triggers.add("a", { when: "check:true", note: "ready" }, 0);
  const p = board.triggers.tick(
    async () => {
      board.triggers.manage(t.id, "pause", "a");
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    (s) => s,
    () => 1,
  );
  await p;
  expect(board.triggers.log(t.id)).toEqual([]);
  expect(board.nextWakeBatch("a")).toBeNull();
});
test("changed mode persists baseline across restart and cron uses configured zone", async () => {
  const now = Date.UTC(2026, 0, 1);
  const t = board.triggers.add("a", { when: "cron:0 9 * * *", timezone: "America/New_York", note: "morning" }, now);
  expect(t.next).toBe(now + 14 * 3600000);
  const watch = board.triggers.add("a", { when: "check:print", mode: "changed", every: "1s", note: "different" }, now);
  await tick(now);
  expect(board.triggers.get(watch.id).fires).toBe(0);
  board.close();
  board = new CardStore(home, new EventBus());
  await board.triggers.tick(
    async () => ({ stdout: "new", stderr: "", exitCode: 0 }),
    (s) => s,
    () => now + 1000,
  );
  expect(board.triggers.get(watch.id).state).toBe("fired");
});
test("linking a held card suppresses an already queued stale chase at delivery", () => {
  const card = board.create({ mate: "a", holder: "a", state: "held", createdBy: "a", title: "wait", body: "" });
  expect(board.enqueueStaleChases({ baseMs: 1, now: Date.now() + 1000 })).toBe(2);
  board.triggers.add("a", { when: "every:1h", note: "ready", link: [card.id] });
  expect(board.nextWakeBatch("a")).toBeNull();
});
test("links suppress stale chase only until first fire; owners isolated", async () => {
  const c = board.create({ mate: "a", holder: "a", state: "held", createdBy: "a", title: "wait", body: "" });
  const now = Date.now();
  const t = board.triggers.add("a", { when: "every:1m", note: "ready", link: [c.id], repeat: true }, now);
  expect(() => board.triggers.manage(t.id, "pause", "b")).toThrow();
  expect(board.triggers.list("b")).toEqual([]);
  const chase = () => board.enqueueStaleChases({ baseMs: 1, now: now + 10000 });
  expect(chase()).toBe(0);
  await tick(now + 60000);
  expect(chase()).toBe(2);
});
