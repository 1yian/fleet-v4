import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { detectBlockedMergeCommand } from "../src/runner/sandbox.ts";

const E2E_ROOT = "/tmp/fleet-v4-e2e-run";
const E2E_HOME = join(E2E_ROOT, "fleet-home");
const E2E_REPO = join(E2E_ROOT, "demo-app");
const SHOTS_DIR = resolve(import.meta.dirname, "screenshots");
const PORT = 4199;
const BASE_URL = `http://127.0.0.1:${PORT}`;

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    throw new Error(`E2E ASSERTION FAILED: ${msg}`);
  }
}

function setupDemoRepo(): void {
  rmSync(E2E_ROOT, { recursive: true, force: true });
  mkdirSync(E2E_HOME, { recursive: true });
  mkdirSync(join(E2E_REPO, "src"), { recursive: true });
  mkdirSync(join(E2E_REPO, "node_modules", "cow-marker"), { recursive: true });
  mkdirSync(SHOTS_DIR, { recursive: true });

  writeFileSync(
    join(E2E_REPO, "package.json"),
    JSON.stringify({ name: "demo-app", version: "1.0.0", scripts: { test: "bun test" } }, null, 2),
  );
  writeFileSync(
    join(E2E_REPO, "src", "math.ts"),
    "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
  );
  writeFileSync(
    join(E2E_REPO, "src", "math.test.ts"),
    'import { expect, test } from "bun:test";\nimport { add } from "./math.ts";\ntest("add works", () => {\n  expect(add(2, 3)).toBe(5);\n});\n',
  );
  writeFileSync(join(E2E_REPO, "node_modules", "cow-marker", "ok.txt"), "prewarmed-deps\n");
  writeFileSync(join(E2E_REPO, ".gitignore"), "node_modules/\n.env.local\n");

  const git = (...args: string[]) => execFileSync("git", args, { cwd: E2E_REPO, stdio: "pipe" }).toString();
  git("init", "-b", "main");
  git("config", "user.name", "Fleet E2E");
  git("config", "user.email", "e2e@fleet.local");
  git("add", "-A");
  git("commit", "-m", "initial commit");
}

async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(`${path} failed (${res.status}): ${data.error ?? JSON.stringify(data)}`);
  return data;
}

async function run(): Promise<void> {
  console.log("[1/8] Creating real demo git repo & starting Fleet v4 server...");
  setupDemoRepo();

  const runtime = await createFleetInstance({ fleetHome: E2E_HOME });
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: PORT });

  const browser = await chromium.launch({ headless: true, channel: "chrome" });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();

  const consoleErrors: string[] = [];
  page.on("pageerror", (err) => consoleErrors.push(err.message));

  try {
    console.log("[2/8] Testing Write-Only Secret Vault, Startup Script & Multi-Layer Secret Scrubber...");
    const secretPlain = "sk-live-fleetdemo-9876543210xyz";
    const secretB64 = Buffer.from(secretPlain).toString("base64");

    await apiJson("/api/repos", {
      method: "POST",
      body: JSON.stringify({
        id: "demo-app",
        name: "Demo App",
        path: E2E_REPO,
        baseBranch: "main",
        mergePolicy: "ask_on_breaking",
        sandbox: true,
        cowPaths: ["node_modules"],
        startupScript: `echo "RAW_CHECK=$DEMO_API_TOKEN"\necho "B64_CHECK=$(printf '%s' "$DEMO_API_TOKEN" | base64)"\necho "HYDRATED=ok" > .env.local`,
        verifyCommands: ["bun test"],
        maxReviewRounds: 1,
      }),
    });

    await apiJson("/api/secrets", {
      method: "POST",
      body: JSON.stringify({ scope: "demo-app", name: "DEMO_API_TOKEN", value: secretPlain }),
    });

    const startupRes = await apiJson<{
      result: { ok: boolean; scrubbedOutput: string; redactionCount: number };
    }>("/api/repos/demo-app/test-startup", { method: "POST" });

    assert(startupRes.result.ok, "Startup script should pass");
    assert(!startupRes.result.scrubbedOutput.includes(secretPlain), "Raw secret MUST NOT appear in startup output");
    assert(!startupRes.result.scrubbedOutput.includes(secretB64), "Base64 secret MUST NOT appear in startup output");
    assert(startupRes.result.redactionCount >= 2, `Expected >=2 redactions, got ${startupRes.result.redactionCount}`);
    console.log(`   PASS: Secret scrubber caught ${startupRes.result.redactionCount} leaks (raw + base64).`);

    assert(detectBlockedMergeCommand("git push origin main") !== null, "git push origin main must be blocked");
    assert(detectBlockedMergeCommand("gh pr merge 42 --squash") !== null, "gh pr merge must be blocked");
    assert(detectBlockedMergeCommand("git commit -m 'feat'") === null, "normal git commit must be allowed");
    console.log("   PASS: Merge guardrail blocks push-to-main and gh pr merge.");

    console.log("[3/8] Opening Fleet Web App in Playwright & chatting with REAL LLM First Mate (Generative UI)...");
    await page.goto(BASE_URL, { waitUntil: "networkidle" });
    await page.waitForSelector('textarea[placeholder*="Message First Mate"]');

    const chatPrompt =
      "Call emit_ui right now with a crisp Fleet Health Overview containing a metrics block (3 items), a searchable table of 3 services, and an interactive checklist (stateKey 'launch_checks') with 2 items. Keep prose to 2 short sentences.";
    await page.fill('textarea[placeholder*="Message First Mate"]', chatPrompt);
    await page.keyboard.press("Enter");

    await page.waitForFunction(
      () => {
        const body = document.body.innerText;
        return body.includes("Filter rows...") || document.querySelectorAll("table").length > 0;
      },
      undefined,
      { timeout: 90_000 },
    );
    await page.waitForTimeout(1000);
    await page.screenshot({ path: join(SHOTS_DIR, "01-chat-generative-ui.png"), fullPage: false });
    console.log("   PASS: Real First Mate LLM responded and rendered live interactive Generative UI!");

    console.log("[4/8] Dispatching REAL Autonomous Worker on demo-app (CoW worktree + OS Seatbelt sandbox)...");
    const created = await apiJson<{ card: { id: string; title: string } }>("/api/cards", {
      method: "POST",
      body: JSON.stringify({
        mate: "firstmate",
        project: "demo-app",
        title: "Add multiply helper with test",
        body: "In src/math.ts, export a new function multiply(a: number, b: number): number that returns a * b. Add a test for multiply in src/math.test.ts, run `bun test` to confirm it passes, and commit your changes with git add -A && git commit -m 'feat: add multiply helper'. Keep it minimal and fast.",
      }),
    });
    const workerCardId = created.card.id;
    console.log(`   Created worker card ${workerCardId}, waiting for real LLM Worker...`);

    const deadline = Date.now() + 120_000;
    let finalCardState = "";
    while (Date.now() < deadline) {
      const detail = await apiJson<{ card: { state: string; holder: string } }>(`/api/cards/${workerCardId}`);
      finalCardState = detail.card.state;
      if (finalCardState === "held" || finalCardState === "done") break;
      await new Promise((r) => setTimeout(r, 2000));
    }
    console.log(`   Worker finished with state=${finalCardState}`);

    const detailAfter = await apiJson<{
      card: {
        state: string;
        holder: string;
        worktreePath: string | null;
        verify: {
          status: string;
          checks: Array<{ ok: boolean }>;
          reviewVerdict?: string;
          reviewerModel?: string;
          breakingVerdict?: string;
        } | null;
      };
      entries: Array<{ text: string }>;
    }>(`/api/cards/${workerCardId}`);

    const provisionEntry = detailAfter.entries.find((e) => e.text.includes("Provisioned worktree"));
    assert(provisionEntry !== undefined, "Worktree provisioning entry should be logged");
    assert(provisionEntry.text.includes("CoW: node_modules"), `Expected CoW node_modules log, got: ${provisionEntry.text}`);
    assert(provisionEntry.text.includes("startup: ok"), `Expected startup script ok log, got: ${provisionEntry.text}`);
    assert(detailAfter.card.verify !== null, "Internal verification summary must be populated");
    assert(detailAfter.card.verify.checks.every((c) => c.ok), "bun test check must pass");
    console.log(
      `   PASS: Autonomous loop verified! reviewer=${detailAfter.card.verify.reviewerModel} (${detailAfter.card.verify.reviewVerdict}), breaking=${detailAfter.card.verify.breakingVerdict}, status=${detailAfter.card.verify.status}`,
    );

    if (finalCardState === "done") {
      const mainMath = readFileSync(join(E2E_REPO, "src", "math.ts"), "utf8");
      assert(mainMath.includes("multiply"), `Expected multiply() landed on main. Got:\n${mainMath}`);
      console.log("   PASS: Non-breaking card autonomously landed onto main!");
    } else if (detailAfter.card.worktreePath) {
      assert(
        existsSync(join(detailAfter.card.worktreePath, "node_modules", "cow-marker", "ok.txt")),
        "CoW pre-cloned node_modules marker should exist in worktree",
      );
      assert(
        existsSync(join(detailAfter.card.worktreePath, ".env.local")),
        "Host-side startup script should have hydrated .env.local before worker ran",
      );
      const mergeRes = await apiJson<{ message: string; card: { state: string } }>(
        `/api/cards/${workerCardId}/merge`,
        { method: "POST" },
      );
      console.log(`   Captain-triggered Verify & Land result: ${mergeRes.message} (state=${mergeRes.card.state})`);
    }

    console.log("[5/8] Opening Card Detail view & capturing screenshot...");
    await page.goto(BASE_URL, { waitUntil: "networkidle" });
    await page.keyboard.press("Meta+k");
    await page.fill('input[placeholder*="Jump to Mate"]', workerCardId);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(800);
    await page.screenshot({ path: join(SHOTS_DIR, "02-card-detail.png"), fullPage: false });
    console.log("   PASS: Card detail screenshot captured.");

    console.log("[6/8] Testing Dual-View Decision Card, Silent 'Not now' Snooze, and Repeat-Decision Gate...");
    const decisionCard = runtime.cards.create({
      mate: "firstmate",
      title: "Adopt dark obsidian default theme",
      body: "Should Fleet default to Linear Obsidian dark mode on first launch for all new workspaces?",
      state: "held",
      holder: "captain",
      cardUi: {
        summary: "Dark obsidian reduces visual fatigue during high-parallel agent monitoring while keeping a 1-click light toggle.",
        recommendation: "Approve Obsidian dark default with instant sun/moon toggle.",
        consequences: "New browsers start in dark mode; existing localStorage preference is untouched.",
        spec: {
          title: "Theme Trade-off Matrix",
          blocks: [
            {
              type: "metrics",
              items: [
                { label: "Contrast Ratio", value: "14.2:1", tone: "good" },
                { label: "Bundle Overhead", value: "0 KB", tone: "good" },
                { label: "Light Toggle", value: "Instant", tone: "neutral" },
                { label: "User Risk", value: "Reversible", tone: "good" },
              ],
            },
          ],
        },
        actions: [
          { id: "approve", label: "Approve Obsidian Default", style: "primary", isDefault: true, declines: false, effect: "approve" },
          { id: "light_default", label: "Keep Light Default", style: "secondary", isDefault: false, declines: false, effect: "reply" },
          { id: "decline", label: "Decline", style: "danger", isDefault: false, declines: true, effect: "decline" },
        ],
        uiState: {},
      },
    });

    await page.click('button:has-text("Inbox")');
    await page.waitForSelector(`text=${decisionCard.title}`);
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(SHOTS_DIR, "03-inbox-decision-card.png"), fullPage: false });

    await page.click('button:has-text("Not now")');
    await page.click('button:has-text("In 1 hour")');
    await page.waitForSelector('text=Snoozed (1)');
    const snoozedCheck = runtime.cards.get(decisionCard.id)!;
    assert(snoozedCheck.state === "held" && snoozedCheck.holder === "captain", "Not now MUST keep card held by captain");
    assert(snoozedCheck.snoozeUntil !== null && snoozedCheck.snoozeUntil > Date.now(), "snoozeUntil must be set");
    console.log("   PASS: 'Not now' silently deferred card without waking any agent!");

    await page.click('button:has-text("Snoozed (1)")');
    await page.click('button:has-text("Bring back now")');
    await page.click('button:has-text("Needs You (1)")');
    await page.click('button:has-text("Approve Obsidian Default")');
    await page.waitForSelector('text=Nothing needs you right now');
    console.log("   PASS: Captain resolution immediately cleared Inbox!");

    const repeatCheck = await runtime.decisions.screenRepeatDecision(
      {
        title: "Default theme for new workspaces",
        summary: "Should Fleet default to dark obsidian mode on first launch?",
        actions: ["Approve Dark Default", "Keep Light Default"],
      },
      [
        {
          cardId: decisionCard.id,
          title: decisionCard.title,
          decision: "Captain clicked Approve Obsidian Default",
        },
      ],
    );
    console.log(`   Repeat-decision gate verdict: ${repeatCheck.value} (outcome=${repeatCheck.outcome}, via=${repeatCheck.source}, ${repeatCheck.latencyMs}ms)`);
    assert(
      repeatCheck.value === "already_decided",
      `Expected repeat decision to be caught as already_decided, got: ${repeatCheck.value}`,
    );

    const breakingCheck = await runtime.decisions.screenBreakingChange(
      "- export function add(a: number, b: number): number\n+ export function sum(nums: number[]): number",
      "Removed exported function add() and replaced signature with sum(nums: number[]).",
    );
    console.log(`   Breaking-change gate verdict on signature removal: ${breakingCheck.value} (via=${breakingCheck.source}, ${breakingCheck.latencyMs}ms)`);
    assert(
      breakingCheck.value === "breaking" || breakingCheck.value === "unclear",
      `Breaking signature removal MUST NOT auto-merge as non_breaking, got: ${breakingCheck.value}`,
    );

    console.log("[7/8] Testing Repos/Secrets, Memory/Dreaming (real LLM heartbeat), System, Palette, Light Mode & Mobile...");
    await page.click('button:has-text("Repos & Secrets")');
    await page.waitForSelector('text=DEMO_API_TOKEN');
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(SHOTS_DIR, "04-repos-secrets.png"), fullPage: false });

    await page.click('button:has-text("Memory & Dreaming")');
    await page.fill('input[placeholder*="Add an instant rule"]', "Always keep answers concise and lead with the recommendation.");
    await page.click('button:has-text("Add")');
    await page.waitForSelector('text=Always keep answers concise');
    await page.click('button:has-text("Run Proactive Heartbeat")');
    await page.waitForSelector('text=Dreamer (heartbeat)', { timeout: 60_000 });
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(SHOTS_DIR, "05-memory-dreaming.png"), fullPage: false });

    await page.click('button:has-text("Router & System")');
    await page.waitForSelector('text=Model Accounts & Auto-Failover Pool');
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(SHOTS_DIR, "06-system-router.png"), fullPage: false });

    await page.keyboard.press("Meta+k");
    await page.waitForSelector('input[placeholder*="Jump to Mate"]');
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(SHOTS_DIR, "07-command-palette.png"), fullPage: false });
    await page.keyboard.press("Escape");

    await page.click('button:has-text("First Mate")');
    await page.click('button[title="Toggle theme"]');
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(SHOTS_DIR, "08-light-mode.png"), fullPage: false });

    await page.click('button[title="Toggle theme"]');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(SHOTS_DIR, "09-mobile.png"), fullPage: false });

    assert(consoleErrors.length === 0, `Browser page errors encountered: ${consoleErrors.join("; ")}`);
    console.log("[8/8] ALL E2E ASSERTIONS PASSED WITH ZERO PAGE ERRORS!");
  } finally {
    await browser.close();
    server.stop();
    await runtime.stop();
    runtime.cards.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
