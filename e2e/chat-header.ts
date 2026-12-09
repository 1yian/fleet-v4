import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { CdpPage } from "./cdp.ts";

const shots = process.argv[2];
const home = mkdtempSync(join(tmpdir(), "fleet-chat-header-"));
try {
  const runtime = await createFleetInstance({ fleetHome: home, startScheduler: false, peerDiscovery: false });
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  let page: CdpPage | undefined;
  try {
    const local = runtime.configStore.getLocalHost();
    runtime.configStore.upsertHost({ ...local, id: "build-box", label: "Build box", sshTarget: "build-box.invalid" });
    for (const [id, name] of [["demo-app", "Demo App"], ["docs", "Documentation"]] as const) {
      const path = join(home, id);
      runtime.configStore.upsertRepo({ id, name, source: path, path, hostId: local.id, baseBranch: "main", delivery: "direct", mergePolicy: "auto", rigor: "standard", mergeMethod: "squash", sandbox: true, cowPaths: [], startupScript: "", review_reviewer_per_round: "same", maxReviewRounds: 3 });
    }
    for (const title of ["Add CSV export", "Improve report filters"]) {
      const card = runtime.cards.create({ mate: "firstmate", project: "demo-app", title, body: title });
      assert(runtime.cards.claimCard(card.id), `Could not start ${title}`);
    }
    page = await CdpPage.launch({ userDataDir: join(home, "chrome"), captureShots: Boolean(shots) });
    await page.send("Network.enable");
    await page.send("Network.setBlockedURLs", { urls: ["https://fonts.googleapis.com/*", "https://fonts.gstatic.com/*"] });
    const chip = 'button[aria-label="Open project settings"]';
    const header = 'document.querySelector("main header:has(h1)")';
    const heading = `${header}?.querySelector("h1")?.innerText`;
    const workingPills: Record<string, string[]> = {};
    for (const [name, width, height] of [["desktop", 1440, 900], ["mobile", 390, 844], ["narrow", 320, 700]] as const) {
      await page.setViewport(width, height, shots ? 2 : 1);
      await page.goto(`http://127.0.0.1:${server.port}`);
      await page.waitFor(`${heading} === "First Mate" && innerWidth === ${width}`, `${name}: First Mate chat`);
      await page.waitForSelector(`main header ${chip}`);
      if (shots) await page.screenshot(join(shots, `${name}.png`));
      workingPills[name] = await page.eval(`${header}.innerText.match(/\\b\\d+\\s+working\\b/gu) ?? []`);

      await page.clickText('main header button[aria-label$=" issue"], main header button[aria-label$=" issues"]', /^\s*[1-9]\d* issues?\s*$/u);
      await page.waitFor(`document.querySelector('nav[aria-label="Settings sections"] button[aria-current="true"]')?.innerText === 'General'`, `${name}: diagnostics opens General settings`);
      if (name !== "desktop") await page.clickSelector('button[aria-label="Open navigation"]');
      await page.clickText('nav[aria-label="Main navigation"] button', /^\s*Inbox\s*$/u);
      await page.waitFor(`${heading} === "Inbox"`, `${name}: navigation opens Inbox`);
      if (name !== "desktop") await page.clickSelector('button[aria-label="Open navigation"]');
      await page.clickText('nav[aria-label="Main navigation"] button', /^\s*Home\s*Working\s*$/u);
      await page.waitForSelector(`main header ${chip}`);
      if (name !== "desktop") {
        await page.clickSelector('button[aria-label="Open navigation"]');
        await page.waitForSelector('dialog[open] button[aria-label="Close navigation"]');
      }
      const sidebar = name === "desktop" ? "aside" : "dialog[open] aside";
      const brand = `Array.from(document.querySelectorAll(${JSON.stringify(`${sidebar} button`)})).find(button => /^F\\s*Fleet$/.test(button.textContent.trim()))`;
      assert.deepEqual(await page.eval(`Array.from((${brand}).children, el => el.textContent)`), ["F", "Fleet"], `${name}: Fleet brand`);
      if (name !== "desktop") {
        if (shots) await page.screenshot(join(shots, `${name}-navigation.png`));
        await page.clickSelector('dialog[open] button[aria-label="Close navigation"]');
      }
      const control = `document.querySelector(${JSON.stringify(chip)})`;
      assert.equal(await page.eval(`${control}.textContent`), "2 projects · 2 machines");
      assert.equal(await page.eval(`document.querySelectorAll(${JSON.stringify(chip)}).length`), 1);
      assert.deepEqual(await page.eval(`Array.from(document.querySelectorAll('main form button'), button => button.getAttribute('aria-label'))`), ["Attach files", "Send message"]);
      const hit = await page.eval<[number, number]>(`(() => {
        const r = ${control}.getBoundingClientRect();
        const header = ${control}.closest('header').getBoundingClientRect();
        if (r.right > innerWidth || header.right - r.right > 32 || r.left < header.left + header.width / 2) throw new Error('Project settings chip is not at the right of the header');
        const x = r.x + r.width / 2, y = r.y + r.height / 2;
        if (!${control}.contains(document.elementFromPoint(x, y))) throw new Error('Project settings chip cannot be clicked');
        return [x, y];
      })()`);
      const [x, y] = hit;
      await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
      await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
      await page.waitFor(`document.querySelector('nav[aria-label="Settings sections"] button[aria-current="true"]')?.innerText === 'Projects'`, "Projects settings selected");
      await page.waitFor(`Array.from(document.querySelectorAll('main button')).some(button => button.innerText === 'Documentation')`, "Documentation project listed");
      if (shots && name !== "narrow") await page.screenshot(join(shots, `${name}-projects.png`));
    }
    assert.deepEqual(workingPills, { desktop: [], mobile: [], narrow: [] }, "No working count in the chat header while two cards are running");
    assert.deepEqual(page.errors, []);
    console.log("PASS: With two running cards, the captain sees no working pill and can still open diagnostics, Inbox, and Projects at desktop and mobile widths. Fleet branding is unchanged.");
  } finally {
    await page?.close();
    server.stop(true);
    await runtime.stop();
    runtime.cards.close();
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
