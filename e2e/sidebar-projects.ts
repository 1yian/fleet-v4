import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { findChromeBinary } from "./cdp.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-sidebar-projects-")), shots = process.argv[2];
try {
  const runtime = await createFleetInstance({ fleetHome: home, startScheduler: false, peerDiscovery: () => [] });
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  try {
    const { configStore, cards } = runtime;
    configStore.upsertHost({ id: "p620", label: "P620", sshTarget: null, fleetHome: "~/.fleet-v4", enabled: true, tags: [], maxConcurrentWorkers: 4, heavyCommandSlots: 2 });
    for (const [id, name] of [["fleet-v4", "Fleet v4"], ["cleo", "Cleo"], ["docs-site", "Docs Site"]] as const) {
      configStore.upsertRepo({ id, name, source: `https://github.com/example/${id}`, path: join(configStore.reposDir, id), mergePolicy: id === "cleo" ? "ask_always" : "auto", hostId: id === "cleo" ? "p620" : "", baseBranch: "main", cowPaths: ["node_modules"], startupScript: "" });
    }
    const guidance = "**Testing**\n\nUse vendor test environments only. Keep credentials scoped to this project.\n\n**Delivery**\n\nOpen a pull request with evidence. Get captain approval before merging, then watch the deployment.";
    configStore.saveProjectCharter("cleo", guidance);
    cards.create({ mate: "firstmate", project: "fleet-v4", title: "Review the new sidebar", body: "Review navigation", state: "held", holder: "captain" });
    const lead = cards.create({ mate: "firstmate", project: "fleet-v4", title: "Improve chat navigation", body: "Navigation task", state: "running", holder: "worker" });
    const follow = cards.create({ mate: "firstmate", project: "fleet-v4", title: "Check the phone layout", body: "Follow-up task", needs: [lead.id] });
    const active = cards.create({ mate: "firstmate", project: "cleo", title: "Review test call results", body: "Check voice quality", state: "held", holder: "captain" });
    cards.create({ mate: "firstmate", project: "cleo", title: "Reduce inbound latency", body: "Check the voice pipeline", state: "running", holder: "worker" });
    const archived = Array.from({ length: 21 }, (_, i) => cards.create({ mate: "firstmate", project: "cleo", title: `Archived task ${i + 1}`, body: "History item", state: i % 2 ? "done" : "canceled" }));
    cards.create({ mate: "firstmate", title: "Plan next week", body: "Priorities", state: "held" });
    if (shots) {
      mkdirSync(shots, { recursive: true });
      const capture = Bun.spawn(["bun", "e2e/screenshot.ts", server.url.href, join(shots, "page.png"), "[data-ready]"], { stdout: "inherit", stderr: "inherit" });
      assert.equal(await capture.exited, 0);
    }
    const browser = await chromium.launch({ executablePath: findChromeBinary(), headless: true });
    const errors: string[] = [];
    try {
      for (const width of [1440, 390]) for (const theme of ["light", "dark"]) {
        const phone = width === 390;
        const page = await browser.newPage({ viewport: { width, height: phone ? 844 : 960 }, reducedMotion: "reduce" });
        page.on("pageerror", e => errors.push(e.message));
        page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
        await page.addInitScript(value => localStorage.setItem("fleet-theme", value), theme);
        await page.route("https://fonts.googleapis.com/**", route => route.fulfill({ contentType: "text/css", body: "" }));
        await page.goto(server.url.href, { waitUntil: "domcontentloaded" });
        const snap = async (name: string) => {
          if (shots) await page.screenshot({ path: join(shots, `${name}-${width}-${theme}.png`), animations: "disabled" });
        };
        const sidebar = page.locator(phone ? "dialog[open]" : "aside");
        if (phone) await page.getByRole("button", { name: "Open navigation" }).click();
        const tree = sidebar.getByRole("navigation", { name: "Projects and cards" });
        await tree.locator(`[data-card-id="${active.id}"]`).waitFor();
        assert.deepEqual(await tree.locator(":scope > ul > li > div > [data-project-id]").evaluateAll(rows => rows.map(row => row.getAttribute("data-project-id"))), ["cleo", "docs-site", "fleet-v4"]);
        assert.equal(await sidebar.locator("[data-lane-id]").count(), 0);
        assert.equal(await tree.evaluate(root => root.scrollWidth <= root.clientWidth), true);
        const fleet = tree.locator('li:has(> div > button[data-project-id="fleet-v4"])');
        assert.deepEqual(await fleet.locator("li[data-card-id]").evaluateAll(rows => rows.map(row => row.getAttribute("data-card-id"))), [lead.id, follow.id, "c-1"]);
        assert.equal(await tree.getByText("No project", { exact: true }).count(), 1);
        assert.equal(await tree.getByText(archived[0]!.title, { exact: true }).count(), 0);
        await snap("sidebar");
        await fleet.getByRole("button", { name: "Collapse project Fleet v4" }).click();
        await fleet.locator("ul[inert]").waitFor({ state: "attached" });
        await fleet.getByRole("button", { name: "Expand project Fleet v4" }).click();
        await tree.locator('button[data-project-id="cleo"]').click();
        await page.getByRole("heading", { name: "Cleo", exact: true }).waitFor();
        await snap("workspace");
        await page.getByRole("button", { name: "Project settings" }).click();
        await page.getByText("Project charter", { exact: true }).waitFor();
        await page.getByText("Use vendor test environments only.", { exact: false }).waitFor();
        assert(await page.getByText(/Merges require your approval/u).isVisible());
        assert(await page.locator("main").evaluate(root => [...root.querySelectorAll("section")].every(node => node.scrollWidth <= node.clientWidth + 1)));
        await snap("charter");
        await page.getByRole("button", { name: "Edit instructions" }).click();
        const editor = page.getByLabel("Cleo instructions");
        assert.equal(await editor.inputValue(), guidance);
        await snap("editor");
        if (theme === "dark" && phone) {
          const edited = `${guidance}\n\nInclude smoke check results.`;
          await editor.fill(edited);
          await page.getByRole("button", { name: "Save instructions" }).click();
          await page.getByText("Instructions saved.").waitFor();
          await page.getByRole("button", { name: "Fleet v4", exact: true }).click();
          await page.getByText("Add project rules", { exact: false }).waitFor();
          await page.getByRole("button", { name: "Cleo", exact: true }).click();
          await page.getByText("Include smoke check results.").waitFor();
          assert.equal(readFileSync(join(home, "charters/projects/cleo.md"), "utf8"), edited);
        }
        if (!phone) {
          await sidebar.getByRole("button", { name: "Workspace options" }).click();
          await sidebar.getByRole("menuitemcheckbox").click();
          const group = tree.locator('li:has(> div > button[data-project-id="cleo"])');
          assert.equal(await group.locator("li[data-card-id]").count(), 12);
          await group.getByRole("button", { name: "Show older…" }).click();
          assert.equal(await group.locator("li[data-card-id]").count(), 22);
        }
        await page.close();
      }
      assert.deepEqual(errors, [], "Browser errors");
    } finally { await browser.close(); }
    console.log("PASS: Project workspace, collapse, history pagination and charter editing across desktop and phone themes.");
  } finally { server.stop(true); await runtime.stop(); runtime.cards.close(); }
} finally { rmSync(home, { recursive: true, force: true }); }
