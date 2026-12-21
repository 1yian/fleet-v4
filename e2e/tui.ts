import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Terminal } from "@xterm/headless";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { ConfigStore } from "../src/config/store.ts";
import { CdpPage } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-tui-"));
new ConfigStore(home).update({ piAuthPath: join(home, "no-auth"), piTiersPath: join(home, "no-tiers") });
const release = Promise.withResolvers<void>();
const runtime = await createFleetInstance({
  fleetHome: home, startScheduler: false, peerDiscovery: () => [],
  beforeStart: instance => installFauxE2eProviders(instance.router.models, {
    scenario: text => text === "What needs review?" ? fauxAssistantMessage("The export is ready for your review.") : undefined,
    async *textChunks(text) {
      if (text.startsWith("The export")) {
        yield "The export is ready";
        await release.promise;
        yield " for your review.";
      } else yield text;
    },
  }),
});
await runtime.start(undefined, "manual");
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
const url = `http://127.0.0.1:${server.port}`;
const opened = join(home, "opened");
for (const cmd of ["open", "xdg-open"]) writeFileSync(join(home, cmd), `#!/bin/sh\nprintf %s "$1" > "${opened}"\n`, { mode: 0o755 });

async function session(args: string[], run: (see: (text: string, keys?: string) => Promise<void>, background: () => number | undefined) => Promise<void>) {
  const rows = 42, cols = 144;
  const display = new Terminal({ rows, cols, allowProposedApi: true });
  const screen = () => Array.from({ length: rows }, (_, i) => display.buffer.active.getLine(i)?.translateToString(true).trimEnd()).join("\n");
  let check: (() => void) | undefined;
  const proc = Bun.spawn([process.execPath, "src/cli.ts", "tui", "--url", url, ...args], {
    env: { HOME: home, PATH: `${home}:/usr/bin:/bin`, TERM: "xterm-256color", COLORTERM: "truecolor" },
    terminal: { rows, cols, data: (_, data) => display.write(data.slice(), () => check?.()) },
  });
  const see = async (text: string, keys?: string) => {
    if (keys) proc.terminal!.write(keys);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Expected ${text}\n${screen()}`)), 12_000);
      check = () => {
        if (text.startsWith("!") ? screen().includes(text.slice(1)) : !screen().includes(text)) return;
        check = undefined;
        clearTimeout(timer);
        resolve();
      };
      check();
    });
  };
  try {
    await run(see, () => display.buffer.active.getLine(0)?.getCell(0)?.getBgColor());
    proc.terminal!.write("\x11");
    assert.equal(await proc.exited, 0);
  } finally {
    if (proc.exitCode === null) proc.kill();
    proc.terminal?.close();
    display.dispose();
  }
}

let page: CdpPage | undefined;
try {
  const worker = runtime.cards.create({ mate: "firstmate", project: "demo-app", title: "Build CSV download", body: "Use the current filters." });
  assert(runtime.cards.claimCard(worker.id));
  const card = runtime.cards.create({
    mate: "firstmate", title: "Review export format", body: "Choose an export format.", state: "held", holder: "captain",
    cardUi: { uiState: {}, openui: `$format = "csv"
root = Col([Card([Title("Report export"), Text("Export the current report, including filters.")]), RadioGroup($format, [{label: "CSV file", value: "csv"}, {label: "JSON file", value: "json"}], "Format"), Button("Confirm", @ToAssistant("Save this format"))])` },
  });
  await session([], async (see, background) => {
    await see(card.title);
    assert.equal(background(), 0x0a0a0a);
    await see("Search themes", "\x14");
    await see("Theme switched to Tokyo Night", "tokyo\r");
    assert.equal(background(), 0x1a1b26);
  });
  await session(["--preview"], async (see, background) => {
    await see(card.title);
    await see("Workers");
    assert.equal(background(), 0x1a1b26);
    await see("/theme", "/");
    await see("/web");
    await see("/annotate");
    await see("/inbox");
    await see("Search themes", "th\r");
    await see("● Tokyo Night");
    await see("● Gruvbox Dark", "\x1b[A");
    await see("!Search themes", "\x1b");
    assert.equal(background(), 0x1a1b26);
    await see("Open the next decision", "/in");
    await see("needs your decision", "\t\r");
    await see("Report export");
    await see("JSON file");
    await see("Web UI #", "o");
    await see("Annotate mode", "a");
    await see("Pin #1 on Report export", "\r");
    await see("Add the date", "Add the date");
    await see("1 annotation ready", "\r");
    await see("Simulated annotations", "\x13");
    await see("Overview", "\x1bOR");
    await see(worker.body);
    await see("No live worktree diff", "d");
    await see("Ask First Mate", "\x1b");
    await see("message simulated locally", "A preview message\r");
  });
  assert.equal(runtime.cards.listEntries(card.id).some(e => e.by === "captain" && e.meta?.annotations), false);
  assert.equal(runtime.getChatHistory("firstmate").length, 0);
  assert.equal(await Bun.file(opened).text(), `${url}/#card/${card.id}`);
  page = await CdpPage.launch({ userDataDir: join(home, "chrome") });
  await page.goto(await Bun.file(opened).text());
  const header = 'document.querySelector("main header h1")?.textContent';
  await page.waitFor(`${header}?.includes(${JSON.stringify(card.title)})`, "Inbox deep link");
  await page.eval(`location.hash = "#card/${worker.id}"`);
  await page.waitFor(`${header}?.includes(${JSON.stringify(worker.title)})`, "Worker hash navigation");
  await page.clickSelector('main header button[aria-label="Back to Home"]');
  await page.waitFor(`location.hash === "" && ${header}?.includes("First Mate")`, "Return from card");
  assert.deepEqual(page.errors, []);
  await page.close();
  page = undefined;

  await session([], async see => {
    await see(card.title);
    await see("/afk", "/af");
    await see("!Go AFK", "k\r");
    await see("AFK");
    assert.equal(runtime.cards.presence.current.mode, "manual");
    await see("!AFK", "/back\r");
    assert.equal(runtime.cards.presence.current.mode, "active");
    runtime.cards.presence.update({ action: "afk" });
    await see("AFK");
    await see("!AFK", "W");
    assert.equal(runtime.cards.presence.current.mode, "active");
    await see("The export is ready", "hat needs review?\r");
    release.resolve();
    await see("ready for your review.");
    const live = runtime.cards.create({ mate: "firstmate", title: "Check file sizes", body: "Confirm byte counts." });
    await see(live.title);
    await see("Annotate mode", "/annotate\r");
    await see("Pin #1 on Report export", "\r");
    await see("Include a timestamp", "Include a timestamp");
    await see("1 annotation ready", "\r");
    await see("Sent 1 annotation", "\x13");
  });
  const feedback = runtime.cards.listEntries(card.id).find(e => e.meta?.mode === "iterate");
  assert.match(feedback?.text ?? "", /\[Report export\] Include a timestamp/u);
  assert.equal(runtime.cards.get(card.id)?.holder, "captain");
  await session(["--card", card.id], async see => {
    await see("needs your decision");
    await see("● JSON file", "\x1b[B");
    await see("Submitted decision", "\t\r");
  });
  const decision = runtime.cards.listEntries(card.id).find(e => e.kind === "decision");
  assert.match(decision?.text ?? "", /Save this format\nFormat: JSON file/u);
  assert.equal(runtime.cards.get(card.id)?.holder, "firstmate");
  console.log("PASS: Real Fleet PTY with theme persistence across quit and relaunch, preview, slash commands, card links, live chat streaming, sidebar updates, annotations and decisions.");
} finally {
  release.resolve();
  await page?.close();
  server.stop(true);
  await runtime.stop();
  runtime.cards.close();
  rmSync(home, { recursive: true, force: true });
}
