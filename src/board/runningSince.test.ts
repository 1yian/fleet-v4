import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "./bus.ts";
import { CardStore } from "./store.ts";

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "fleet-running-since-"));
  mkdirSync(join(home, "board"));
  return home;
}

const queued = { mate: "firstmate", title: "Sidebar worker", body: "", state: "queued" } as const;

test("running elapsed time is anchored to the current claim, not lease renewals", () => {
  const home = fixture();
  const store = new CardStore(home, new EventBus());
  const now = spyOn(Date, "now").mockReturnValue(1_000);
  try {
    const { id } = store.create(queued);
    expect(store.claimCard(id)?.runningSince).toBe(1_000);
    now.mockReturnValue(2_000);
    expect(store.renewLease(id)).toBe(true);
    expect(store.get(id)).toMatchObject({ runningSince: 1_000, updatedAt: 2_000 });
    expect(store.queue(id)?.runningSince).toBeNull();
    expect(store.claimCard(id)?.runningSince).toBe(2_000);
  } finally {
    now.mockRestore();
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("legacy running cards recover the latest claim time from the event log", () => {
  const home = fixture();
  const bus = new EventBus();
  let store = new CardStore(home, bus);
  const now = spyOn(Date, "now").mockReturnValue(1_000);
  try {
    const { id } = store.create(queued);
    store.claimCard(id);
    store.queue(id);
    now.mockReturnValue(2_000);
    store.claimCard(id);
    now.mockReturnValue(3_000);
    store.renewLease(id);
    store.close();
    using db = new Database(join(home, "board", "fleet.db"));
    db.run("ALTER TABLE cards DROP COLUMN running_since");
    store = new CardStore(home, bus);
    expect(store.get(id)).toMatchObject({ runningSince: 2_000, updatedAt: 3_000 });
  } finally {
    now.mockRestore();
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});
