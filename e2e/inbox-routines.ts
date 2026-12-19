import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { CdpPage } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const shots = process.env.FLEET_SHOTS_DIR;
const home = mkdtempSync(join(tmpdir(), "fleet-inbox-routines-"));
try {
  const runtime = await createFleetInstance({
    fleetHome: home, pollIntervalMs: 50, peerDiscovery: () => [],
    beforeStart: (inst) => { installFauxE2eProviders(inst.router.models, {}); },
  });
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  let page: CdpPage | undefined;
  try {
    page = await CdpPage.launch({ userDataDir: join(home, "chrome"), captureShots: Boolean(shots) });
    await page.setViewport(1440, 900);
    const bootstrapUrl = new URL("/api/bootstrap", server.url);
    await page.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
      const json = Response.prototype.json;
      Response.prototype.json = function () {
        const body = json.call(this);
        return this.url === ${JSON.stringify(bootstrapUrl.href)}
          ? body.then(data => window.holdBootstrapResponses ? new Promise(() => {}) : data)
          : body;
      };
    })()` });
    await page.goto(server.url.href);
    const navButtons = 'aside nav[aria-label="Main navigation"] button';
    const inboxTabs = 'main [role="tab"]';
    const routinesPage = 'main section[data-ready][aria-label="Routines"]';
    const heading = (title: string) => page!.waitFor(`document.querySelector('main h1')?.textContent === ${JSON.stringify(title)}`, `${title} page heading`);
    await page.clickText(navButtons, /\bInbox\b/u);
    await heading("Inbox");
    await page.waitForText("Nothing waiting on you");
    assert.deepEqual(await page.eval(`Array.from(document.querySelectorAll('${inboxTabs}'), el => el.innerText.trim())`), ["Needs you (0)", "Snoozed (0)"]);
    assert.equal(await page.eval(`(() => {
      const buttons = [...document.querySelectorAll(${JSON.stringify(navButtons)})];
      const inbox = buttons.find(el => el.firstElementChild.textContent.trim() === 'Inbox');
      const routines = inbox?.nextElementSibling;
      const rect = el => { const { x, width, height } = el.getBoundingClientRect(); return [x, width, height].join(); };
      return routines?.textContent.trim() === 'Routines' && rect(inbox) === rect(routines) && rect(inbox.querySelector('svg')) === rect(routines.querySelector('svg'));
    })()`), true, "Routines immediately follows Inbox with the same row and icon alignment");
    await page.clickText(navButtons, /^\s*Routines\s*$/u);
    await heading("Routines");
    await page.waitForText("No routines yet");
    assert.equal(await page.eval(`document.querySelector(${JSON.stringify(`${navButtons}[aria-current="page"]`)})?.textContent.trim()`), "Routines");
    const check = runtime.cards.triggers.add({ when: "check:printf '%s\\n' 'refs/heads/main'", every: "2m", mode: "changed", repeat: true, note: "Wake me when origin/main moves." });
    const event = runtime.cards.triggers.add({ when: "event:merge.landed project=fleet-v4", repeat: true, note: "Review the latest Fleet landing." });
    const checkRow = `article[aria-labelledby="${check.id}-title"]`;
    const eventRow = `article[aria-labelledby="${event.id}-title"]`;
    const read = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;
    const expectText = (selector: string, text: string) => page!.waitFor(`${read(selector)}?.innerText.includes(${JSON.stringify(text)})`, `${selector}: ${text}`);
    await expectText(checkRow, "Check every 2 minutes");
    await expectText(checkRow, "First Mate");
    await expectText(checkRow, "Wake me when origin/main moves.");
    await expectText(checkRow, "Next check");
    await expectText(eventRow, "When a merge lands");
    await expectText(eventRow, "First Mate · project: fleet-v4");
    await expectText(eventRow, "Review the latest Fleet landing.");
    await expectText(eventRow, "On matching event");
    assert.equal(await page.eval(`document.querySelectorAll('aside section[aria-label="Triggers"]').length`), 0, "Sidebar does not show the obsolete Triggers list when routines exist");
    assert.equal(await page.eval(`${read(`${eventRow} dl`)}.querySelectorAll('time').length`), 0, "An event cursor is not a timestamp");
    await page.clickSelector(`${checkRow} summary`);
    await expectText(checkRow, "unchanged");
    assert.match(await page.eval<string>(`${read(`${checkRow} dl time`)}.dateTime`), /^\d{4}-\d\d-\d\dT/u);
    await expectText(`${checkRow} dl time`, "in ");
    await page.clickSelector(`${checkRow} summary`);
    const card = runtime.cards.create({ title: "Release", body: "Release", mate: "firstmate", project: "fleet-v4", state: "running" });
    const token = runtime.mintAxiToken({ role: "worker", mateId: "firstmate", cardId: card.id, epoch: card.epoch, convId: card.id });
    const report = await runtime.executeAxi(token, ["report", "--status", "merged", "--summary", "Landed", "--commit", "0123456789abcdef0123456789abcdef01234567"]);
    assert.equal(report.exitCode, 0, report.stdout);
    await expectText(eventRow, "1 / 0");
    await page.clickSelector(`${eventRow} summary`);
    await expectText(eventRow, "Fired (woke mate)");
    if (shots) await page.screenshot(join(shots, "routines-desktop.png"));
    await page.clickSelector('button[aria-label="Close sidebar"]');
    await page.clickSelector('main button[aria-label="Open sidebar"]');
    await heading("Routines");

    await page.setViewport(390, 844);
    await page.clickSelector('button[aria-label="Open navigation"]');
    await page.clickText(`dialog[open] ${navButtons}`, /\bInbox\b/u);
    await heading("Inbox");
    await page.clickText(inboxTabs, /\bSnoozed\b/u);
    await page.waitForText("No snoozed decisions");
    assert.equal(await page.eval(`document.querySelectorAll('${inboxTabs}').length`), 2);
    await page.clickSelector('button[aria-label="Open navigation"]');
    if (shots) await page.screenshot(join(shots, "routines-phone-navigation.png"));
    await page.clickText(`dialog[open] ${navButtons}`, /^\s*Routines\s*$/u);
    await page.waitFor('!document.querySelector("dialog[open]")', "Routines dismisses navigation");
    await heading("Routines");
    await page.waitForSelector(routinesPage);
    await page.eval('document.activeElement?.blur()');
    if (shots) await page.screenshot(join(shots, "routines-phone.png"));
    await page.setViewport(320, 720);
    assert.equal(await page.eval(`Array.from(document.querySelectorAll('main article')).every(el => el.getBoundingClientRect().right <= innerWidth)`), true, "Routine cards fit narrow phones");
    runtime.cards.triggers.manage(check.id, "pause");
    await expectText(checkRow, "Paused");
    await expectText(checkRow, "Not scheduled");
    await page.clickSelector('button[aria-label="Open navigation"]');
    await page.clickText(`dialog[open] ${navButtons}`, /\bInbox\b/u);
    await heading("Inbox");
    await page.clickSelector('.md\\:hidden button[aria-label="Open command palette"]');
    await page.fill('input[aria-label="Search commands"]', 'Routines');
    await page.pressEnter('input[aria-label="Search commands"]');
    await heading("Routines");
    await expectText(checkRow, "Paused");
    const { triggers } = runtime.cards;
    const at = (time: number) => `at:${new Date(time).toISOString()}`;
    const hour = 3_600_000;
    await page.eval(`void (Date.now = () => new Date().getTime() + ${26 * hour})`);
    const now = Date.now();
    const fired = triggers.add({ when: at(now - 60_000), note: "Already ran" });
    const future = triggers.add({ when: at(now + 24 * hour), note: "Tomorrow's reminder" });
    const expired = triggers.add({ when: at(now + hour), until: "1m", note: "Expired reminder" }, now - hour);
    const paused = triggers.add({ when: at(now + hour), note: "Paused reminder" });
    const pastPaused = triggers.add({ when: at(now - hour), note: "Past paused reminder" });
    triggers.manage(paused.id, "pause");
    triggers.manage(pastPaused.id, "pause");
    await triggers.tick(async () => assert.fail("The check is paused"), (text) => text);
    assert.equal(triggers.get(fired.id).state, "fired");
    assert.equal(triggers.get(expired.id).state, "expired");
    await expectText(routinesPage, "Paused reminder");
    await expectText(routinesPage, "Tomorrow's reminder");
    await expectText(`article[aria-labelledby="${future.id}-title"] dl time`, "Due now");
    await expectText(`${eventRow} dl time`, "1 day ago");
    await page.eval(`(() => {
      window.holdBootstrapResponses = true;
      Date.now = () => new Date().getTime() - ${2 * hour};
      const elapsed = performance.now.bind(performance);
      performance.now = () => elapsed() + ${2 * hour};
    })()`);
    await page.waitFor(`!${read(routinesPage)}.innerText.includes('Paused reminder')`, "Paused reminder disappears when elapsed time passes its schedule");
    assert.equal(triggers.get(paused.id).state, "paused");
    const { state, fires } = triggers.get(pastPaused.id);
    assert.deepEqual({ state, fires }, { state: "paused", fires: 0 });
    const bootstrap = await fetch(bootstrapUrl).then(response => response.json());
    assert.deepEqual(bootstrap.triggers.map(({ id }: { id: string }) => id).sort(), [check.id, event.id, future.id, paused.id].sort());
    assert.deepEqual(await page.eval(`Array.from(document.querySelectorAll('main article h2'), el => el.textContent)`), ["One time · UTC", "Check every 2 minutes", "When a merge lands"]);
    await expectText(routinesPage, "Tomorrow's reminder");
    assert.deepEqual(page.errors, [], "Browser errors");
    console.log("PASS: Routines opens from the sidebar and command palette, shows live check and event triggers, fits a 320px phone, and is not an Inbox tab.");
  } finally {
    await page?.close();
    server.stop(true);
    await runtime.stop();
    runtime.cards.close();
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
