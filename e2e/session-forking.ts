import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt, type Message } from "@earendil-works/pi-ai";
import { chromium } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { findChromeBinary } from "./cdp.ts";
import { extractUserText, installFauxE2eProviders } from "./fauxModels.ts";

const shotsDir = process.argv[2];
const chromeExecutable = findChromeBinary();
const home = mkdtempSync(join(tmpdir(), "fleet-session-forking-"));
process.env["HOME"] = home;

function initRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Fleet E2E"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "e2e@example.invalid"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "# Demo App\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
}

async function waitUntil<T>(fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, label: string, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await Bun.sleep(60);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

try {
  const repoDir = join(home, "demo-app");
  initRepo(repoDir);

  const capturedRequests: Array<{ userText: string; provider: string; messages: readonly Message[] }> = [];
  let yieldAttempted = false;
  let zoomChecked = false;
  let forkedWorkerRan = false;
  let sameModelWorkerProvider = "";
  let defaultForkWorkerProvider = "";

  const runtime = await createFleetInstance({
    fleetHome: home,
    startScheduler: true,
    peerDiscovery: () => [],
    beforeStart: (rt) => {
      rt.configStore.update({
        tiers: {
          orchestrator: { chain: ["anthropic/claude-sonnet-5-5:low"] },
          default: { chain: ["openai-codex/gpt-6.2-sol:medium"] },
          quick: { chain: ["openai-codex/gpt-6.1-terra:low"] },
          deep: { chain: ["openai-codex/gpt-6.2-astra:medium"] },
          background: { chain: ["openai-codex/gpt-6.1-terra:low"] },
        },
      });
      rt.router.applyTiers(rt.configStore.get().tiers);
      installFauxE2eProviders(rt.router.models, {
        scenario: (userText, toolResults, ctx) => {
          capturedRequests.push({ userText, provider: ctx.provider, messages: structuredClone(ctx.messages) });
          if (userText.startsWith("Task:\n")) {
            const topic = userText.slice(6).trim().slice(0, 28) || "Forked session";
            return fauxAssistantMessage(JSON.stringify({ title: topic, searchDescription: topic }));
          }
          if (ctx.systemText.includes("Summarize a completed interactive Fleet session fork")) {
            return fauxAssistantMessage("- Implemented PKCE auth spike in forked session.\n- Verified token rotation edge cases.");
          }
          if (userText.includes("Let us design PKCE token rotation")) {
            return fauxAssistantMessage("Sounds good captain. We can keep PKCE state in session storage and rotate refresh tokens atomically.");
          }
          if (userText.includes("[Session Fork - Interactive Feature Session]") && userText.includes("Test yield and zoom")) {
            if (toolResults === 0) {
              yieldAttempted = true;
              return fauxAssistantMessage([fauxToolCall("yield", {}), fauxToolCall("zoom", { id: 0, n: 1 })], { stopReason: "toolUse" });
            }
            zoomChecked = ctx.messages.some((m) => m.role === "toolResult" && m.toolName === "zoom" && JSON.stringify(m.content).includes("Let us design PKCE token rotation"));
            const yieldBlocked = ctx.messages.some((m) => m.role === "toolResult" && m.toolName === "yield" && m.isError && JSON.stringify(m.content).includes("Blocked: yield()"));
            assert(yieldBlocked, "Expected yield() to be blocked at execution time in forked session");
            return fauxAssistantMessage("Verified fork context via zoom(0, 1) and confirmed yield is blocked.\n" + "PKCE rotation detail block. ".repeat(3500));
          }
          if (userText.includes("Post-compaction turn check")) {
            return fauxAssistantMessage("Post-compaction reply ready.");
          }
          if (userText.includes("Spawn a forked crewmate for PKCE audit")) {
            if (toolResults === 0) {
              return fauxAssistantMessage([
                fauxToolCall("bash", { command: 'fleet card create --title "PKCE forked audit" --project demo-app --body "Audit PKCE flow from our discussion" --dispatch --fork' }),
              ], { stopReason: "toolUse" });
            }
            return fauxAssistantMessage("Dispatched forked crewmate for the PKCE audit.");
          }
          if (userText.includes("[Session Fork - Autonomous Worker Handoff]") && userText.includes("Audit PKCE flow")) {
            forkedWorkerRan = true;
            defaultForkWorkerProvider = ctx.provider;
            if (toolResults === 0) {
              return fauxAssistantMessage([
                fauxToolCall("bash", { command: 'fleet-worker report --status done --summary "Completed PKCE audit with inherited context"' }),
              ], { stopReason: "toolUse" });
            }
            return fauxAssistantMessage("Reported done.");
          }
          if (userText.includes("[Session Fork - Autonomous Worker Handoff]") && userText.includes("Same model cache audit")) {
            sameModelWorkerProvider = ctx.provider;
            if (toolResults === 0) {
              return fauxAssistantMessage([
                fauxToolCall("bash", { command: 'fleet-worker report --status done --summary "Completed same-model forked audit"' }),
              ], { stopReason: "toolUse" });
            }
            return fauxAssistantMessage("Reported done.");
          }
          if (userText.includes("[Session Fork - Autonomous Worker Handoff]") && userText.includes("Continue the interactive audit")) {
            if (toolResults === 0) return fauxAssistantMessage([
              fauxToolCall("bash", { command: 'test -f pending.txt && fleet-worker report --status done --summary "Resumed interactive worktree"' }),
            ], { stopReason: "toolUse" });
            return fauxAssistantMessage("Reported done.");
          }
          if (userText.includes("Build the OAuth PKCE modal")) {
            return fauxAssistantMessage("Working on the OAuth PKCE modal in this forked session. Ready for your next tweak, captain.");
          }
          return undefined;
        },
      });
    },
  });

  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  const baseUrl = `http://127.0.0.1:${server.port}`;

  try {
    const local = runtime.configStore.getLocalHost();
    runtime.configStore.upsertRepo({
      id: "demo-app",
      name: "Demo App",
      source: repoDir,
      path: repoDir,
      hostId: local.id,
      cloneHostId: local.id,
      baseBranch: "main",
      cowPaths: [],
      startupScript: "",
    });

    await runtime.sendChatMessage("firstmate", "Let us design PKCE token rotation for the web app.");
    const fmReq = capturedRequests.find((r) => r.userText.includes("Let us design PKCE token rotation"));
    assert(fmReq, "Expected First Mate turn request");
    assert.equal(fmReq.provider, "anthropic", "First Mate should use orchestrator provider");

    const fork1Res = await fetch(`${baseUrl}/api/forks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(fork1Res.status, 201);
    const { fork: fork1 } = (await fork1Res.json()) as { fork: { id: string; title: string; optchatScope: string } };
    assert(fork1.title.length > 0, "Expected auto-named fork title");

    const beforeForkTurnCount = capturedRequests.length;
    await runtime.sendForkMessage(fork1.id, "Test yield and zoom in this fork.");
    const forkTurn1Req = capturedRequests.slice(beforeForkTurnCount).find((r) => r.userText.includes("Test yield and zoom"));
    assert(forkTurn1Req, "Expected fork turn 1 request");

    const fmSystems = fmReq.messages.filter((m) => m.role === "system");
    const forkSystems = forkTurn1Req.messages.filter((m) => m.role === "system");
    assert.equal(fmSystems.length, 1, "First Mate should have 1 leading system message");
    assert.equal(forkSystems.length, 1, "Fork turn 1 must emit ZERO new system diff entries (byte-0 cache preserved)");
    assert.equal(JSON.stringify(forkSystems[0]), JSON.stringify(fmSystems[0]), "Leading system message + tool declarations must be byte-for-byte identical");

    const sharedPrefixLen = fmReq.messages.length;
    assert.equal(
      JSON.stringify(forkTurn1Req.messages.slice(0, sharedPrefixLen)),
      JSON.stringify(fmReq.messages),
      "All pre-fork messages including cloned Fleet snapshots must be byte-for-byte identical",
    );
    const tailUser = forkTurn1Req.messages.at(-1);
    assert(tailUser && tailUser.role === "user");
    assert(!JSON.stringify(tailUser.content).includes("Fleet snapshot UTC "), "Post-fork user turns must not inject First Mate open-card snapshots");
    assert(extractUserText(tailUser).includes("[Session Fork - Interactive Feature Session]"));
    assert(yieldAttempted, "Expected fork to attempt yield");
    assert(zoomChecked, "Expected fork zoom(0, 1) to read inherited First Mate OptChat entry #0");

    const firstMateOptCountBefore = runtime.optchat.memory("firstmate").entries.length;
    assert(runtime.optchat.memory(fork1.optchatScope).entries.length > firstMateOptCountBefore, "Fork OptChat should grow independently of First Mate");

    await runtime.compactFork(fork1.id);
    const beforePostCompact = capturedRequests.length;
    await runtime.sendForkMessage(fork1.id, "Post-compaction turn check");
    const postCompactReq = capturedRequests.slice(beforePostCompact).find((r) => r.userText.includes("Post-compaction turn check"));
    assert(postCompactReq, "Expected post-compaction request");
    const postCompactPrompt = getCurrentSystemPrompt(postCompactReq.messages);
    assert(postCompactPrompt.includes("# Forked Session"), "After compaction, fork should graduate to native fork.md prompt");

    const finishRes = await fetch(`${baseUrl}/api/forks/${fork1.id}/finish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ note: "PKCE design validated", wakeFirstMate: false }),
    });
    assert.equal(finishRes.status, 200);
    const finished = (await finishRes.json()) as { fork: { status: string }; summary: string };
    assert.equal(finished.fork.status, "archived");
    assert(finished.summary.includes("PKCE"), "Expected handback summary");
    const fmChat = runtime.getChatHistory("firstmate");
    assert(fmChat.some((m) => m.forkHandback?.forkId === fork1.id), "Expected quiet fork handback message in First Mate chat");
    assert.equal(runtime.cards.pendingWake(), null, "Quiet handback must not wake First Mate when wakeFirstMate=false");

    const fork2 = await runtime.createInteractiveFork({ title: "Wake test fork" });
    await runtime.finishInteractiveFork(fork2.id, { note: "Please follow up", wakeFirstMate: true });
    assert(runtime.cards.pendingWake() !== null, "Opt-in wakeFirstMate=true must enqueue a First Mate wake");

    const beforeWorkerDispatch = capturedRequests.length;
    await runtime.sendChatMessage("firstmate", "Spawn a forked crewmate for PKCE audit");
    const forkedCard = await waitUntil(
      () => runtime.cards.list().find((c) => c.title === "PKCE forked audit" && c.state === "held" && c.holder === "firstmate"),
      "forked autonomous crewmate finishes and reports done",
    );
    assert(forkedWorkerRan, "Expected forked autonomous worker to run");
    assert(forkedCard.forkMeta, "Expected card.forkMeta to be persisted");
    assert.equal(defaultForkWorkerProvider, "openai-codex", "Autonomous --fork worker must default to Fleet crew tier routing, not First Mate orchestrator");

    const workerReq = capturedRequests.slice(beforeWorkerDispatch).find((r) => r.userText.includes("Audit PKCE flow"));
    assert(workerReq, "Expected forked worker LLM request");
    const dispatchReq = capturedRequests.slice(beforeWorkerDispatch).find((r) => r.userText.includes("Spawn a forked crewmate for PKCE audit"));
    assert(dispatchReq);
    assert.equal(JSON.stringify(workerReq.messages.slice(0, dispatchReq.messages.length)), JSON.stringify(dispatchReq.messages), "Mid-turn worker inherits the complete settled First Mate request including tools, snapshots and any earlier system updates");
    assert.equal(workerReq.messages.length, dispatchReq.messages.length + 1, "Only the role switch and brief follow the inherited prefix");
    assert(
      !workerReq.messages.some((m) => m.role === "toolResult" && JSON.stringify(m.content).includes("Tool result unavailable")),
      "Forked worker must fork at lastSettledEntryId with zero synthetic missing toolResult errors",
    );

    const sameModelAxi = await runtime.executeAxi(runtime.getOperatorToken(), [
      "card", "create", "--title", "Same model fork", "--project", "demo-app",
      "--body", "Same model cache audit", "--dispatch", "--fork", "--same-model",
    ]);
    assert.equal(sameModelAxi.exitCode, 0, sameModelAxi.stdout);
    await waitUntil(
      () => runtime.cards.list().find((c) => c.title === "Same model fork" && c.state === "held" && c.holder === "firstmate"),
      "same-model forked worker finishes",
    );
    assert.equal(sameModelWorkerProvider, "anthropic", "--same-model override should inherit First Mate's exact provider/model");

    const projFork = await runtime.createInteractiveFork({ project: "demo-app", title: "Project fork promote" });
    assert(projFork.worktreePath && projFork.branchName, "Project-bound interactive fork must provision isolated worktree and branch");
    writeFileSync(join(projFork.worktreePath, "pending.txt"), "Continue the interactive audit");
    await assert.rejects(runtime.finishInteractiveFork(projFork.id), /unfinished changes/);
    const promoteRes = await fetch(`${baseUrl}/api/forks/${projFork.id}/promote`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dispatch: false, body: "Continue the interactive audit" }),
    });
    assert.equal(promoteRes.status, 201);
    const promoted = (await promoteRes.json()) as { fork: { cardId: string | null }; card: { id: string; worktreePath: string | null; branchName: string | null } };
    assert.equal(promoted.fork.cardId, promoted.card.id);
    assert.equal(promoted.card.worktreePath, projFork.worktreePath);
    assert.equal(promoted.card.branchName, projFork.branchName);

    await assert.rejects(runtime.sendForkMessage(projFork.id, "Parallel write"), /archived/);
    const dispatch = await runtime.executeAxi(runtime.getOperatorToken(), ["card", "dispatch", promoted.card.id]);
    assert.equal(dispatch.exitCode, 0, dispatch.stdout);
    await waitUntil(() => runtime.cards.listEntries(promoted.card.id).find((e) => e.text.includes("Resumed interactive worktree")), "worker inherits the promoted worktree");
    const create = await runtime.executeAxi(runtime.getOperatorToken(), ["fork", "create", "--title", "Next design pass"]);
    assert.equal(create.exitCode, 0, create.stdout);
    const namedFork = runtime.cards.listForks({ status: "active" }).find((fork) => fork.title === "Next design pass");
    assert(namedFork);

    const browser = await chromium.launch({ executablePath: chromeExecutable, args: ["--no-sandbox"] });
    try {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
      const page = await ctx.newPage();
      await page.route("https://fonts.googleapis.com/**", (r) => r.abort());
      await page.route("https://fonts.gstatic.com/**", (r) => r.abort());
      await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
      await page.waitForSelector("[data-ready]");
      await page.waitForSelector('button[aria-label="Fork session"]');
      await page.waitForSelector(`button[data-fork-id="${namedFork.id}"]`);

      await page.click('button[aria-label="Fork session"]');
      await page.waitForSelector('dialog[open][aria-label="Fork session"]');
      if (shotsDir) {
        mkdirSync(shotsDir, { recursive: true });
        await page.waitForTimeout(350);
        await page.screenshot({ path: join(shotsDir, "after-fork-modal-1440-dark.png") });
      }
      await page.selectOption("#fork-project", "demo-app");
      await page.fill("#fork-prompt", "Build the OAuth PKCE modal");
      await page.click('dialog[open] button[type="submit"]');
      await page.waitForSelector('button:has-text("Finish")');
      await page.waitForSelector('text=Working on the OAuth PKCE modal');

      if (shotsDir) {
        await page.waitForTimeout(350);
        await page.screenshot({ path: join(shotsDir, "after-fork-view-chrome-1440-dark.png") });
        await page.click('button[aria-label="Back to Home"]');
        await page.waitForSelector('h1:has-text("First Mate")');
        await page.waitForSelector('[data-fork-handback]');
        await page.waitForTimeout(250);
        await page.screenshot({ path: join(shotsDir, "after-home-chrome-1440-dark.png") });

        await page.evaluate(() => { localStorage.setItem("fleet-theme", "light"); });
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForSelector("[data-ready]");
        await page.waitForSelector('[data-fork-handback]');
        await page.waitForTimeout(250);
        await page.screenshot({ path: join(shotsDir, "after-home-chrome-1440-light.png") });
        await page.click('div[aria-label="Session forks"] button >> nth=0');
        await page.waitForSelector('button:has-text("Finish")');
        await page.waitForTimeout(250);
        await page.screenshot({ path: join(shotsDir, "after-fork-view-chrome-1440-light.png") });

        for (const theme of ["dark", "light"] as const) {
          const mCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
          await mCtx.addInitScript((t) => { localStorage.setItem("fleet-theme", t); }, theme);
          const mPage = await mCtx.newPage();
          await mPage.route("https://fonts.googleapis.com/**", (r) => r.abort());
          await mPage.route("https://fonts.gstatic.com/**", (r) => r.abort());
          await mPage.goto(baseUrl, { waitUntil: "domcontentloaded" });
          await mPage.waitForSelector("[data-ready]");
          await mPage.waitForSelector('[data-fork-handback]');
          await mPage.waitForTimeout(250);
          await mPage.screenshot({ path: join(shotsDir, `after-home-chrome-390-${theme}.png`) });
          await mPage.click('button[aria-label="Open navigation"]');
          await mPage.waitForSelector('dialog[open] div[aria-label="Session forks"]');
          await mPage.waitForTimeout(400);
          await mPage.screenshot({ path: join(shotsDir, `after-drawer-chrome-390-${theme}.png`) });
          await mPage.click('dialog[open] div[aria-label="Session forks"] button >> nth=0');
          await mPage.waitForSelector('button:has-text("Finish")');
          await mPage.waitForTimeout(400);
          await mPage.screenshot({ path: join(shotsDir, `after-fork-view-chrome-390-${theme}.png`) });
          await mCtx.close();
        }
      }

      await page.keyboard.press("ControlOrMeta+k");
      await page.waitForSelector('dialog[open] button:has-text("Fork current session")');
      await page.keyboard.press("Escape");

      await page.click('button:has-text("Finish")');
      await page.waitForSelector('dialog[open][aria-label="Finish forked session"]');
      await page.click('dialog[open] button:has-text("Finish & hand back")');
      await page.waitForSelector('h1:has-text("First Mate")');
      await ctx.close();
    } finally {
      await browser.close();
    }

    console.log("PASS: Session forking preserves byte-0 prefix cache, clones snapshots & OptChat, isolates mid-turn --fork crewmates, routes crew tiers by default with --same-model override, and delivers full Interactive Fork UI + quiet handback.");
  } finally {
    server.stop(true);
    await runtime.stop();
    runtime.cards.close();
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
