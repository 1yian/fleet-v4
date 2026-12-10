import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { CdpPage } from "./cdp.ts";

const shots = process.env.FLEET_SHOTS_DIR, baselineDist = process.env.FLEET_BASELINE_WEB_DIST;
const home = mkdtempSync(join(tmpdir(), "fleet-sidebar-dependencies-"));
try {
  const runtime = await createFleetInstance({ fleetHome: home, startScheduler: false, peerDiscovery: () => [] });
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0, webDistDir: baselineDist });
  let page: CdpPage | undefined;
  try {
    const add = (id: string, title: string, needs: string[] = [], project = "Demo app") => runtime.cards.create({ id, mate: "firstmate", project, title, body: title, needs, state: needs.length ? "waiting" : "queued" }).id;
    const root = add("c-242", "Define export schema");
    const other = add("c-243", "Polish the settings page");
    const csv = add("c-177", "Build CSV export", [root]);
    const json = add("c-178", "Build JSON export", [root]);
    const download = add("c-244", "Add download button", [csv]);
    const docs = add("c-245", "Write export documentation", [csv, json]);
    const publish = add("c-246", "Publish release notes", [root], "Website");
    assert(runtime.cards.createInitiativeWithCards({ mate: "firstmate", title: "Export rollout" }, [root, other, csv, json, download, docs], "manual"));

    page = await CdpPage.launch({ userDataDir: join(home, "chrome"), captureShots: Boolean(shots) });
    await page.setViewport(1440, 900);
    await page.send("Network.enable");
    await page.send("Network.setBlockedURLs", { urls: ["https://fonts.googleapis.com/*", "https://fonts.gstatic.com/*"] });
    await page.goto(`http://127.0.0.1:${server.port}`);
    const selector = (id: string) => `[data-card-id="${id}"]`;
    const collapse = 'button[aria-label="Collapse initiative Export rollout"]';
    const expand = 'button[aria-label="Expand initiative Export rollout"]';
    const shot = async (name: string) => { if (shots) await page!.screenshot(join(shots, `${baselineDist ? "before" : "after"}-${name}.png`)); };
    const assertBoard = async (scope: string) => {
      const branch = await page!.eval(`(() => {
        const find = id => document.querySelector(${JSON.stringify(scope)} + ' [data-card-id="' + id + '"]');
        const rows = ${JSON.stringify([root, csv, download, json])}.map(find);
        const boxes = rows.map(row => Array.from(row.querySelector('[data-dependency-rail]').children, line => line.getBoundingClientRect().toJSON()));
        const ticks = boxes.map(lines => lines.find(line => line.width > 1 && line.height === 1));
        const trunk = ticks[0].left;
        const connects = (a, b, lane) => {
          const out = boxes[a].find(line => line.left === lane && line.width === 1 && line.top <= ticks[a].top && line.bottom > ticks[a].top + 1);
          const into = boxes[b].find(line => line.left === lane && line.width === 1);
          return out && into && out.bottom === into.top;
        };
        return {
          order: Array.from(rows[0].parentElement.children, row => row.dataset.cardId),
          trunk: ticks[1].left === trunk && ticks[3].left === trunk && connects(0, 1, trunk) && connects(1, 2, trunk) && connects(2, 3, trunk),
          nested: ticks[2].left > trunk && connects(1, 2, ticks[2].left),
          stops: boxes[3].some(line => line.width === 1 && line.bottom === ticks[3].bottom),
          noBadges: rows.every(row => !row.querySelector('button[aria-label^="Open prerequisite"]')),
          fits: rows.every(row => row.querySelector('button[title]').getBoundingClientRect().right <= window.innerWidth),
          aligned: ticks.every((tick, i) => {
            const glyph = rows[i].querySelector('button[title] svg').getBoundingClientRect();
            return tick.right >= glyph.left && tick.right < glyph.right && tick.top >= glyph.top && tick.bottom <= glyph.bottom;
          }) && ticks[1].right === ticks[3].right,
          multi: Array.from(find(${JSON.stringify(docs)}).querySelectorAll('button[aria-label^="Open prerequisite"]'), button => button.textContent),
          cross: Array.from(find(${JSON.stringify(publish)}).querySelectorAll('button[aria-label^="Open prerequisite"]'), button => button.textContent),
        };
      })()`);
      assert.deepEqual(branch, { order: [root, csv, download, json, other, docs], trunk: true, nested: true, stops: true, noBadges: true, fits: true, aligned: true, multi: [csv, json], cross: [root] });
    };
    await page.waitForSelector(`aside ${selector(json)}`);
    await shot("desktop");
    if (!baselineDist) {
      await assertBoard("aside");
      await page.clickSelector(`aside ${collapse}`);
      await page.waitFor(`(() => { const group = document.querySelector(${JSON.stringify(expand)})?.parentElement.nextElementSibling; return group?.inert && group.getBoundingClientRect().height === 0; })()`, "collapsed initiative hides dependencies");
      await shot("collapsed");
      await page.clickSelector(`aside ${expand}`);
      await assertBoard("aside");
      await page.clickSelector('button[aria-label="Close sidebar"]');
      await page.waitFor('document.querySelector("aside")?.closest("[inert]")?.getBoundingClientRect().width === 0', "closed desktop sidebar");
      await page.clickSelector('button[aria-label="Open sidebar"]');
      await assertBoard("aside");
    }

    await page.setViewport(390, 844);
    await page.clickSelector('button[aria-label="Open navigation"]');
    await page.waitForSelector(`dialog[open] ${selector(json)}`);
    await shot("mobile");
    if (!baselineDist) {
      await assertBoard("dialog[open]");
      await page.setViewport(320, 720);
      await assertBoard("dialog[open]");
      await shot("narrow");
      await page.clickSelector(`dialog[open] ${selector(json)} button[title]`);
      await page.waitFor('document.querySelector("main h1")?.innerText === "Build JSON export" && !document.querySelector("dialog[open]")', "dependent card opens from mobile navigation");
      console.log("PASS: Captain sees a contiguous branching rail, fallback badges, and usable collapsed, expanded, and mobile navigation.");
    }
    assert.deepEqual(page.errors, [], "Browser errors");
  } finally {
    await page?.close();
    server.stop(true);
    await runtime.stop();
    runtime.cards.close();
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
