import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { CdpPage } from "./cdp.ts";

type Rect = { top: number; bottom: number; left: number; width: number; height: number };
type SidebarSnapshot = {
  headerRect: Rect;
  navRect: Rect;
  footerRect: Rect;
  workspaceHeadingRect: Rect;
  lastCardRect: Rect;
  scrollRect: Rect & { scrollTop: number; scrollHeight: number; clientHeight: number };
  scrollableCount: number;
  dialogScrollable: boolean;
  docScrollable: boolean;
};

const home = mkdtempSync(join(tmpdir(), "fleet-sidebar-scroll-"));
try {
  const runtime = await createFleetInstance({ fleetHome: home, startScheduler: false, peerDiscovery: () => [] });
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  let page: CdpPage | undefined;
  try {
    const local = runtime.configStore.getLocalHost();
    for (const [id, name] of [["fleet-v4", "Fleet v4"], ["billing-api", "Billing API"]] as const) {
      const repoPath = join(home, id);
      runtime.configStore.upsertRepo({ id, name, source: repoPath, path: repoPath, hostId: local.id, baseBranch: "main", cowPaths: [], startupScript: "" });
    }
    runtime.configStore.upsertLane({ id: "infra", name: "Infra Mate", allowedRepos: ["billing-api"], parentMateId: "firstmate", description: "Infra", tier: "orchestrator" });

    for (let i = 0; i < 24; i++) {
      const card = runtime.cards.create({
        id: `c-${301 + i}`,
        mate: i < 12 ? "firstmate" : "infra",
        project: i < 12 ? "fleet-v4" : "billing-api",
        title: `Sidebar scroll verification item ${i + 1}`,
        body: `Fixture card ${i + 1}`,
        state: i === 1 ? "held" : "queued",
        holder: i === 1 ? "captain" : undefined,
      });
      if (i === 0) runtime.cards.claimCard(card.id);
    }

    page = await CdpPage.launch({ userDataDir: join(home, "chrome"), desktopMouse: true });

    const measure = (mobile: boolean) => page!.eval<SidebarSnapshot>(`(() => {
      const root = document.querySelector(${JSON.stringify(mobile ? "dialog[open] aside" : ".fleet-sidebar-shell aside")});
      if (!root) throw new Error("Sidebar missing");
      const rect = (el) => {
        const r = el.getBoundingClientRect();
        return { top: Math.round(r.top * 10) / 10, bottom: Math.round(r.bottom * 10) / 10, left: Math.round(r.left * 10) / 10, width: Math.round(r.width * 10) / 10, height: Math.round(r.height * 10) / 10 };
      };
      const header = root.firstElementChild;
      const footer = root.lastElementChild;
      const nav = root.querySelector('nav[aria-label="Main navigation"]');
      const scrollEl = root.querySelector('[data-sidebar-scroll="workspace"]');
      const heading = Array.from(root.querySelectorAll('span')).find((s) => s.textContent?.trim() === 'Workspace');
      const cards = root.querySelectorAll('[data-card-id]');
      const lastCard = cards[cards.length - 1];
      const scrollableCount = [root, ...root.querySelectorAll('*')].filter((el) => {
        const oy = getComputedStyle(el).overflowY;
        return (oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 1;
      }).length;
      const dlg = document.querySelector('dialog[open]');
      return {
        headerRect: rect(header),
        navRect: rect(nav),
        footerRect: rect(footer),
        workspaceHeadingRect: rect(heading),
        lastCardRect: rect(lastCard),
        scrollRect: { ...rect(scrollEl), scrollTop: Math.round(scrollEl.scrollTop), scrollHeight: scrollEl.scrollHeight, clientHeight: scrollEl.clientHeight },
        scrollableCount,
        dialogScrollable: dlg ? dlg.scrollHeight > dlg.clientHeight + 1 : false,
        docScrollable: document.documentElement.scrollHeight > document.documentElement.clientHeight + 1,
      };
    })()`);

    const setScroll = (mobile: boolean, pos: "top" | "mid" | "bottom") => page!.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(mobile ? 'dialog[open] aside [data-sidebar-scroll="workspace"]' : '.fleet-sidebar-shell aside [data-sidebar-scroll="workspace"]')});
      const max = el.scrollHeight - el.clientHeight;
      el.scrollTop = ${JSON.stringify(pos)} === "top" ? 0 : ${JSON.stringify(pos)} === "mid" ? Math.round(max * 0.5) : max;
    })()`);

    const verifyMode = async (label: string, mobile: boolean) => {
      const top = await measure(mobile);
      assert.equal(top.scrollableCount, 1, `${label}: expected exactly one vertical scroll container`);
      assert.equal(top.docScrollable, false, `${label}: document must not scroll`);
      assert.equal(top.dialogScrollable, false, `${label}: mobile dialog must not scroll`);
      assert(top.scrollRect.scrollHeight > top.scrollRect.clientHeight + 100, `${label}: workspace must overflow to test scrolling`);

      await setScroll(mobile, "mid");
      const mid = await measure(mobile);
      assert.deepEqual(mid.headerRect, top.headerRect, `${label}: header must stay pinned at mid scroll`);
      assert.deepEqual(mid.navRect, top.navRect, `${label}: Main navigation must stay pinned at mid scroll`);
      assert.deepEqual(mid.footerRect, top.footerRect, `${label}: footer must stay pinned at mid scroll`);
      assert(mid.scrollRect.scrollTop > 50, `${label}: Workspace must scroll`);
      assert(mid.workspaceHeadingRect.top < top.workspaceHeadingRect.top, `${label}: Workspace heading must scroll inside Workspace container`);

      await setScroll(mobile, "bottom");
      const bottom = await measure(mobile);
      assert.deepEqual(bottom.headerRect, top.headerRect, `${label}: header must stay pinned at bottom scroll`);
      assert.deepEqual(bottom.navRect, top.navRect, `${label}: Main navigation must stay pinned at bottom scroll`);
      assert.deepEqual(bottom.footerRect, top.footerRect, `${label}: footer must stay pinned at bottom scroll`);
      assert(bottom.lastCardRect.bottom <= bottom.scrollRect.bottom + 0.5, `${label}: last card row must not clip past scroll container bottom`);
      assert(bottom.lastCardRect.bottom <= bottom.footerRect.top + 0.5, `${label}: last card row must stay above footer`);

      await setScroll(mobile, "top");
    };

    await page.setViewport(1440, 900);
    await page.goto(server.url.href);
    await page.waitForSelector('.fleet-sidebar-shell aside [data-card-id="c-324"]');

    await verifyMode("desktop-dark", false);

    await page.clickSelector('.fleet-sidebar-shell aside button[title="Switch to light mode"]');
    await page.waitFor('!document.documentElement.classList.contains("dark")', "light mode applied");
    await verifyMode("desktop-light", false);

    await page.setViewport(390, 844);
    await page.waitFor('innerWidth === 390', "phone viewport");
    await page.clickSelector('button[aria-label="Open navigation"]');
    await page.waitForSelector('dialog[open] aside [data-card-id="c-324"]');
    await page.waitFor('document.querySelector("dialog[open] aside")?.getBoundingClientRect().left === 0', "mobile sidebar fully open");
    await verifyMode("phone-light", true);

    await page.clickSelector('dialog[open] aside button[title="Switch to dark mode"]');
    await page.waitFor('document.documentElement.classList.contains("dark")', "dark mode applied");
    await verifyMode("phone-dark", true);

    assert.deepEqual(page.errors, [], "Browser errors");
    console.log("PASS: Sidebar pins header and primary nav while only Workspace scrolls across desktop and phone in dark and light themes.");
  } finally {
    await page?.close();
    server.stop(true);
    await runtime.stop();
    runtime.cards.close();
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
