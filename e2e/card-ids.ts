import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { chromium, webkit } from "playwright";
import { readReport } from "../src/board/types.ts";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { findChromeBinary } from "./cdp.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-card-ids-"));
const runtime = await createFleetInstance({ fleetHome: home, startScheduler: false, peerDiscovery: () => [] });
const shots = process.env.FLEET_SHOTS_DIR, baseline = process.env.FLEET_BASELINE_WEB_DIST;
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0, webDistDir: baseline });
const url = `http://127.0.0.1:${server.port}`, mate = "firstmate", project = "Storefront";
const token = runtime.mintAxiToken({ role: "mate", mateId: mate });
const cli = async (...args: string[]) => {
  const cmd = Bun.spawn([process.execPath, "src/cli.ts", "card", ...args], {
    env: { ...process.env, FLEET_HOME: home, FLEET_API_URL: url, FLEET_AXI_TOKEN: token }, stdout: "pipe", stderr: "inherit",
  });
  const output = await new Response(cmd.stdout).text();
  assert.equal(await cmd.exited, 0, output);
  return output;
};
try {
  runtime.configStore.upsertRepo({ id: project, name: project, source: home, path: home, hostId: runtime.configStore.getLocalHost().id, baseBranch: "main", cowPaths: [], startupScript: "" });
  const review = (id: string, title: string, body: string) => runtime.cards.create({
    id, mate, project, title, body, state: "held", holder: "captain",
    cardUi: { summary: body, uiState: {}, openui: `root = Col([Markdown(${JSON.stringify(body)}), Button("Approve", @ToAssistant("Approved"))])` },
  });
  const release = review("c-42", "Approve the checkout rollout", "Start with 10% of shoppers, then expand once the payment checks pass.");
  const copy = review("c-43", "Review the delivery estimate", "Show an arrival date instead of a shipping speed at checkout.");
  const receipt = review("c-44", "Publish the new receipt", "Include a link to track the order in the confirmation email.");
  runtime.cards.updateExecution(release.id, { prUrl: "https://github.com/acme/store/pull/42" });
  runtime.cards.create({ id: "c-45", mate, project, title: "Release the checkout update", body: "Ship after both approvals.", needs: [release.id, copy.id] });
  if (!shots) for (let i = 100; i < 132; i++) runtime.cards.create({ id: `c-${i}`, mate, project, title: `Archived change ${i}`, body: "Shipped", state: "done" });
  const embeds = baseline ? 'CardEmbed("c-42"), CardEmbed("c-43"), CardEmbed("c-44")' : 'CardEmbed("#42"), CardEmbed(43), CardEmbed("c-44")';
  const text = `root = Col([Markdown("I’ve put the checkout decisions in your Inbox. The rollout on card c-42 covers [PR #42](https://github.com/acme/store/pull/42)."), ${embeds}])`;
  runtime.getChatHistory(mate).push(
    { id: "checkout", mateId: mate, role: "assistant", ts: Date.now(), text },
    { id: "checkout-followup", mateId: mate, role: "assistant", ts: Date.now(), text: "Card c-43 has a [delivery log](c-43)." },
  );
  if (shots) {
    mkdirSync(shots, { recursive: true });
    const capture = Bun.spawn([process.execPath, "e2e/screenshot.ts", url, join(shots, "page.png"), "[data-ready]"], { stdout: "inherit", stderr: "inherit" });
    assert.equal(await capture.exited, 0);
  }
  const errors: string[] = [];
  for (const engine of shots ? [chromium, webkit] : [chromium]) {
    const browser = await engine.launch({ executablePath: engine === chromium ? findChromeBinary() : process.env.FLEET_E2E_WEBKIT, slowMo: shots ? 160 : undefined });
    try {
      for (const width of shots ? [1440, 390] : [1440]) for (const theme of shots ? ["light", "dark"] : ["dark"]) {
        const viewport = { width, height: width === 390 ? 844 : 900 };
        const page = await browser.newPage({ viewport, recordVideo: shots ? { dir: home, size: viewport } : undefined });
        page.on("pageerror", (e) => errors.push(e.message));
        page.setDefaultTimeout(8000);
        await page.addInitScript((theme) => localStorage.setItem("fleet-theme", theme), theme);
        const prefix = `${engine.name()}-${width}-${theme}`;
        const shot = async (name: string) => {
          if (shots) await page.screenshot({ path: join(shots, `${prefix}-${name}.png`), animations: "disabled" });
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
        };
        await page.goto(url);
        const stub = page.getByRole("article", { name: release.title });
        await stub.waitFor();
        await page.getByRole("article", { name: copy.title }).getByText(baseline ? "c-43" : "#43").waitFor();
        await page.getByRole("article", { name: receipt.title }).getByText(baseline ? "c-44" : "#44").waitFor();
        assert.equal(await page.getByRole("link", { name: "PR #42" }).getAttribute("href"), "https://github.com/acme/store/pull/42");
        assert.equal(await page.getByRole("link", { name: "delivery log" }).getAttribute("href"), "c-43");
        if (!baseline) assert.doesNotMatch(await page.locator("main").innerText(), /c-\d+/u);
        await shot("chat");
        await stub.getByRole("button", { name: "Open" }).click();
        const overlay = page.getByRole("dialog", { name: release.title });
        await overlay.getByText(baseline ? "c-42" : "#42", { exact: true }).waitFor();
        await shot("overlay");
        await overlay.getByRole("button", { name: "Close", exact: true }).click();
        await overlay.waitFor({ state: "hidden" });
        if (width === 390) await page.getByRole("button", { name: "Open navigation" }).click();
        const nav = page.locator("aside:visible"), needs = nav.getByRole("button", { name: /^Open prerequisite /u });
        await needs.first().waitFor();
        if (!baseline) {
          assert.deepEqual(await needs.allTextContents(), ["#42", "#43"]);
          assert.match(await nav.locator('[data-card-id="c-42"] button[title]').first().getAttribute("title") ?? "", /^#42 · Approve/u);
        }
        await shot("sidebar");
        await nav.getByRole("button", { name: /^Inbox\b/u }).click();
        const row = page.getByRole("article", { name: release.title });
        await row.waitFor();
        if (!baseline) await row.getByText("#42", { exact: true }).waitFor();
        await shot("inbox");
        await page.keyboard.press("Control+k");
        const search = page.getByRole("combobox", { name: "Search commands" });
        if (!baseline) {
          await search.fill("c-4");
          await page.getByText("No matching commands", { exact: true }).waitFor();
          for (const query of ["c-42", "42", "#42"]) {
            await search.fill(query);
            await page.getByRole("option", { selected: true, name: /^#42 · Approve/u }).waitFor();
          }
        } else await search.fill("c-42");
        await shot("palette");
        await search.press("Enter");
        await page.locator("main header").first().getByText(baseline ? "c-42" : "#42", { exact: true }).waitFor();
        await shot("detail");
        await page.close();
        if (shots) await page.video()!.saveAs(join(shots, `${prefix}.webm`));
      }
    } finally { await browser.close(); }
  }
  assert.deepEqual(errors, []);
  assert.equal(runtime.getChatHistory(mate).find((m) => m.id === "checkout")?.text, text);
  for (const id of ["42", "#42", "c-42"]) {
    const detail = await cli(id);
    assert.match(detail, /id: "#42"/u);
    assert.match(detail, /#45 \(waiting\)/u);
    assert.doesNotMatch(detail, /c-\d+/u);
  }
  assert.match(await cli("update", "#43", "--title", "Updated estimate"), /Updated card #43/u);
  assert.equal(runtime.cards.get("c-43")?.title, "Updated estimate");
  assert.match(await cli("needs", "45", "--add", "#44,c-43,42"), /needs=\[#42, #43, #44\]/u);
  assert.deepEqual(runtime.cards.get("c-45")?.needs, ["c-42", "c-43", "c-44"]);
  const created = await cli("create", "--title", "Follow up on the launch", "--branch-from", "#42", "--needs", "43,#44");
  assert.match(created, /card: "#1"/u);
  assert.match(created, /fleet card update '#1'/u);
  assert.equal(runtime.cards.get("c-1")?.branchFrom, "c-42");
  assert.deepEqual(runtime.cards.get("c-1")?.needs, ["c-43", "c-44"]);
  const linkedProject = async (title: string) => {
    await cli("create", "--title", title);
    return runtime.cards.list().find((card) => card.title === title)?.project;
  };
  assert.equal(await linkedProject("Check PR #42, issues #43 and #44, acme/store#42, acme/store #43 and pull request #44"), null);
  assert.equal(await linkedProject("See [#42](https://github.com/acme/store/issues/42), PR: **#43**, repo #44 and chat anchor #42"), null);
  assert.equal(await linkedProject("Check GitHub issues (#42) and (#43)"), null);
  assert.equal(await linkedProject("Check [GitHub issue #42][ticket] and #43"), null);
  const linkedIssues = "Check [GitHub issue #42][ticket] and #43\n\n[ticket]: https://github.com/acme/store/issues/42";
  const launch = runtime.cards.createInitiativeWithCards({ mate, title: "Checkout launch" }, [release.id, copy.id]);
  await cli("create", "--title", "Check linked issues", "--body", linkedIssues, "--dispatch");
  const dispatchedIssues = runtime.cards.list().find((card) => card.title === "Check linked issues");
  assert.equal(dispatchedIssues?.project, null);
  assert.equal(dispatchedIssues?.initiativeId, null);
  assert.equal(await linkedProject(linkedIssues.replace("GitHub issue #42", "#42")), null);
  const mixed = linkedIssues.replace("and #43", "and card #43");
  assert.equal(await linkedProject(mixed), project);
  assert.equal(runtime.cards.list().find((card) => card.title === mixed)?.initiativeId, launch.id);
  assert.equal(await linkedProject("Check acme/store#42 and (#43)"), null);
  assert.equal(await linkedProject("Check [#42](https://github.com/acme/store/issues/42) and (#43)"), null);
  assert.equal(await linkedProject("Check GitHub issues (#42) and (#43), then review card #44"), project);
  assert.equal(await linkedProject("Review #42"), project);
  assert.equal(await linkedProject("Review card #43 and PR #42"), project);
  assert.equal(await linkedProject("Review c-42"), project);
  const saved = await fetch(`${url}/api/cards/c-42/attachments`, { method: "POST", body: JSON.stringify({ name: "rollout.txt", contentBase64: btoa("Verified") }) });
  assert.equal(saved.status, 200);
  const path = runtime.cards.get("c-42")!.attachments[0]!.url;
  assert.match(path, /^\/api\/attachments\/c-42\//u);
  assert.equal(await (await fetch(url + path)).text(), "Verified");
  const when = `event:card.done project=${project}`;
  const command = "Run fleet card get \\\n  {{event.card.id}} --full";
  const renderedCommand = "Run fleet card get \\\n  c-44 --full";
  const dispatch = runtime.cards.triggers.add({ when, note: command, do: "dispatch", project, body: `${command}\nSee card c-42 and [the log](c-42).` });
  runtime.cards.triggers.add({ when, note: "Landing ready {{event.card.id}}" });
  runtime.cards.triggers.add({ when, note: 'See card c-42. Run fleet "card" get {{event.card.id}} --full' });
  runtime.cards.closeCard(receipt.id, "Card c-44 shipped. See [the log](c-44).\n\n~~~sh\nfleet card get c-44 --full\n~~~");
  runtime.cards.triggers.pollEvents();
  const dispatched = runtime.cards.list().find((card) => card.createdBy === `trigger:${dispatch.id}`);
  assert(dispatched);
  assert.equal(dispatched.title, renderedCommand);
  assert.equal(dispatched.body, `${renderedCommand}\nSee card c-42 and [the log](c-42).`);
  const reportCard = runtime.cards.create({ id: "c-46", mate, project, title: "Report delivery findings", body: "Inspect delivery", state: "running" });
  const worker = runtime.mintAxiToken({ role: "worker", mateId: mate, cardId: reportCard.id, convId: "report-delivery", epoch: reportCard.epoch });
  const report = await runtime.executeAxi(worker, ["report", "--status", "blocked", "--summary", "Waiting on card c-42", "--needs", "See card c-42", "--reply-to", "card c-43", "--evidence", "Reviewed card c-44"]);
  assert.equal(report.exitCode, 0, report.stdout);
  const recorded = runtime.cards.listEntries(reportCard.id).find((entry) => entry.kind === "report");
  assert(recorded);
  assert.equal(recorded.by, "worker:c-46");
  const savedReport = readReport(recorded);
  assert(savedReport);
  assert.equal(savedReport.needs, "See card c-42");
  const full = await runtime.executeAxi(worker, ["card", "--full"]);
  assert.equal(full.exitCode, 0, full.stdout);
  const { entries } = decode(full.stdout) as { entries: { by: string; report: { needs: string; replyTo: string; evidence: string } }[] };
  const shown = entries[0];
  assert(shown);
  assert.equal(shown.by, "worker:#46");
  assert.deepEqual([shown.report.needs, shown.report.replyTo, shown.report.evidence], ["See card #42", "card #43", "Reviewed card #44"]);
  const reportLine = "[fleet] #46 blocked: Waiting on card #42 (card now held) (needs See card #42) (replies card #43)";
  assert((await cli(reportCard.id)).includes(reportLine));
  const notes = runtime.cards.dequeueWakes(mate)?.notes ?? [];
  assert(notes.includes(reportLine));
  assert(notes.includes("Landing ready #44"));
  assert(notes.includes('See card #42. Run fleet "card" get c-44 --full'));
  assert(notes.some((note) => note.startsWith(renderedCommand)));
  const detail = await cli(dispatched.id, "--full");
  assert.match(detail, /c-44 --full/u);
  assert.match(detail, /See card #42 and \[the log\]\(c-42\)\./u);
  const closed = await cli(receipt.id, "--full");
  assert.match(closed, /Card #44 shipped\. See \[the log\]\(c-44\)\./u);
  assert.match(closed, /fleet card get c-44 --full/u);
  console.log("PASS: Card ID aliases, PR and issue context, preserved attachment URLs, chat embeds, overlay, sidebar, Inbox and command search. Zero page errors.");
} finally {
  server.stop(true);
  await runtime.stop();
  runtime.cards.close();
  rmSync(home, { recursive: true, force: true });
}
