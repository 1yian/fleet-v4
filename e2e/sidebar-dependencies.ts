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
    const add = async (id: string, title: string, needs: string[] = [], project = "Demo app") => { await Bun.sleep(2); return runtime.cards.create({ id, mate: "firstmate", project, title, body: title, needs, state: needs.length ? "waiting" : "queued" }).id; };
    const root = await add("c-242", "Golden rebuild of the customer conversation export pipeline");
    const other = await add("c-243", "Seller chats");
    const exporter = await add("c-247", "eLeads exporter");
    const csv = await add("c-177", "Build CSV export for the customer conversation archive", [root]);
    const json = await add("c-178", "Build JSON export", [root]);
    const download = await add("c-244", "Add download button", [csv]);
    const verify = await add("c-248", "Verify downloaded export", [download]);
    const docs = await add("c-245", "Write export documentation", [csv, json]);
    const publish = await add("c-246", "Publish release notes", [root], "Website");
    assert(runtime.cards.createInitiativeWithCards({ mate: "firstmate", title: "Export rollout" }, [root, other, exporter, csv, json, download, verify, docs], "manual"));

    page = await CdpPage.launch({ userDataDir: join(home, "chrome"), captureShots: Boolean(shots), desktopMouse: true });
    await page.setViewport(1440, 900);
    await page.send("Network.enable");
    await page.send("Network.setBlockedURLs", { urls: ["https://fonts.googleapis.com/*", "https://fonts.gstatic.com/*"] });
    await page.goto(`http://127.0.0.1:${server.port}`);
    const selector = (id: string) => `[data-card-id="${id}"]`;
    const collapse = 'button[aria-label="Collapse initiative Export rollout"]';
    const expand = 'button[aria-label="Expand initiative Export rollout"]';
    const shot = async (name: string) => { if (shots) await page!.screenshot(join(shots, `${baselineDist ? "before" : "after"}-${name}.png`)); };
    const assertBoard = async (scope: string, state: string) => {
      const branch = await page!.eval(`(() => {
        const find = id => document.querySelector(${JSON.stringify(scope)} + ' [data-card-id="' + id + '"]');
        const rows = ${JSON.stringify([root, csv, download, verify, json, other, exporter, docs])}.map(find);
        const buttons = rows.map(row => row.querySelector('button[title]'));
        const centers = buttons.map(button => {
          const circle = button.querySelector('svg circle'), point = new DOMPoint(circle.cx.baseVal.value, circle.cy.baseVal.value);
          return point.matrixTransform(circle.getScreenCTM());
        });
        const boxes = rows.map(row => Array.from(row.querySelector('[data-dependency-rail]')?.children ?? [], line => line.getBoundingClientRect()));
        const ticks = boxes.map(lines => lines.find(line => line.width > 1 && line.height === 1));
        const vertical = (row, from) => boxes[row].find(line => line.width === 1 && line.left + .5 === centers[from].x);
        const connects = (from, to) => {
          const start = vertical(from, from), end = vertical(to, from);
          return start?.top === centers[from].y && end?.bottom === centers[to].y &&
            boxes.slice(from, to).every((_, i) => {
              const line = vertical(from + i, from);
              return line && line.bottom === vertical(from + i + 1, from)?.top;
            });
        };
        const wrapped = buttons.slice(0, 2).every(button => {
          const title = button.querySelector('.line-clamp-2'), range = document.createRange();
          range.selectNodeContents(title);
          const [first, second] = range.getClientRects();
          return second && first.left === second.left && first.top < second.top;
        });
        return {
          order: Array.from(rows[0].parentElement.children, row => row.dataset.cardId),
          offsets: centers.map(dot => dot.x - centers[0].x),
          trunk: connects(0, 4),
          nested: connects(1, 2) && connects(2, 3) && !vertical(3, 1),
          noBadges: rows.slice(0, 7).every(row => !row.querySelector('button[aria-label^="Open prerequisite"]')),
          fits: buttons.every(button => button.getBoundingClientRect().right <= window.innerWidth),
          wrapped,
          aligned: !ticks[0] && [0, 1, 2, 0].every((parent, i) => {
            const child = i + 1, tick = ticks[child];
            return tick?.left === centers[parent].x && tick.right === centers[child].x && tick.top + .5 === centers[child].y;
          }),
          multi: Array.from(find(${JSON.stringify(docs)}).querySelectorAll('button[aria-label^="Open prerequisite"]'), button => button.textContent),
          cross: Array.from(find(${JSON.stringify(publish)}).querySelectorAll('button[aria-label^="Open prerequisite"]'), button => button.textContent),
        };
      })()`);
      assert.deepEqual(branch, { order: [root, csv, download, verify, json, other, exporter, docs], offsets: [0, 16, 32, 48, 16, 0, 0, 0], trunk: true, nested: true, noBadges: true, fits: true, wrapped: true, aligned: true, multi: [csv, json], cross: [root] }, state);
    };
    await page.waitForSelector(`aside ${selector(json)}`);
    await shot("desktop");
    if (!baselineDist) await assertBoard("aside", "desktop");
    await page.clickSelector(`aside ${selector(root)} button[title]`);
    await page.waitForSelector(`aside ${selector(root)} button[aria-current="page"]`);
    const hoverButton = `aside ${selector(csv)} button[title]`;
    const hover = await page.eval<{ x: number; y: number }>(`(() => { const r = document.querySelector(${JSON.stringify(hoverButton)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    const hoverBackground = `getComputedStyle(document.querySelector(${JSON.stringify(hoverButton)}).parentElement).backgroundColor`;
    const idleBackground = await page.eval<string>(hoverBackground);
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...hover });
    await page.waitFor(`${hoverBackground} !== ${JSON.stringify(idleBackground)}`, "dependent row hover highlight");
    await shot("selected-hover");
    if (!baselineDist) {
      await assertBoard("aside", "selected prerequisite, hovered dependent");
      await page.clickSelector(`aside ${collapse}`);
      await page.waitFor(`(() => { const group = document.querySelector(${JSON.stringify(expand)})?.parentElement.nextElementSibling; return group?.inert && group.getBoundingClientRect().height === 0; })()`, "collapsed initiative hides dependencies");
      await shot("collapsed");
      await page.clickSelector(`aside ${expand}`);
      await page.waitFor('!document.querySelector("aside [data-card-id]")?.closest("[inert]")', "expanded initiative");
      await assertBoard("aside", "reopened initiative");
      await page.clickSelector('button[aria-label="Close sidebar"]');
      await page.waitFor('document.querySelector("aside")?.closest("[inert]")?.getBoundingClientRect().width === 0', "closed desktop sidebar");
      await page.clickSelector('button[aria-label="Open sidebar"]');
      await assertBoard("aside", "reopened desktop sidebar");
    }

    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 });
    await page.setViewport(768, 800);
    await shot("narrow-desktop");
    if (!baselineDist) await assertBoard("aside", "768px desktop");

    await page.setViewport(390, 844);
    await page.clickSelector('button[aria-label="Open navigation"]');
    await page.waitForSelector(`dialog[open] ${selector(json)}`);
    await shot("mobile");
    if (!baselineDist) await assertBoard("dialog[open]", "390px mobile");
    await page.setViewport(320, 720);
    await shot("narrow");
    if (!baselineDist) {
      await assertBoard("dialog[open]", "320px mobile");
      await page.clickSelector(`dialog[open] ${selector(json)} button[title]`);
      await page.waitFor('document.querySelector("main h1")?.innerText === "Build JSON export" && !document.querySelector("dialog[open]")', "dependent card opens from mobile navigation");
      console.log("PASS: Captain sees shared dot axes, centered connected rails, wrapped titles, and fallback badges across desktop and mobile navigation.");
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
