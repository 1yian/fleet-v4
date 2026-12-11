import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, webkit, type Page } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { navigationTree } from "../web/src/navigationTree.ts";
import { findChromeBinary } from "./cdp.ts";

const shotsDir = process.env.FLEET_SHOTS_DIR;
const baselineDist = process.env.FLEET_BASELINE_WEB_DIST ? resolve(process.env.FLEET_BASELINE_WEB_DIST) : undefined;
const prefix = baselineDist ? "before" : "after";

const home = mkdtempSync(join(tmpdir(), "fleet-sidebar-lanes-"));
try {
  const runtime = await createFleetInstance({ fleetHome: home, startScheduler: false, peerDiscovery: () => [] });
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0, webDistDir: baselineDist });
  try {
    const repoDir = (id: string) => join(home, id);
    runtime.configStore.upsertHost({ id: "p620", label: "P620", sshTarget: null, fleetHome: "~/.fleet-v4", enabled: true, tags: [], maxConcurrentWorkers: 4, heavyCommandSlots: 2 });
    runtime.configStore.upsertRepo({ id: "fleet-v4", name: "Fleet v4", source: repoDir("fleet-v4"), path: repoDir("fleet-v4"), hostId: "", baseBranch: "main", cowPaths: [], startupScript: "" });
    runtime.configStore.upsertRepo({ id: "cleo", name: "Cleo", source: repoDir("cleo"), path: repoDir("cleo"), hostId: "p620", baseBranch: "main", cowPaths: [], startupScript: "" });
    runtime.configStore.upsertRepo({ id: "docs-site", name: "Docs Site", source: repoDir("docs-site"), path: repoDir("docs-site"), hostId: "", baseBranch: "main", cowPaths: [], startupScript: "" });

    runtime.configStore.upsertLane({ id: "fleet", name: "Fleet", allowedRepos: ["fleet-v4", "docs-site"], parentMateId: "firstmate", description: "Fleet workspace lane", tier: "orchestrator" });
    runtime.configStore.upsertLane({ id: "cleo", name: "Cleo", allowedRepos: ["cleo"], parentMateId: "firstmate", description: "Cleo product lane", tier: "orchestrator" });
    runtime.configStore.upsertLane({ id: "multi", name: "Platform", allowedRepos: ["fleet-v4", "cleo"], parentMateId: "firstmate", description: "Cross-repo platform lane", tier: "orchestrator" });
    runtime.configStore.upsertLane({ id: "legacy", name: "Legacy", allowedRepos: [], parentMateId: "firstmate", description: "Unconfigured repo lane", tier: "orchestrator" });
    runtime.configStore.upsertLane({ id: "research", name: "Research", allowedRepos: [], parentMateId: "firstmate", description: "Empty lane", tier: "orchestrator" });

    const add = async (input: Parameters<typeof runtime.cards.create>[0]) => {
      await Bun.sleep(2);
      return runtime.cards.create(input);
    };

    const fmCard = await add({ id: "c-401", mate: "firstmate", project: "fleet-v4", title: "Review quarterly roadmap", body: "First Mate task", state: "held", holder: "captain" });
    const fleetLead = await add({ id: "c-402", mate: "fleet", project: "fleet-v4", title: "Hide project row in single-project lanes", body: "Sidebar task", state: "running", holder: "worker" });
    const fleetFollow = await add({ id: "c-403", mate: "fleet", project: "fleet-v4", title: "Verify sidebar truncation on phone", body: "Follow-up task", state: "waiting", needs: [fleetLead.id] });
    const fleetClosedOther = await add({ id: "c-404", mate: "fleet", project: "docs-site", title: "Publish sidebar changelog", body: "Closed docs card", state: "done", holder: "fleet" });

    const cleoActive = await add({ id: "c-405", mate: "cleo", project: "cleo", title: "VinSolutions service leads export", body: "Cleo task", state: "held", holder: "captain", createdBy: "firstmate" });
    const cleoClosed: string[] = [];
    for (let i = 0; i < 11; i++) {
      const c = await add({ id: `c-41${i}`, mate: "cleo", project: "cleo", title: `Cleo archived task ${i + 1}`, body: "History item", state: i % 2 === 0 ? "done" : "canceled", holder: "cleo" });
      cleoClosed.push(c.id);
    }

    const multiFleet = await add({ id: "c-430", mate: "multi", project: "fleet-v4", title: "Sync shared worker auth", body: "Multi-project Fleet card", state: "running", holder: "worker" });
    const multiCleo = await add({ id: "c-431", mate: "multi", project: "cleo", title: "Update dealer webhook schema", body: "Multi-project Cleo card", state: "queued" });
    const legacyCard = await add({ id: "c-432", mate: "legacy", project: "missing-repo", title: "Retire archived repo scripts", body: "Unconfigured project card", state: "queued" });

    if (!baselineDist) {
      const cfg = runtime.configStore.get();
      const treeActive = navigationTree(cfg.lanes, runtime.cards.list(), cfg.repos, false);
      const fleetNode = treeActive.children.find((n) => n.lane?.id === "fleet")!;
      const cleoNode = treeActive.children.find((n) => n.lane?.id === "cleo")!;
      const multiNode = treeActive.children.find((n) => n.lane?.id === "multi")!;
      assert.equal(fleetNode.cardCount, 2);
      assert.equal(fleetNode.closedCount, 0);
      assert.equal(fleetNode.status, "running");
      assert.deepEqual(fleetNode.inlineProject, { id: "fleet-v4", hostId: "" });
      assert.equal(cleoNode.cardCount, 1);
      assert.equal(cleoNode.status, "captain");
      assert.deepEqual(cleoNode.inlineProject, { id: "cleo", hostId: "p620" });
      assert.equal(multiNode.cardCount, 2);
      assert.equal(multiNode.status, "running");
      assert.equal(multiNode.inlineProject, undefined);

      const treeAll = navigationTree(cfg.lanes, runtime.cards.list(), cfg.repos, true);
      const fleetAll = treeAll.children.find((n) => n.lane?.id === "fleet")!;
      const cleoAll = treeAll.children.find((n) => n.lane?.id === "cleo")!;
      assert.equal(fleetAll.cardCount, 3);
      assert.equal(fleetAll.closedCount, 1);
      assert.equal(fleetAll.inlineProject, undefined);
      assert.deepEqual(fleetAll.children.map((n) => n.project?.id), ["docs-site", "fleet-v4"]);
      assert.equal(cleoAll.cardCount, 12);
      assert.equal(cleoAll.closedCount, 11);
      assert.deepEqual(cleoAll.inlineProject, { id: "cleo", hostId: "p620" });
    }

    const inspectScope = async (page: Page, scope: string) => page.evaluate((rootSel) => {
      const root = document.querySelector(rootSel);
      if (!root) throw new Error(`Missing scope ${rootSel}`);
      const laneRow = (id: string) => root.querySelector<HTMLButtonElement>(`button[data-lane-id="${id}"]`);
      const laneLi = (id: string) => laneRow(id)?.closest("li");
      const rowTexts = (btn: HTMLButtonElement | null) => btn ? Array.from(btn.querySelectorAll("span"), (s) => s.textContent?.trim() ?? "").filter(Boolean) : null;
      const directChildCardIds = (li: Element | null | undefined) => {
        const ul = li?.querySelector(":scope > div:last-child ul, :scope > ul");
        return ul ? Array.from(ul.children).map((c) => (c as HTMLElement).dataset.cardId).filter(Boolean) : [];
      };
      const directChildProjectIds = (li: Element | null | undefined) => {
        const ul = li?.querySelector(":scope > div:last-child ul, :scope > ul");
        return ul ? Array.from(ul.children).map((c) => c.querySelector<HTMLElement>(":scope > div > button[data-project-id]")?.dataset.projectId).filter(Boolean) : [];
      };
      const fits = Array.from(root.querySelectorAll<HTMLButtonElement>("button[data-lane-id], button[data-project-id]")).every((btn) => {
        const box = btn.getBoundingClientRect();
        return Array.from(btn.querySelectorAll("span")).every((s) => s.getBoundingClientRect().right <= box.right + 0.5);
      });
      const dotCenter = (cardId: string) => {
        const circle = root.querySelector<SVGCircleElement>(`[data-card-id="${cardId}"] svg circle`);
        if (!circle) return null;
        const p = new DOMPoint(circle.cx.baseVal.value, circle.cy.baseVal.value).matrixTransform(circle.getScreenCTM()!);
        return { x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10 };
      };
      const leadRail = Array.from(root.querySelectorAll(`[data-card-id="c-402"] [data-dependency-rail] > span`), (s) => s.getBoundingClientRect());
      const followRail = Array.from(root.querySelectorAll(`[data-card-id="c-403"] [data-dependency-rail] > span`), (s) => s.getBoundingClientRect());
      const leadDot = dotCenter("c-402"), followDot = dotCenter("c-403");
      const railAligned = Boolean(
        leadDot && followDot && leadDot.x === followDot.x &&
        leadRail.some((r) => Math.abs(r.left + 0.5 - leadDot.x) < 0.6 && Math.abs(r.top - leadDot.y) < 0.6) &&
        followRail.some((r) => Math.abs(r.left + 0.5 - followDot.x) < 0.6 && Math.abs(r.bottom - followDot.y) < 0.6),
      );
      return {
        fleet: { texts: rowTexts(laneRow("fleet")), title: laneRow("fleet")?.title ?? null, cards: directChildCardIds(laneLi("fleet")), projects: directChildProjectIds(laneLi("fleet")) },
        cleo: { texts: rowTexts(laneRow("cleo")), title: laneRow("cleo")?.title ?? null, cards: directChildCardIds(laneLi("cleo")), projects: directChildProjectIds(laneLi("cleo")) },
        multi: { texts: rowTexts(laneRow("multi")), title: laneRow("multi")?.title ?? null, cards: directChildCardIds(laneLi("multi")), projects: directChildProjectIds(laneLi("multi")) },
        legacy: { texts: rowTexts(laneRow("legacy")), title: laneRow("legacy")?.title ?? null, cards: directChildCardIds(laneLi("legacy")), projects: directChildProjectIds(laneLi("legacy")) },
        research: { texts: rowTexts(laneRow("research")), title: laneRow("research")?.title ?? null, cards: directChildCardIds(laneLi("research")), projects: directChildProjectIds(laneLi("research")) },
        firstmateProject: {
          texts: rowTexts(root.querySelector<HTMLButtonElement>('button[data-project-id="fleet-v4"][data-mate-id="firstmate"]')),
          title: root.querySelector<HTMLButtonElement>('button[data-project-id="fleet-v4"][data-mate-id="firstmate"]')?.title ?? null,
          cards: directChildCardIds(root.querySelector('button[data-project-id="fleet-v4"][data-mate-id="firstmate"]')?.closest("li")),
        },
        fits,
        railAligned,
        overflow: root.scrollWidth > root.clientWidth + 1,
      };
    }, scope);

    const setTheme = async (page: Page, theme: "dark" | "light") => {
      const isDark = await page.evaluate(() => document.documentElement.classList.contains("dark"));
      if ((theme === "dark") !== isDark) {
        const label = theme === "light" ? "Switch to light mode" : "Switch to dark mode";
        const mobileBtn = page.locator(`dialog[open] button[title="${label}"]`);
        if (await mobileBtn.count()) await mobileBtn.click();
        else await page.locator(`aside button[title="${label}"]`).click();
        await page.waitForFunction((wantDark) => document.documentElement.classList.contains("dark") === wantDark, theme === "dark");
        await page.waitForTimeout(350);
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      }
    };

    const runBrowser = async (engine: "chrome" | "safari") => {
      const browser = engine === "chrome"
        ? await chromium.launch({ executablePath: findChromeBinary(), headless: true })
        : await webkit.launch({ headless: true });
      const errors: string[] = [];
      try {
        const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: shotsDir ? 2 : 1 });
        const page = await context.newPage();
        page.on("pageerror", (e) => errors.push(e.message));
        page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
        await page.route("https://fonts.googleapis.com/**", (r) => r.fulfill({ status: 200, contentType: "text/css", body: "" }));
        await page.route("https://fonts.gstatic.com/**", (r) => r.fulfill({ status: 200, contentType: "font/woff2", body: "" }));
        await page.goto(server.url.href, { waitUntil: "domcontentloaded" });
        await page.waitForSelector(`aside [data-card-id="${fleetLead.id}"]`);

        if (shotsDir) {
          mkdirSync(shotsDir, { recursive: true });
          const sidebarClip = async () => {
            const box = await page.locator("aside").first().boundingBox();
            return box ? { x: 0, y: 0, width: Math.min(460, Math.ceil(box.width + 60)), height: 900 } : undefined;
          };
          await setTheme(page, "dark");
          await page.screenshot({ path: join(shotsDir, `${prefix}-${engine}-desktop-dark.png`), clip: await sidebarClip() });
          await setTheme(page, "light");
          await page.screenshot({ path: join(shotsDir, `${prefix}-${engine}-desktop-light.png`), clip: await sidebarClip() });
          await setTheme(page, "dark");

          await page.setViewportSize({ width: 390, height: 844 });
          await page.locator('button[aria-label="Open navigation"]').click();
          await page.waitForSelector(`dialog[open] [data-card-id="${fleetLead.id}"]`);
          await page.screenshot({ path: join(shotsDir, `${prefix}-${engine}-phone-dark.png`) });
          await setTheme(page, "light");
          await page.screenshot({ path: join(shotsDir, `${prefix}-${engine}-phone-light.png`) });
          await setTheme(page, "dark");
          await page.locator('dialog[open] button[aria-label="Close navigation"]').click();
          await page.waitForSelector("dialog[open]", { state: "detached" });
          await page.setViewportSize({ width: 1440, height: 900 });
          await page.waitForSelector(`aside [data-card-id="${fleetLead.id}"]`);
        }

        if (!baselineDist) {
          const desktopState = await inspectScope(page, "aside");
          assert.deepEqual(desktopState, {
            fleet: { texts: ["Fleet", "Automatic"], title: "Fleet · Automatic", cards: [fleetLead.id, fleetFollow.id], projects: [] },
            cleo: { texts: ["Cleo", "P620"], title: "Cleo · P620", cards: [cleoActive.id], projects: [] },
            multi: { texts: ["Platform"], title: "Platform", cards: [], projects: ["cleo", "fleet-v4"] },
            legacy: { texts: ["Legacy", "Not configured"], title: "Legacy · Not configured", cards: [legacyCard.id], projects: [] },
            research: { texts: ["Research"], title: "Research", cards: [], projects: [] },
            firstmateProject: { texts: ["Fleet v4", "Automatic"], title: "Fleet v4 · Automatic", cards: [fmCard.id] },
            fits: true,
            railAligned: true,
            overflow: false,
          }, `${engine} desktop sidebar state`);

          await page.locator('aside button[data-lane-id="fleet"]').click();
          await page.waitForFunction(() => document.querySelector("main header")?.textContent?.includes("Lane configuration") && document.querySelector("main h1")?.textContent === "Fleet");

          await page.locator('aside button[aria-label="Collapse Fleet"]').click();
          await page.waitForFunction((id) => Boolean(document.querySelector(`aside [data-card-id="${id}"]`)?.closest("[inert]")), fleetLead.id);
          await page.locator('aside button[aria-label="Expand Fleet"]').click();
          await page.waitForFunction((id) => !document.querySelector(`aside [data-card-id="${id}"]`)?.closest("[inert]"), fleetLead.id);

          await page.locator('aside button[aria-label="Collapse project Cleo"]').click();
          await page.waitForFunction((id) => Boolean(document.querySelector(`aside [data-card-id="${id}"]`)?.closest("[inert]")), multiCleo.id);
          assert.equal(await page.evaluate((id) => Boolean(document.querySelector(`aside [data-card-id="${id}"]`)?.closest("[inert]")), multiFleet.id), false, "Sibling project in two-project lane stays expanded");
          await page.locator('aside button[aria-label="Expand project Cleo"]').click();
          await page.waitForFunction((id) => !document.querySelector(`aside [data-card-id="${id}"]`)?.closest("[inert]"), multiCleo.id);

          await page.evaluate(() => {
            localStorage.setItem("fleet-navigation-v1", JSON.stringify({ 'project:["fleet","fleet-v4"]': false }));
          });
          await page.reload({ waitUntil: "domcontentloaded" });
          await page.waitForSelector(`aside [data-card-id="${fleetLead.id}"]`);
          assert.equal(await page.evaluate((id) => Boolean(document.querySelector(`aside [data-card-id="${id}"]`)?.closest("[inert]")), fleetLead.id), false, "Stale collapsed project pref does not hide cards in a single-project lane");

          await page.locator('aside button[aria-label="Workspace options"]').click();
          await page.locator('aside button[role="menuitemcheckbox"]').click();
          await page.waitForSelector(`aside [data-card-id="${fleetClosedOther.id}"]`);

          const withClosed = await inspectScope(page, "aside");
          assert.deepEqual(withClosed.fleet, { texts: ["Fleet"], title: "Fleet", cards: [], projects: ["docs-site", "fleet-v4"] }, "Showing closed cards restores project rows when a second project becomes visible");
          assert.equal(withClosed.cleo.title, "Cleo · P620");
          assert.deepEqual(withClosed.cleo.projects, []);
          assert.equal(withClosed.cleo.cards.length, 11, "1 active + 10 paginated closed cards directly under flattened Cleo lane");
          assert.equal(await page.evaluate((id) => Boolean(document.querySelector(`aside [data-card-id="${id}"]`)), cleoClosed[0]!), false, "11th closed card is paginated behind Show older");

          await page.locator('aside li:has(> div > button[data-lane-id="cleo"]) button:has-text("Show older…")').click();
          await page.waitForSelector(`aside [data-card-id="${cleoClosed[0]!}"]`);
          assert.equal((await inspectScope(page, "aside")).cleo.cards.length, 12, "Show older loads remaining closed cards under flattened lane");

          await page.locator('aside button[aria-label="Workspace options"]').click();
          await page.locator('aside button[role="menuitemcheckbox"]').click();
          await page.waitForFunction((id) => !document.querySelector(`aside [data-card-id="${id}"]`), fleetClosedOther.id);
          assert.deepEqual((await inspectScope(page, "aside")).fleet, { texts: ["Fleet", "Automatic"], title: "Fleet · Automatic", cards: [fleetLead.id, fleetFollow.id], projects: [] }, "Hiding closed cards re-flattens single-project lane");

          await page.setViewportSize({ width: 390, height: 844 });
          await page.locator('button[aria-label="Open navigation"]').click();
          await page.waitForSelector(`dialog[open] [data-card-id="${fleetLead.id}"]`);
          const mobileState = await inspectScope(page, "dialog[open]");
          assert.deepEqual(mobileState, desktopState, `${engine} mobile drawer matches desktop hierarchy and fits without overflow`);
        }

        assert.deepEqual(errors, [], `${engine} browser errors`);
      } finally {
        await browser.close();
      }
    };

    const engines: Array<"chrome" | "safari"> = shotsDir ? ["chrome", "safari"] : ["chrome"];
    for (const engine of engines) await runBrowser(engine);
    console.log(`PASS: Single-project lanes flattened, multi-project lanes and First Mate kept project rows, collapse/pagination/rollups verified (${engines.join(", ")}).`);
  } finally {
    server.stop(true);
    await runtime.stop();
    runtime.cards.close();
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
