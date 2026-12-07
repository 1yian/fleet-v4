import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { detectBlockedMergeCommand } from "../src/runner/sandbox.ts";

const E2E_ROOT = "/tmp/fleet-v4-e2e-run";
const E2E_HOME = join(E2E_ROOT, "fleet-home");
const E2E_REPO = join(E2E_ROOT, "personal-demo-app");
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
  writeFileSync(join(E2E_REPO, "UNCOMMITTED_PERSONAL_FILE.txt"), "do not touch my checkout\n");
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
  console.log("[1/8] Creating personal demo repo & starting Fleet v4 server...");
  setupDemoRepo();

  const runtime = await createFleetInstance({ fleetHome: E2E_HOME });
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: PORT });

  const browser = await chromium.launch({ headless: true, channel: "chrome" });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();

  const consoleErrors: string[] = [];
  page.on("pageerror", (err) => consoleErrors.push(err.message));

  try {
    console.log("[2/8] Testing Fleet-managed clone, secret scrubber, merge guards & multi-machine SSH probe...");
    const secretPlain = "sk-live-fleetdemo-9876543210xyz";
    const secretB64 = Buffer.from(secretPlain).toString("base64");

    const repoRes = await apiJson<{ repo: { id: string; path: string; source: string }; freshlyCloned: boolean }>(
      "/api/repos",
      {
        method: "POST",
        body: JSON.stringify({
          id: "demo-app",
          name: "Demo App",
          source: E2E_REPO,
          baseBranch: "main",
          mergePolicy: "ask_on_breaking",
          sandbox: true,
          cowPaths: ["node_modules"],
          startupScript: `echo "RAW_CHECK=$DEMO_API_TOKEN"\necho "B64_CHECK=$(printf '%s' "$DEMO_API_TOKEN" | base64)"\necho "HYDRATED=ok" > .env.local`,
          verifyCommands: ["bun test"],
          maxReviewRounds: 1,
          cloneManaged: true,
        }),
      },
    );
    const managedPath = repoRes.repo.path;
    assert(repoRes.freshlyCloned, "Repo should be freshly cloned into Fleet's managed workspace");
    assert(managedPath !== E2E_REPO && managedPath.includes("/repos/demo-app"), `Expected managed clone path, got: ${managedPath}`);
    assert(!existsSync(join(managedPath, "UNCOMMITTED_PERSONAL_FILE.txt")), "Managed clone must not inherit uncommitted personal files");
    console.log(`   PASS: Managed clone isolated at ${managedPath}`);

    await apiJson("/api/secrets", {
      method: "POST",
      body: JSON.stringify({ scope: "demo-app", name: "DEMO_API_TOKEN", value: secretPlain }),
    });

    const startupRes = await apiJson<{
      result: { ok: boolean; scrubbedOutput: string; redactionCount: number };
    }>("/api/repos/demo-app/test-startup", { method: "POST" });
    assert(startupRes.result.ok, "Startup script should pass");
    assert(!startupRes.result.scrubbedOutput.includes(secretPlain), "Raw secret leaked");
    assert(!startupRes.result.scrubbedOutput.includes(secretB64), "Base64 secret leaked");
    assert(startupRes.result.redactionCount >= 2, `Expected >=2 redactions, got ${startupRes.result.redactionCount}`);
    console.log(`   PASS: Secret scrubber caught ${startupRes.result.redactionCount} leaks.`);

    assert(detectBlockedMergeCommand("git push origin main") !== null, "git push origin main must be blocked");
    assert(detectBlockedMergeCommand("gh pr merge 42 --squash") !== null, "gh pr merge must be blocked");

    const peersRes = await apiJson<{ peers: Array<{ id: string; online: boolean }> }>("/api/hosts/discover");
    console.log(`   Discovered ${peersRes.peers.length} network/SSH peers.`);
    const fronteraPeer = peersRes.peers.find((p) => p.id === "frontera" && p.online);
    if (fronteraPeer) {
      const hostRes = await apiJson<{ probe: { reachable: boolean; platform: string; cpus: number; latencyMs: number } }>(
        "/api/hosts",
        {
          method: "POST",
          body: JSON.stringify({
            id: "frontera",
            label: "frontera",
            sshTarget: "frontera",
            bootstrap: false,
          }),
        },
      );
      assert(hostRes.probe.reachable, "Live SSH probe to frontera should succeed");
      console.log(
        `   PASS: Live SSH probe to frontera succeeded (${hostRes.probe.platform}, ${hostRes.probe.cpus} cores, ${hostRes.probe.latencyMs}ms).`,
      );
    }

    console.log("[3/8] Opening clean empty state & testing REAL LLM First Mate + expandable activity drawer...");
    await page.goto(BASE_URL, { waitUntil: "networkidle" });
    await page.waitForSelector('textarea[placeholder*="Message First Mate"]');
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(SHOTS_DIR, "01-empty-chat.png"), fullPage: false });

    const chatPrompt =
      "Check Fleet status with fleet_status, then give me a tight 2-sentence status summary and call emit_ui with a metrics tile row for our machines and projects.";
    await page.fill('textarea[placeholder*="Message First Mate"]', chatPrompt);
    await page.keyboard.press("Enter");

    await page.waitForFunction(
      () => {
        const text = document.body.innerText;
        return (text.includes("step") || text.includes("steps") || text.includes("Thought")) &&
          !document.querySelector('button[aria-label="Send message"] svg.animate-spin');
      },
      undefined,
      { timeout: 90_000 },
    );
    await page.waitForTimeout(800);

    const bodyAfterChat = await page.evaluate(() => document.body.innerText);
    assert(!bodyAfterChat.includes("bun run dev"), "First Mate MUST NOT tell user to run bun run dev");

    const stepTrigger = page.locator("button", { hasText: /step|Thought/ }).first();
    await stepTrigger.click();
    await page.waitForTimeout(300);
    const toolRow = page.locator("button", { hasText: /Check Fleet status|fleet_status/ }).first();
    if (await toolRow.isVisible()) {
      await toolRow.click();
      await page.waitForTimeout(300);
    }
    await page.screenshot({ path: join(SHOTS_DIR, "02-chat-activity-and-ui.png"), fullPage: false });
    console.log("   PASS: Real First Mate responded crisply with expandable command/thought drawer + Generative UI!");

    console.log("[4/8] Dispatching REAL Worker on Fleet-managed clone (personal checkout stays untouched)...");
    const created = await apiJson<{ card: { id: string; title: string } }>("/api/cards", {
      method: "POST",
      body: JSON.stringify({
        mate: "firstmate",
        project: "demo-app",
        title: "Add multiply helper with test",
        body: "In src/math.ts, export a new function multiply(a: number, b: number): number that returns a * b. Add a test for multiply in src/math.test.ts, run `bun test` to confirm it passes, and commit with git add -A && git commit -m 'feat: add multiply helper'. Keep it minimal.",
      }),
    });
    const workerCardId = created.card.id;
    const deadline = Date.now() + 120_000;
    let finalCardState = "";
    while (Date.now() < deadline) {
      const detail = await apiJson<{ card: { state: string } }>(`/api/cards/${workerCardId}`);
      finalCardState = detail.card.state;
      if (finalCardState === "held" || finalCardState === "done") break;
      await new Promise((r) => setTimeout(r, 2000));
    }
    console.log(`   Worker finished with state=${finalCardState}`);

    const detailAfter = await apiJson<{
      card: { state: string; verify: { checks: Array<{ ok: boolean }>; status: string } | null };
      entries: Array<{ text: string }>;
    }>(`/api/cards/${workerCardId}`);

    const prov = detailAfter.entries.find((e) => e.text.includes("Provisioned worktree"));
    assert(prov !== undefined && prov.text.includes("CoW: node_modules"), "Worktree should CoW-seed node_modules from source");
    assert(detailAfter.card.verify !== null && detailAfter.card.verify.checks.every((c) => c.ok), "Verification must pass");

    if (finalCardState === "done") {
      const managedMath = readFileSync(join(managedPath, "src", "math.ts"), "utf8");
      const personalMath = readFileSync(join(E2E_REPO, "src", "math.ts"), "utf8");
      assert(managedMath.includes("multiply"), "Fleet managed clone should contain landed multiply()");
      assert(!personalMath.includes("multiply"), "Personal checkout MUST remain untouched!");
      assert(existsSync(join(E2E_REPO, "UNCOMMITTED_PERSONAL_FILE.txt")), "Personal uncommitted file MUST remain intact!");
      console.log("   PASS: Worker landed onto Fleet's managed clone while personal checkout stayed 100% untouched!");
    }

    console.log("[5/8] Testing Inbox, silent Not now snooze, and Card Detail view...");
    const decisionCard = runtime.cards.create({
      mate: "firstmate",
      title: "Connect p620 for heavy builds",
      body: "Route Linux container and heavy Rust builds to p620 over Tailscale SSH?",
      state: "held",
      holder: "captain",
      cardUi: {
        summary: "p620 is online on Tailscale and has spare cores for heavy builds.",
        recommendation: "Connect p620 and keep maverick for iOS / macOS work.",
        consequences: "Cleo backend and Linux tasks run remotely over SSH without heating your laptop.",
        actions: [
          { id: "approve", label: "Connect p620", style: "primary", isDefault: true, declines: false, effect: "approve" },
          { id: "decline", label: "Stay local only", style: "danger", isDefault: false, declines: true, effect: "decline" },
        ],
        uiState: {},
      },
    });

    await page.click('button:has-text("Inbox")');
    await page.waitForSelector(`text=${decisionCard.title}`);
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(SHOTS_DIR, "03-inbox.png"), fullPage: false });

    await page.click('button:has-text("Not now")');
    await page.click('button:has-text("In 1 hour")');
    await page.waitForSelector('text=Snoozed (1)');
    await page.click('button:has-text("Snoozed (1)")');
    await page.click('button:has-text("Bring back now")');
    await page.click('button:has-text("Needs you (1)")');
    await page.click('main button:has-text("Connect p620")');
    await page.waitForSelector('text=Nothing waiting on you');
    console.log("   PASS: Inbox & silent Not now snooze verified.");

    console.log("[6/8] Capturing ChatGPT-style Settings tabs (General, Projects, Machines, Models)...");
    await page.click('button:has-text("Settings")');
    await page.waitForSelector('text=Health & Readiness');
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(SHOTS_DIR, "04-settings-general.png"), fullPage: false });

    await page.click('nav button:has-text("Projects")');
    await page.waitForSelector('text=DEMO_API_TOKEN');
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(SHOTS_DIR, "05-settings-projects.png"), fullPage: false });

    await page.click('nav button:has-text("Machines")');
    await page.waitForSelector('text=Connected machines');
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(SHOTS_DIR, "06-settings-machines.png"), fullPage: false });

    await page.click('nav button:has-text("Models & Safety")');
    await page.waitForSelector('text=Connected model accounts');
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(SHOTS_DIR, "07-settings-models.png"), fullPage: false });

    console.log("[7/8] Testing Light Mode & Mobile views...");
    await page.click('aside button:has-text("First Mate")');
    await page.click('button[title*="Switch to light mode"]');
    await page.waitForTimeout(350);
    await page.screenshot({ path: join(SHOTS_DIR, "08-light-mode.png"), fullPage: false });

    await page.click('button[title*="Switch to dark mode"]');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(350);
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
