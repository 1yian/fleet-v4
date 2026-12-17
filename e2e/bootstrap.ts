import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Route } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { runHostCheck } from "../src/runner/hosts.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { findChromeBinary } from "./cdp.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-bootstrap-"));
const runtime = await createFleetInstance({ fleetHome: home, startScheduler: false, peerDiscovery: () => [] });
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
const url = `http://127.0.0.1:${server.port}`;
const watch = () => runHostCheck(runtime.configStore.getLocalHost(), `curl --fail --silent --show-error -o /dev/null ${url}/api/bootstrap`, 15_000);
try {
  const mate = "firstmate";
  const archived = runtime.cards.create({ mate, title: "Checkout launch", body: "Launch notes\nOriginal release brief", state: "done", cardUi: { uiState: {}, openui: 'root = Col([Markdown("Rollout complete"), Markdown("Original details")])' } });
  const decision = runtime.cards.create({ mate, title: "Pick a region", state: "held", holder: "captain", body: "Instant decision body" });
  runtime.getChatHistory(mate).push({ id: "release", mateId: mate, role: "assistant", ts: Date.now(), text: `root = Col([CardEmbed("${archived.id}"), CardEmbed("${decision.id}")])` });
  const raw = await (await fetch(`${url}/api/bootstrap`)).text();
  assert.equal(raw.match(/"body":"Instant decision body"/gu)?.length, 1);
  assert.doesNotMatch(raw, /Original release brief|"recentEvents"|"diagnostics"|"accounts":/u);
  assert((await watch()).ok);
  const browser = await chromium.launch({ executablePath: findChromeBinary(), args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(12_000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const summary = `**/api/cards/${archived.id}/summary`;
    const pause = async (pattern: string) => {
      let capture!: (route: Route) => void;
      const route = new Promise<Route>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`No request for ${pattern}`)), 15_000);
        capture = (request) => { clearTimeout(timeout); resolve(request); };
      });
      await page.route(pattern, capture, { times: 1 });
      return { route };
    };
    const diagnostics = await pause("**/api/diagnostics");
    await page.goto(url);
    const stub = page.getByRole("article", { name: archived.title });
    await stub.getByText("Rollout complete", { exact: true }).waitFor();
    await (await diagnostics.route).continue();
    await page.route(summary, (route) => route.fulfill({ status: 503 }), { times: 1 });
    await stub.getByRole("button", { name: "Open" }).click();
    const modal = page.getByRole("dialog", { name: archived.title });
    await modal.getByRole("button", { name: "Try again" }).click();
    await modal.getByText("Original details").waitFor();
    await modal.getByRole("button", { name: "Close" }).click();

    const pending = await pause(summary);
    await stub.getByRole("button", { name: "Open" }).click();
    const load = await pending.route, oldDetail = await load.fetch();
    const refresh = await pause("**/api/bootstrap");
    runtime.bus.publish("config.updated", { kind: "repo" });
    const board = await refresh.route, oldBoard = await board.fetch();
    runtime.cards.updateCard(archived.id, { cardUi: { openui: 'root = Col([Markdown("Rollout verified"), Markdown("Updated details")])' } });
    await modal.getByText("Updated details").waitFor();
    await load.fulfill({ response: oldDetail });
    const applied = page.waitForRequest("**/api/diagnostics");
    await board.fulfill({ response: oldBoard });
    await applied;
    await modal.getByText("Updated details").waitFor();
    await modal.getByRole("button", { name: "Close" }).click();
    await stub.getByText("Rollout verified", { exact: true }).waitFor();
    await page.keyboard.press("Control+k");
    const search = page.getByRole("combobox", { name: "Search commands" });
    await search.fill(archived.title);
    await search.press("Enter");
    await page.getByRole("heading", { name: archived.title, level: 1 }).waitFor();
    await page.getByText("Updated details").waitFor();
    await page.route("**/api/diagnostics", (route) => route.fulfill({ status: 503 }));
    await page.locator("aside").getByRole("button", { name: "Settings" }).click();
    await page.getByText("Health check unavailable").waitFor();
    const recheck = page.waitForResponse("**/api/diagnostics?probe=true");
    await page.getByRole("button", { name: "Re-check" }).click();
    assert((await recheck).ok());
    await page.getByText("No projects added yet").waitFor();
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
  runtime.cards.close();
  assert.equal((await watch()).ok, false, "A broken board must still fail the deployment watch");
  assert((await fetch(`${url}/api/health`)).ok);
  console.log("PASS: Bootstrap renders independently, hydrates closed cards, replays SSE across stale reads and fails the watch on board failure.");
} finally {
  server.stop(true);
  await runtime.stop();
  runtime.cards.close();
  rmSync(home, { recursive: true, force: true });
}
