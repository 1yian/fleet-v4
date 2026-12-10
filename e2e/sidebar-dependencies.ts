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
    const add = async (
      id: string,
      title: string,
      needs: string[] = [],
      project = "Demo app",
      extra: { state?: "queued" | "waiting" | "running" | "held" | "done"; holder?: string } = {},
    ) => {
      await Bun.sleep(2);
      return runtime.cards.create({
        id,
        mate: "firstmate",
        project,
        title,
        body: title,
        needs,
        state: extra.state ?? (needs.length ? "waiting" : "queued"),
        holder: extra.holder,
      }).id;
    };

    const root = await add("c-242", "Golden rebuild of the customer conversation export pipeline");
    const other = await add("c-243", "Seller chats");
    const exporter = await add("c-247", "eLeads exporter");
    const csv = await add("c-177", "Build CSV export for the customer conversation archive", [root]);
    const json = await add("c-178", "Build JSON export", [root]);
    const download = await add("c-244", "Add download button", [csv]);
    const verify = await add("c-248", "Verify downloaded export", [download]);
    const docs = await add("c-245", "Write export documentation", [csv, json]);
    const publish = await add("c-246", "Publish release notes", [root], "Website");
    const exportInit = runtime.cards.createInitiativeWithCards(
      { mate: "firstmate", title: "Export rollout" },
      [root, other, exporter, csv, json, download, verify, docs],
      "manual",
    );
    assert(exportInit);

    const approve = await add("c-250", "Approve the new Models settings design", [], "Demo app", { state: "running", holder: "worker" });
    const reviewer = await add("c-251", "Make the reviewer tier editable in Models settings", [approve]);
    const routingInit = runtime.cards.createInitiativeWithCards(
      { mate: "firstmate", title: "Model routing settings" },
      [approve, reviewer],
      "manual",
    );
    assert(routingInit);

    const step1 = await add("c-252", "Confirm onboarding copy with the captain", [], "Demo app", { state: "held", holder: "captain" });
    const step2 = await add("c-253", "Wire onboarding checklist into welcome screen", [step1]);
    const step3 = await add("c-254", "Send welcome email after checklist completes", [step2]);
    const onboardingInit = runtime.cards.createInitiativeWithCards(
      { mate: "firstmate", title: "Onboarding flow" },
      [step1, step2, step3],
      "manual",
    );
    assert(onboardingInit);

    const done1 = await add("c-255", "Remove deprecated webhook handler", [], "Demo app", { state: "done", holder: "firstmate" });
    const done2 = await add("c-256", "Archive old webhook logs", [], "Demo app", { state: "done", holder: "firstmate" });
    const cleanupInit = runtime.cards.createInitiativeWithCards(
      { mate: "firstmate", title: "Legacy cleanup" },
      [done1, done2],
      "manual",
    );
    assert(cleanupInit);

    const standalone = await add("c-257", "Audit sidebar keyboard navigation");

    page = await CdpPage.launch({ userDataDir: join(home, "chrome"), captureShots: Boolean(shots), desktopMouse: true });
    await page.setViewport(1440, 900);
    await page.send("Network.enable");
    await page.send("Network.setBlockedURLs", { urls: ["https://fonts.googleapis.com/*", "https://fonts.gstatic.com/*"] });
    await page.goto(`http://127.0.0.1:${server.port}`);
    const selector = (id: string) => `[data-card-id="${id}"]`;
    const collapse = 'button[aria-label="Collapse initiative Export rollout"]';
    const expand = 'button[aria-label="Expand initiative Export rollout"]';
    const shot = async (name: string) => { if (shots) await page!.screenshot(join(shots, `${baselineDist ? "before" : "after"}-${name}.png`)); };
    const assertBoard = async (scope: string, state: string, closedVisible = false) => {
      const result = await page!.eval(`(() => {
        const find = id => document.querySelector(${JSON.stringify(scope)} + ' [data-card-id="' + id + '"]');
        const findInit = id => document.querySelector(${JSON.stringify(scope)} + ' [data-initiative-id="' + id + '"]');
        const dotCenter = button => {
          const circle = button.querySelector('svg circle'), point = new DOMPoint(circle.cx.baseVal.value, circle.cy.baseVal.value);
          return point.matrixTransform(circle.getScreenCTM());
        };
        const measureGroup = ids => {
          const rows = ids.map(find);
          const buttons = rows.map(row => row.querySelector('button[title]'));
          const centers = buttons.map(dotCenter);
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
          return { rows, buttons, centers, boxes, ticks, vertical, connects };
        };

        const exp = measureGroup(${JSON.stringify([root, csv, download, verify, json, other, exporter, docs])});
        const wrapped = exp.buttons.slice(0, 2).every(button => {
          const title = button.querySelector('.line-clamp-2'), range = document.createRange();
          range.selectNodeContents(title);
          const [first, second] = range.getClientRects();
          return second && first.left === second.left && first.top < second.top;
        });

        const single = measureGroup(${JSON.stringify([approve, reviewer])});
        const chain = measureGroup(${JSON.stringify([step1, step2, step3])});

        const initInfo = id => {
          const el = findInit(id);
          if (!el) return null;
          const btn = el.querySelector('button[title]');
          const svg = btn?.querySelector('svg');
          const ul = el.querySelector('ul');
          const dotX = btn ? dotCenter(btn).x : null;
          return {
            status: el.dataset.initiativeStatus ?? null,
            ariaLabel: svg?.getAttribute('aria-label') ?? null,
            dotX,
            guideAligned: dotX !== null && ul ? Math.abs(ul.getBoundingClientRect().left + 0.5 - dotX) < 0.01 : null,
          };
        };
        const standaloneX = dotCenter(find(${JSON.stringify(standalone)}).querySelector('button[title]')).x;
        const inits = {
          export: initInfo(${JSON.stringify(exportInit.id)}),
          routing: initInfo(${JSON.stringify(routingInit.id)}),
          onboarding: initInfo(${JSON.stringify(onboardingInit.id)}),
          cleanup: initInfo(${JSON.stringify(cleanupInit.id)}),
        };

        return {
          branch: {
            order: Array.from(exp.rows[0].parentElement.children, row => row.dataset.cardId),
            offsets: exp.centers.map(dot => dot.x - exp.centers[0].x),
            trunk: exp.connects(0, 4),
            nested: exp.connects(1, 3) && !exp.vertical(4, 1),
            noBadges: exp.rows.slice(0, 7).every(row => !row.querySelector('button[aria-label^="Open prerequisite"]')),
            fits: [...exp.buttons, ...single.buttons, ...chain.buttons].every(button => button.getBoundingClientRect().right <= window.innerWidth),
            wrapped,
            aligned: !exp.ticks[0] && !exp.ticks[2] && !exp.ticks[3] && !exp.ticks[5] && !exp.ticks[6] && !exp.ticks[7] &&
              [1, 4].every(child => {
                const tick = exp.ticks[child];
                return tick?.left === exp.centers[0].x && tick.right === exp.centers[child].x && tick.top + .5 === exp.centers[child].y;
              }),
            multi: Array.from(find(${JSON.stringify(docs)}).querySelectorAll('button[aria-label^="Open prerequisite"]'), button => button.textContent),
            cross: Array.from(find(${JSON.stringify(publish)}).querySelectorAll('button[aria-label^="Open prerequisite"]'), button => button.textContent),
          },
          single: {
            order: Array.from(single.rows[0].parentElement.children, row => row.dataset.cardId),
            offsets: single.centers.map(dot => dot.x - single.centers[0].x),
            straight: single.connects(0, 1),
            noTicks: single.ticks.every(t => !t),
            noBadges: single.rows.every(row => !row.querySelector('button[aria-label^="Open prerequisite"]')),
          },
          chain: {
            order: Array.from(chain.rows[0].parentElement.children, row => row.dataset.cardId),
            offsets: chain.centers.map(dot => dot.x - chain.centers[0].x),
            straight: chain.connects(0, 2),
            noTicks: chain.ticks.every(t => !t),
            noBadges: chain.rows.every(row => !row.querySelector('button[aria-label^="Open prerequisite"]')),
          },
          initiatives: {
            exportStatus: inits.export?.status,
            exportLabel: inits.export?.ariaLabel,
            routingStatus: inits.routing?.status,
            routingLabel: inits.routing?.ariaLabel,
            onboardingStatus: inits.onboarding?.status,
            onboardingLabel: inits.onboarding?.ariaLabel,
            cleanupStatus: inits.cleanup?.status ?? null,
            cleanupLabel: inits.cleanup?.ariaLabel ?? null,
            dotsAlignedWithSibling: [inits.export, inits.routing, inits.onboarding, ...(inits.cleanup ? [inits.cleanup] : [])].every(i => i && i.dotX === standaloneX),
            guidesAlignedWithDots: [inits.export, inits.routing, inits.onboarding, ...(inits.cleanup ? [inits.cleanup] : [])].every(i => i && i.guideAligned === true),
          },
        };
      })()`);
      assert.deepEqual(result, {
        branch: {
          order: [root, csv, download, verify, json, other, exporter, docs],
          offsets: [0, 16, 16, 16, 16, 0, 0, 0],
          trunk: true,
          nested: true,
          noBadges: true,
          fits: true,
          wrapped: true,
          aligned: true,
          multi: [csv, json],
          cross: [root],
        },
        single: {
          order: [approve, reviewer],
          offsets: [0, 0],
          straight: true,
          noTicks: true,
          noBadges: true,
        },
        chain: {
          order: [step1, step2, step3],
          offsets: [0, 0, 0],
          straight: true,
          noTicks: true,
          noBadges: true,
        },
        initiatives: {
          exportStatus: "queued",
          exportLabel: "Most urgent card: Queued",
          routingStatus: "running",
          routingLabel: "Most urgent card: Running",
          onboardingStatus: "captain",
          onboardingLabel: "Most urgent card: Waiting on captain",
          cleanupStatus: closedVisible ? "done" : null,
          cleanupLabel: closedVisible ? "Most urgent card: Done" : null,
          dotsAlignedWithSibling: true,
          guidesAlignedWithDots: true,
        },
      }, state);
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
      await page.waitFor(`!document.querySelector('aside [data-card-id="${root}"]')?.closest("[inert]")`, "expanded initiative");
      await assertBoard("aside", "reopened initiative");

      await page.clickSelector('aside button[aria-label="Workspace options"]');
      await page.clickSelector('aside button[role="menuitemcheckbox"]');
      await page.waitForSelector(`aside [data-initiative-id="${cleanupInit.id}"]`);
      await assertBoard("aside", "desktop with closed cards shown", true);

      await page.clickSelector('button[aria-label="Close sidebar"]');
      await page.waitFor('document.querySelector("aside")?.closest("[inert]")?.getBoundingClientRect().width === 0', "closed desktop sidebar");
      await page.clickSelector('button[aria-label="Open sidebar"]');
      await assertBoard("aside", "reopened desktop sidebar", true);
    }

    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 });
    await page.setViewport(768, 800);
    await shot("narrow-desktop");
    if (!baselineDist) await assertBoard("aside", "768px desktop", true);

    await page.setViewport(390, 844);
    await page.clickSelector('button[aria-label="Open navigation"]');
    await page.waitForSelector(`dialog[open] ${selector(json)}`);
    await shot("mobile");
    if (!baselineDist) await assertBoard("dialog[open]", "390px mobile", true);
    await page.setViewport(320, 720);
    await shot("narrow");
    if (!baselineDist) {
      await assertBoard("dialog[open]", "320px mobile", true);
      await page.clickSelector(`dialog[open] ${selector(json)} button[title]`);
      await page.waitFor('document.querySelector("main h1")?.innerText === "Build JSON export" && !document.querySelector("dialog[open]")', "dependent card opens from mobile navigation");
      console.log("PASS: Initiative status rollups, flat single-successor chains, branching multi-successor rails, wrapped titles, and fallback badges verified across desktop and mobile navigation.");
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
