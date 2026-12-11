import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { CdpPage } from "./cdp.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-sidebar-toggle-"));
try {
  const runtime = await createFleetInstance({ fleetHome: home, startScheduler: false, peerDiscovery: () => [] });
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  let page: CdpPage | undefined;
  try {
    const local = runtime.configStore.getLocalHost();
    const repoPath = join(home, "demo-app");
    runtime.configStore.upsertRepo({ id: "demo-app", name: "Demo App", source: repoPath, path: repoPath, hostId: local.id, baseBranch: "main", cowPaths: [], startupScript: "" });
    runtime.configStore.upsertLane({ id: "release", name: "Release Mate", allowedRepos: ["demo-app"], parentMateId: "firstmate", description: "Ships releases", tier: "orchestrator" });
    const card = runtime.cards.create({ id: "c-101", mate: "firstmate", project: "demo-app", title: "Polish navigation animation", body: "Verify sidebar toggle alignment" });
    assert(runtime.cards.claimCard(card.id));
    runtime.cards.triggers.add("firstmate", { when: "every:10m", repeat: true, note: "Check deployment health" });

    page = await CdpPage.launch({ userDataDir: join(home, "chrome"), desktopMouse: true });
    await page.setViewport(1440, 900);
    await page.goto(server.url.href);
    await page.waitForSelector('aside button[aria-label="Close sidebar"]');

    const desktopOpen = await page.eval<{
      expanded: string | null;
      title: string | null;
      markTheme: string | null;
      rightHeaderButtons: number;
      openButtons: number;
    }>(`(() => {
      const btn = document.querySelector('aside button[aria-label="Close sidebar"]');
      const header = btn?.parentElement;
      const rightButtons = header?.lastElementChild ? Array.from(header.lastElementChild.querySelectorAll('button')).filter(el => getComputedStyle(el).display !== 'none').length : 0;
      return {
        expanded: btn?.getAttribute('aria-expanded') ?? null,
        title: btn?.getAttribute('title') ?? null,
        markTheme: btn?.querySelector('svg[data-fleet-mark]')?.getAttribute('data-fleet-mark') ?? null,
        rightHeaderButtons: rightButtons,
        openButtons: document.querySelectorAll('main button[aria-label="Open sidebar"]').length,
      };
    })()`);
    assert.deepEqual(desktopOpen, {
      expanded: "true",
      title: "Close sidebar (Cmd+B)",
      markTheme: "dark",
      rightHeaderButtons: 1,
      openButtons: 0,
    }, "Desktop open sidebar header uses Meridian mark and omits the old close button");

    await page.eval(`(() => {
      window.__flights = [];
      const mo = new MutationObserver(() => {
        const el = document.querySelector('[data-fleet-mark-flight]');
        if (el) window.__flights.push(el.getAttribute('data-fleet-mark-flight'));
      });
      mo.observe(document.body, { childList: true, subtree: true });
    })()`);

    await page.clickSelector('aside button[aria-label="Close sidebar"]');
    await page.waitFor('document.querySelector("aside")?.closest("[inert]")?.getBoundingClientRect().width === 0 && !document.querySelector("[data-fleet-mark-flight]")', "sidebar collapsed and flight finished");
    const closeFlights = await page.eval<string[]>(`window.__flights`);
    assert(closeFlights.includes("close"), `Expected close flight animation, saw: ${JSON.stringify(closeFlights)}`);

    const desktopCollapsed = await page.eval<{
      expanded: string | null;
      title: string | null;
      markTheme: string | null;
      opacity: string | null;
    }>(`(() => {
      const btn = document.querySelector('main button[aria-label="Open sidebar"]');
      const svg = btn?.querySelector('svg[data-fleet-mark]');
      return {
        expanded: btn?.getAttribute('aria-expanded') ?? null,
        title: btn?.getAttribute('title') ?? null,
        markTheme: svg?.getAttribute('data-fleet-mark') ?? null,
        opacity: svg ? getComputedStyle(svg).opacity : null,
      };
    })()`);
    assert.deepEqual(desktopCollapsed, {
      expanded: "false",
      title: "Open sidebar (Cmd+B)",
      markTheme: "dark",
      opacity: "1",
    }, "Collapsed header shows the Meridian open button");

    const measureOpenMark = () => page!.eval<{ left: number; top: number; width: number; height: number }>(`(() => {
      const r = document.querySelector('main header button[aria-label="Open sidebar"] svg[data-fleet-mark]').getBoundingClientRect();
      return { left: Math.round(r.left * 10) / 10, top: Math.round(r.top * 10) / 10, width: Math.round(r.width * 10) / 10, height: Math.round(r.height * 10) / 10 };
    })()`);

    const openViaSidebar = async (action: () => Promise<void>) => {
      await page!.clickSelector('main button[aria-label="Open sidebar"]');
      await page!.waitFor('!document.querySelector("aside")?.closest("[inert]") && !document.querySelector("[data-fleet-mark-flight]")', "sidebar reopened");
      await action();
      await page!.clickSelector('aside button[aria-label="Close sidebar"]');
      await page!.waitFor('document.querySelector("aside")?.closest("[inert]")?.getBoundingClientRect().width === 0 && !document.querySelector("[data-fleet-mark-flight]")', "sidebar re-collapsed");
    };

    const rects: Record<string, { left: number; top: number; width: number; height: number }> = {};
    rects.chat = await measureOpenMark();

    await openViaSidebar(async () => {
      await page!.clickText('aside nav[aria-label="Main navigation"] button', /\bInbox\b/u);
      await page!.waitFor('document.querySelector("main h1")?.textContent === "Inbox"', "Inbox heading");
    });
    rects.inbox = await measureOpenMark();

    await openViaSidebar(async () => {
      await page!.clickText('aside nav[aria-label="Main navigation"] button', /^\s*Routines\s*$/u);
      await page!.waitFor('document.querySelector("main h1")?.textContent === "Routines"', "Routines heading");
    });
    rects.routines = await measureOpenMark();

    await openViaSidebar(async () => {
      await page!.clickText('aside button', /^\s*Settings\s*$/u);
      await page!.waitFor('document.querySelector("main h1")?.textContent === "Settings"', "Settings heading");
    });
    rects.settings = await measureOpenMark();

    await openViaSidebar(async () => {
      await page!.clickSelector('aside [data-card-id="c-101"] button[title]');
      await page!.waitFor('document.querySelector("main h1")?.textContent?.includes("Polish navigation animation")', "Card heading");
    });
    rects.card = await measureOpenMark();

    await openViaSidebar(async () => {
      await page!.clickSelector('aside button[title="Release Mate"]');
      await page!.waitFor('document.querySelector("main header h1")?.textContent === "Release Mate"', "Lane heading");
    });
    rects.lane = await measureOpenMark();

    await openViaSidebar(async () => {
      await page!.clickSelector('aside button[data-project-id="demo-app"]');
      await page!.waitFor('document.querySelector("main header")?.textContent?.includes("Project configuration")', "Project heading");
    });
    rects.project = await measureOpenMark();

    for (const [viewName, rect] of Object.entries(rects)) {
      assert.deepEqual(rect, rects.chat, `Meridian mark position mismatch on ${viewName}: ${JSON.stringify(rect)} vs chat ${JSON.stringify(rects.chat)}`);
    }

    const allFlights = await page.eval<string[]>(`window.__flights`);
    assert(allFlights.includes("open"), `Expected open flight animation, saw: ${JSON.stringify(allFlights)}`);

    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "b", code: "KeyB", modifiers: 4 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "b", code: "KeyB", modifiers: 4 });
    await page.waitFor('!document.querySelector("aside")?.closest("[inert]") && !document.querySelector("[data-fleet-mark-flight]")', "Cmd+B reopens sidebar");

    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "\\", code: "Backslash", modifiers: 4 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "\\", code: "Backslash", modifiers: 4 });
    await page.waitFor('document.querySelector("aside")?.closest("[inert]")?.getBoundingClientRect().width === 0 && !document.querySelector("[data-fleet-mark-flight]")', "Cmd+\\ closes sidebar");

    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "\\", code: "Backslash", modifiers: 4 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "\\", code: "Backslash", modifiers: 4 });
    await page.waitFor('!document.querySelector("aside")?.closest("[inert]") && !document.querySelector("[data-fleet-mark-flight]")', "Cmd+\\ reopens sidebar");

    await page.eval(`document.body.focus()`);
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab" });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab" });
    await page.waitFor('document.activeElement?.getAttribute("aria-label") === "Close sidebar"', "Tab focuses Close sidebar");
    const focusOutline = await page.eval<{ focusVisible: boolean; outlineWidth: string }>(`(() => {
      const el = document.activeElement;
      return { focusVisible: el.matches(':focus-visible'), outlineWidth: getComputedStyle(el).outlineWidth };
    })()`);
    assert.deepEqual(focusOutline, { focusVisible: true, outlineWidth: "2px" }, "Visible focus ring on Close sidebar");

    await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await page.send("Input.dispatchKeyEvent", { type: "char", text: "\r", unmodifiedText: "\r", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await page.waitFor('document.activeElement?.getAttribute("aria-label") === "Open sidebar"', "Enter collapses and transfers focus to Open sidebar");
    const openFocusOutline = await page.eval<{ focusVisible: boolean; outlineWidth: string }>(`(() => {
      const el = document.activeElement;
      return { focusVisible: el.matches(':focus-visible'), outlineWidth: getComputedStyle(el).outlineWidth };
    })()`);
    assert.deepEqual(openFocusOutline, { focusVisible: true, outlineWidth: "2px" }, "Visible focus ring on Open sidebar");

    await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await page.send("Input.dispatchKeyEvent", { type: "char", text: "\r", unmodifiedText: "\r", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await page.waitFor('document.activeElement?.getAttribute("aria-label") === "Close sidebar"', "Enter reopens and returns focus to Close sidebar");

    await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await page.eval(`window.__flights = []`);
    await page.clickSelector('aside button[aria-label="Close sidebar"]');
    await page.waitFor('document.querySelector("aside")?.closest("[inert]")?.getBoundingClientRect().width === 0', "reduced motion closes sidebar");
    await page.clickSelector('main button[aria-label="Open sidebar"]');
    await page.waitFor('!document.querySelector("aside")?.closest("[inert]")', "reduced motion opens sidebar");
    assert.deepEqual(await page.eval<string[]>(`window.__flights`), [], "prefers-reduced-motion skips flight animation");

    await page.clickSelector('aside button[title="Switch to light mode"]');
    await page.waitFor('document.querySelector("aside svg[data-fleet-mark]")?.getAttribute("data-fleet-mark") === "light"', "light theme mark in sidebar");
    await page.clickSelector('aside button[aria-label="Close sidebar"]');
    await page.waitFor('document.querySelector("main header svg[data-fleet-mark]")?.getAttribute("data-fleet-mark") === "light" && document.querySelector("aside")?.closest("[inert]")?.getBoundingClientRect().width === 0', "light theme mark in collapsed header");
    assert.deepEqual(await measureOpenMark(), rects.chat, "Light mode mark keeps identical coordinates");

    await page.setViewport(390, 844);
    await page.waitFor('innerWidth === 390', "mobile viewport");
    const mobileHidden = await page.eval<boolean>(`(() => {
      const btn = document.querySelector('main button[aria-label="Open sidebar"]');
      return !btn || getComputedStyle(btn).display === 'none';
    })()`);
    assert.equal(mobileHidden, true, "Desktop Open sidebar mark is hidden on mobile");
    await page.clickSelector('button[aria-label="Open navigation"]');
    await page.waitForSelector('dialog[open] button[aria-label="Close navigation"]');
    assert.equal(await page.eval<number>(`document.querySelectorAll('dialog[open] button[aria-label="Close sidebar"]').length`), 0, "Mobile drawer does not hijack brand button for desktop collapse");
    await page.clickSelector('dialog[open] button[aria-label="Close navigation"]');
    await page.waitFor('!document.querySelector("dialog[open]")', "Mobile drawer closes with X button");

    assert.deepEqual(page.errors, [], "Browser errors");
    console.log("PASS: Meridian mark toggles desktop sidebar with flight animation, shortcuts, focus handoff, reduced-motion, mobile preservation, and pixel-exact alignment across all 7 views.");
  } finally {
    await page?.close();
    server.stop(true);
    await runtime.stop();
    runtime.cards.close();
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
