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

type See = (text: string, keys?: string) => Promise<void>;
type Click = (target: string, expected: string, occurrence?: number) => Promise<void>;

async function session(args: string[], run: (tui: { see: See; click: Click; screen: () => string; background: () => number | undefined }) => Promise<void>, cols = 144) {
  const rows = 42;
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
  const click: Click = async (target, expected, occurrence = 0) => {
    const lines = screen().split("\n");
    const y = lines.findIndex(line => line.includes(target) && occurrence-- === 0);
    assert(y >= 0, `Missing click target ${target}\n${screen()}`);
    const x = lines[y]!.indexOf(target) + Math.floor(target.length / 2);
    const pos = `${x + 1};${y + 1}`;
    proc.terminal!.write(`\x1b[<35;${pos}M`);
    await Bun.sleep(50);
    await see(expected, `\x1b[<0;${pos}M\x1b[<0;${pos}m`);
  };
  try {
    await run({ see, click, screen, background: () => display.buffer.active.getLine(0)?.getCell(0)?.getBgColor() });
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
    cardUi: { uiState: {}, summary: "Choose the file format for the report.", openui: `$format = "csv"
root = Col([Card([Title("Report export"), Text("Export the current report, including filters.")]), RadioGroup($format, [{label: "CSV file", value: "csv"}, {label: "JSON file", value: "json"}], "Format"), Button("Confirm", @ToAssistant("Save this format"))])` },
  });
  await session([], async ({ see, background }) => {
    await see(card.title);
    assert.equal(background(), 0x0a0a0a);
    await see("Search themes", "\x14");
    await see("Theme switched to Tokyo Night", "tokyo\r");
    assert.equal(background(), 0x1a1b26);
  });
  await session(["--preview"], async ({ see, background }) => {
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

  const logo = runtime.saveCardAttachment(card.id, { name: "logo.png", bytes: await Bun.file(join(import.meta.dir, "../web/public/icon-512.png")).bytes() })!;
  const tour = runtime.saveCardAttachment(card.id, { name: "tour.mp4", bytes: await Bun.file(join(import.meta.dir, "fixtures/sample-clip.mp4")).bytes() })!;
  const webm = runtime.saveCardAttachment(card.id, { name: "browser.webm", bytes: await Bun.file(join(import.meta.dir, "fixtures/sample-clip.webm")).bytes() })!;
  runtime.getChatHistory("firstmate").push({
    id: "review", mateId: "firstmate", role: "assistant", ts: Date.now(),
    text: `root = Col([CardEmbed("#${card.id.slice(2)}"), CardEmbed("${worker.id}"), Image("${logo.attachment.url}", "Fleet logo"), Video("${tour.attachment.url}", "Export walkthrough"), Video("${webm.attachment.url}", "Browser preview")])`,
  });
  await session(["--preview"], async ({ see, click, screen }) => {
    await see("Choose the file format for the report.");
    await see("Use the current filters.");
    await see("Fleet logo");
    await see("0:02");
    await see("Expand");
    assert.match(screen(), /Review export format +needs you +Open ›/u);
    assert.match(screen(), /Build CSV download +running +Open ›/u);
    assert.match(screen().split("Export walkthrough")[0]!, /[▀-▟]{4}/u);
    assert.doesNotMatch(screen(), /ctrl\+|f1 chat|enter open|127\.0\.0\.1/u);
    await click("Open in browser", "Browser preview", 2);
    await click("Hide sidebar", "Show sidebar");
    await click("Search", "Search commands, inbox, or workers...");
    await click("Close", "!Search commands, inbox, or workers...");
    await see("Keep my draft", "Keep my draft");
    await click("Choose the file format", "needs your decision");
    await click("Reply", "Reply to First Mate");
    await click("Cancel", "!Reply to First Mate");
    await click("Annotate", "Annotate mode");
    await click("Report export", "Pin #1 on");
    await see("Check dates", "Check dates");
    await click("Save", "1 annotation ready");
    await click("Send pins", "Simulated annotations");
    await click("Chat", "Keep my draft");
    await click("Build CSV download", "Overview");
    await click("Diff", "No live worktree diff");
    await click("Inbox", "needs your decision");
    await click("Workers", "Overview");
    await click("Chat", "Keep my draft");
    await click("Send", "message simulated locally");
  });
  assert.equal(await Bun.file(opened).text(), `${url}${webm.attachment.url}`);
  await session(["--preview"], async ({ see, click }) => {
    await see("0:02");
    await see("Show sidebar");
    await click("Show sidebar", "Hide sidebar");
    await click("Expand", "Shrink");
    await click("Shrink", "!Shrink");
    await click("▶ Play", "Pause");
    await click("Pause", "▶ Play");
    await click("Expand", "Shrink", 1);
    await click("▶ Play", "Pause");
    await see("▶ Play");
  });
  await session(["--preview"], async ({ see, click }) => {
    await see("Choose the file format");
    await click("Sidebar", "Find a card...");
    await click("Close", "!Find a card...");
    await click("Open ›", "needs your decision");
    await see("tour.mp4");
    await see("0:02");
    await click("▶ Play", "Pause");
  }, 72);

  await session([], async ({ see }) => {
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
  await session(["--card", card.id], async ({ see }) => {
    await see("needs your decision");
    await see("● JSON file", "\x1b[B");
    await see("Submitted decision", "\t\r");
  });
  const decision = runtime.cards.listEntries(card.id).find(e => e.kind === "decision");
  assert.match(decision?.text ?? "", /Save this format\nFormat: JSON file/u);
  assert.equal(runtime.cards.get(card.id)?.holder, "firstmate");
  runtime.getChatHistory("firstmate").push({
    id: "table", mateId: "firstmate", role: "assistant", ts: Date.now(),
    text: `root = Col([Card([Table(["Bucket", "Examples", "Count"], [["Scheduled routines & watches", "Daily monitor, overnight checks and post-merge deploy watches", 7], ["Chat", "Research", 123]])])])`,
  });
  await session(["--preview"], async ({ see, screen }) => {
    await see("Research");
    const lines = screen().split("\n");
    const header = lines.findIndex(line => line.includes("Examples"));
    const first = lines.findIndex(line => line.includes("Daily"));
    const last = lines.findIndex(line => line.includes("Research"));
    assert.ok(first === header + 2 && last > first + 2, screen());
    assert.match(lines[header + 1]!, /─{3}/u);
    assert.match(lines[last - 1]!, /─{3}/u);
    assert.match(lines[first]!, / │ Daily/u);
    assert.equal(lines[first]!.indexOf("Daily"), lines[header]!.indexOf("Examples"));
    assert.equal(lines[last]!.indexOf("Research"), lines[header]!.indexOf("Examples"));
    assert.equal(lines[first]!.indexOf("7"), lines[header]!.indexOf("Count") + 4);
    assert.equal(lines[last]!.indexOf("123") + 2, lines[header]!.indexOf("Count") + 4);
  }, 72);
  console.log("PASS: Fleet PTY mouse navigation, theme and sidebar persistence, card previews, inline and expanded playback, WebM fallback, slash commands, live chat, annotations, decisions and wrapped tables.");
} finally {
  release.resolve();
  await page?.close();
  server.stop(true);
  await runtime.stop();
  runtime.cards.close();
  rmSync(home, { recursive: true, force: true });
}
