import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { resolveReviewQuestion, routeFindings } from "../src/harness/reviewHandoff.ts";
import { runReviewRound } from "../src/harness/reviewRound.ts";
import { ReviewWorkerTools } from "../src/harness/reviewWorker.ts";
import { MateTurns } from "../src/harness/turnState.ts";
import { readReviewChange } from "../src/runner/reviewChange.ts";
import { validateVerdict } from "../src/runner/reviewVerdict.ts";
import { detectBlockedMergeCommand } from "../src/runner/sandbox.ts";
import { landBranchOnBase, rebaseWorktreeOntoBase, runInternalVerification } from "../src/runner/verify.ts";
import { startFleetHttpServer } from "../src/server/http.ts";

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
      if (hostRes.probe.reachable) {
        console.log(
          `   PASS: Live SSH probe to frontera succeeded (${hostRes.probe.platform}, ${hostRes.probe.cpus} cores, ${hostRes.probe.latencyMs}ms).`,
        );
      } else {
        console.log("   SKIP: frontera SSH port unreachable right now (laptop asleep/offline).");
        await apiJson("/api/hosts/frontera", { method: "DELETE" });
      }
    }

    console.log("[3/8] Opening clean empty state & testing REAL LLM First Mate + expandable activity drawer...");
    await page.goto(BASE_URL, { waitUntil: "networkidle" });
    await page.waitForSelector('textarea[placeholder*="Message First Mate"]');
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(SHOTS_DIR, "01-empty-chat.png"), fullPage: false });

    const chatPrompt =
      "Check Fleet status by running `fleet status`, then give me a tight 2-sentence status summary and run `fleet ui --spec ...` with a metrics tile row for our machines and projects.";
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
    const toolRow = page.locator("button", { hasText: /fleet status|\$ fleet/ }).first();
    if (await toolRow.isVisible()) {
      await toolRow.click();
      await page.waitForTimeout(300);
    }
    await page.screenshot({ path: join(SHOTS_DIR, "02-chat-activity-and-ui.png"), fullPage: false });
    console.log("   PASS: Real First Mate responded crisply with expandable command/thought drawer + Generative UI!");

    console.log("[4/8] Testing safety-change execution, fast card summary, nested lanes & live Worker trace...");
    const safetyCard = runtime.cards.create({
      mate: "firstmate",
      title: "Confirm safety change: Demo App",
      body: "Requested to change merge policy to auto for Demo App.",
      state: "held",
      holder: "captain",
      cardUi: {
        summary: "Requested to change merge policy to auto for Demo App.",
        recommendation: "Approve only if this repo genuinely requires auto-merge.",
        actions: [
          { id: "approve", label: "Approve change", style: "primary", isDefault: true, declines: false, effect: "approve" },
          { id: "decline", label: "Keep current policy", style: "secondary", isDefault: false, declines: true, effect: "decline" },
        ],
        uiState: {},
        pendingChange: {
          kind: "update_repo",
          repoId: "demo-app",
          patch: { mergePolicy: "auto" },
        },
      },
    });
    const safetyPromptId = safetyCard.cardUi?.promptId;
    await apiJson(`/api/cards/${safetyCard.id}/resolve`, {
      method: "POST",
      body: JSON.stringify({ promptId: safetyPromptId, actionId: "approve" }),
    });
    await apiJson(`/api/cards/${safetyCard.id}/resolve`, {
      method: "POST",
      body: JSON.stringify({ promptId: safetyPromptId, actionId: "approve" }),
    });
    assert(runtime.configStore.getRepo("demo-app")?.mergePolicy === "auto", "Safety approval must apply mergePolicy=auto");
    const safetyEntries = runtime.cards.listEntries(safetyCard.id, true).filter((e) => e.kind === "decision");
    assert(safetyEntries.length === 1, `Duplicate resolve should be idempotent, got ${safetyEntries.length} decision entries`);
    console.log("   PASS: Safety-change approval applied mergePolicy=auto atomically & rejected duplicate click.");

    await apiJson("/api/lanes", {
      method: "POST",
      body: JSON.stringify({
        id: "engineering",
        name: "Engineering",
        description: "Core product engineering lane",
        allowedRepos: ["demo-app"],
        charter: "# Engineering\n\nShip clean, verified code in **demo-app**.",
      }),
    });
    await apiJson("/api/lanes", {
      method: "POST",
      body: JSON.stringify({
        id: "quality",
        name: "Quality",
        parentMateId: "engineering",
        description: "Verification & release lane",
        allowedRepos: ["demo-app"],
        charter: "# Quality\n\nVerify builds before landing.",
      }),
    });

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
    const t0 = performance.now();
    await apiJson(`/api/cards/${workerCardId}/summary`);
    const summaryMs = performance.now() - t0;
    assert(summaryMs < 50, `Fast card summary should be <50ms, took ${summaryMs.toFixed(2)}ms`);
    console.log(`   PASS: Card summary endpoint returned in ${summaryMs.toFixed(2)}ms.`);

    const deadline = Date.now() + 180_000;
    let finalCardState = "";
    while (Date.now() < deadline) {
      const detail = await apiJson<{ card: { state: string; holder: string } }>(`/api/cards/${workerCardId}/summary`);
      finalCardState = detail.card.state;
      if (finalCardState === "done" || (finalCardState === "held" && detail.card.holder === "captain")) break;
      await new Promise((r) => setTimeout(r, 2000));
    }
    console.log(`   Worker + Mate wake loop finished with state=${finalCardState}`);

    const detailAfter = await apiJson<{
      card: { state: string; conversationId: string | null; verify: { status: string; verifiedHead?: string } | null };
      entries: Array<{ text: string }>;
    }>(`/api/cards/${workerCardId}/summary`);

    const prov = detailAfter.entries.find((e) => e.text.includes("Provisioned worktree"));
    assert(prov !== undefined && prov.text.includes("CoW: node_modules"), "Worktree should CoW-seed node_modules from source");
    assert(detailAfter.card.verify !== null && (detailAfter.card.verify.status === "passed" || detailAfter.card.verify.status === "merged"), `Verification must pass, got ${JSON.stringify(detailAfter.card.verify)}`);
    assert(detailAfter.card.conversationId !== null, "Worker card should have durable conversationId");

    if (finalCardState === "done") {
      const managedMath = readFileSync(join(managedPath, "src", "math.ts"), "utf8");
      const personalMath = readFileSync(join(E2E_REPO, "src", "math.ts"), "utf8");
      assert(managedMath.includes("multiply"), "Fleet managed clone should contain landed multiply()");
      assert(!personalMath.includes("multiply"), "Personal checkout MUST remain untouched!");
      assert(existsSync(join(E2E_REPO, "UNCOMMITTED_PERSONAL_FILE.txt")), "Personal uncommitted file MUST remain intact!");
      console.log("   PASS: Worker landed onto Fleet's managed clone while personal checkout stayed 100% untouched!");
    }

    console.log("[5/8] Testing durable mate wake-up (without captain typing), Worker Trace view & Lane Tree...");
    const wakeCard = runtime.cards.create({
      mate: "firstmate",
      title: "Verify wake delivery",
      body: "Confirm First Mate wakes up automatically when a card lands in its court.",
      state: "running",
      holder: "worker:wake",
      createdBy: "firstmate",
    });
    runtime.cards.hold(wakeCard.id, "firstmate", {
      reason: "Worker handed off wake test card. Reply with a brief acknowledgment and close it.",
      by: "worker:wake",
    });
    const wakeDeadline = Date.now() + 90_000;
    let wakes: Array<{ mate: string; notes: string[] }> = [];
    while (Date.now() < wakeDeadline) {
      const wakeRes = await apiJson<{ wakes: Array<{ mate: string; notes: string[] }> }>("/api/wakes");
      wakes = wakeRes.wakes;
      if (wakes.some((w) => w.mate === "firstmate" && w.notes.some((n) => n.includes(wakeCard.id)))) break;
      await new Promise((r) => setTimeout(r, 1500));
    }
    assert(
      wakes.some((w) => w.mate === "firstmate" && w.notes.some((n) => n.includes(wakeCard.id))),
      "First Mate MUST automatically wake and record wake_log when a card lands in its court!",
    );
    console.log("   PASS: First Mate woke automatically without captain input and recorded wake_log!");

    await page.reload({ waitUntil: "networkidle" });
    await page.click('label:has-text("Show done")');
    await page.waitForSelector(`aside button:has-text("Add multiply helper")`);
    await page.click(`aside button:has-text("Add multiply helper")`);
    await page.waitForSelector('button:has-text("Worker trace")');
    await page.waitForTimeout(700);
    await page.screenshot({ path: join(SHOTS_DIR, "02b-worker-trace.png"), fullPage: false });

    await page.click('aside button:has-text("Engineering")');
    await page.waitForSelector('text=Lane configuration');
    await page.waitForSelector('text=Ship clean, verified code');
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(SHOTS_DIR, "02c-lane-view.png"), fullPage: false });
    console.log("   PASS: Hierarchical sidebar tree, Lane config view & live Worker trace verified!");

    console.log("[5b/8] Testing dependency DAG (needs), cycle guard, safe cancel & Dreaming Initiatives...");
    const depA = runtime.cards.create({
      mate: "firstmate",
      title: "OAuth token rotation",
      body: "Add refresh token rotation and revocation storage for OAuth login.",
      state: "held",
      holder: "firstmate",
    });
    const depB = runtime.cards.create({
      mate: "firstmate",
      title: "OAuth session middleware",
      body: "Validate rotated OAuth access tokens on protected API routes.",
      state: "held",
      holder: "firstmate",
    });
    const joinCard = runtime.cards.create({
      mate: "firstmate",
      title: "OAuth rollout verification",
      body: "Verify OAuth token rotation and session middleware end to end.",
      needs: [depA.id],
    });
    assert(joinCard.state === "waiting", `Join card should start waiting, got ${joinCard.state}`);

    const addNeedRes = await fetch(`${BASE_URL}/api/cards/${encodeURIComponent(joinCard.id)}/needs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ needs: [depB.id] }),
    });
    assert(addNeedRes.ok, "POST /api/cards/:id/needs should succeed");
    const addedNeedData = (await addNeedRes.json()) as { card: { needs: string[]; state: string } };
    assert(addedNeedData.card.needs.includes(depA.id) && addedNeedData.card.needs.includes(depB.id), "needs must merge cleanly");

    const cycleRes = await fetch(`${BASE_URL}/api/cards/${encodeURIComponent(depA.id)}/needs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ needs: [joinCard.id] }),
    });
    assert(cycleRes.status === 400, `Cycle dependency must be rejected with 400, got ${cycleRes.status}`);

    const soloCard = runtime.cards.create({
      mate: "firstmate",
      title: "Update README badge",
      body: "Fix broken CI status badge link in README.",
      state: "held",
      holder: "firstmate",
    });

    const clusterRes = await apiJson<{ created: number; assigned: number; initiatives: Array<{ id: string; title: string }> }>(
      "/api/dreamer/cluster",
      { method: "POST", body: JSON.stringify({ mate: "firstmate" }) },
    );
    const oauthId = runtime.cards.get(depA.id)?.initiativeId;
    const oauthInit = clusterRes.initiatives.find(i => i.id === oauthId);
    assert(
      oauthInit && oauthId === runtime.cards.get(depB.id)?.initiativeId,
      `Dreaming must cluster related OAuth cards into an Initiative, got ${JSON.stringify(clusterRes)}`,
    );
    console.log(`   PASS: OAuth cards share initiative "${oauthInit!.title}".`);

    runtime.cards.closeCard(depA.id, "Rotation implemented", "firstmate");
    assert(runtime.cards.get(joinCard.id)?.state === "waiting", "Join card must stay waiting while depB is open");
    runtime.cards.closeCard(depB.id, "Middleware implemented", "firstmate");
    const unlockedJoin = runtime.cards.get(joinCard.id)!;
    assert(
      unlockedJoin.state === "held" && unlockedJoin.holder === "firstmate",
      `Join coordination card must transition to held/firstmate once all needs finish, got ${unlockedJoin.state}/${unlockedJoin.holder}`,
    );

    const cancelPrereq = runtime.cards.create({
      mate: "firstmate",
      title: "Draft legacy migration",
      body: "Temporary prerequisite to test cancel wake.",
      state: "held",
      holder: "firstmate",
    });
    const cancelDep = runtime.cards.create({
      mate: "firstmate",
      title: "Run legacy migration",
      body: "Depends on draft legacy migration.",
      needs: [cancelPrereq.id],
    });
    assert(cancelDep.state === "waiting", "Dependent card should wait on prereq");
    const cancelResult = runtime.cards.cancelCard(cancelPrereq.id, "Obsolete approach", "captain");
    assert(
      cancelResult?.impactedDependents.some((d) => d.id === cancelDep.id),
      "Canceling a prerequisite must wake waiting dependents instead of leaving them stuck",
    );
    assert(runtime.cards.get(cancelDep.id)?.state === "held", "Impacted dependent must move to held for Mate review");
    runtime.cards.cancelCard(cancelDep.id, "Cleanup", "captain");
    runtime.cards.cancelCard(soloCard.id, "Cleanup", "captain");

    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector(`aside button:has-text("${oauthInit!.title}")`);
    await page.click(`aside button:has-text("OAuth rollout verification")`);
    await page.waitForSelector('text=Needs (2)');
    await page.waitForSelector('select[aria-label="Card initiative"]');
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(SHOTS_DIR, "02d-initiatives-and-deps.png"), fullPage: false });
    console.log("   PASS: Sidebar Initiatives, Card Initiative selector & clickable Needs verified!");

    console.log("[6/8] Testing Inbox, silent Not now snooze, and Settings tabs...");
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
    await page.waitForSelector('select[aria-label="Review rigor"]');
    await page.waitForSelector('select[aria-label="Reviewer session"]');
    await page.selectOption('select[aria-label="Review rigor"]', "careful");
    await page.selectOption('select[aria-label="Reviewer session"]', "fresh");
    await page.fill('input[aria-label="Max review rounds"]', "6");
    await page.click('button:has-text("Save changes")');
    await page.waitForSelector('text=Project updated.');
    assert(runtime.configStore.getRepo("demo-app")?.rigor === "careful", "Expected demo-app rigor saved as careful");
    assert(runtime.configStore.getRepo("demo-app")?.maxReviewRounds === 6, "Expected project review cap saved as six");
    assert(runtime.configStore.getRepo("demo-app")?.review_reviewer_per_round === "fresh", "Expected demo-app reviewer cadence saved as fresh");
    await page.screenshot({ path: join(SHOTS_DIR, "05-settings-projects.png"), fullPage: false });
    await page.selectOption('select[aria-label="Review rigor"]', "standard");
    await page.selectOption('select[aria-label="Reviewer session"]', "same");
    await page.click('button:has-text("Save changes")');
    await page.waitForSelector('text=Project updated.');
    assert(runtime.configStore.getRepo("demo-app")?.rigor === "standard", "Expected demo-app rigor restored to standard");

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

    const mateTools = runtime.getRegisteredTools("mate");
    const workerTools = runtime.getRegisteredTools("worker");
    const dreamerTools = runtime.getRegisteredTools("dreamer");
    assert(
      JSON.stringify([...mateTools].sort()) === JSON.stringify(["bash", "codemode", "edit", "read", "web_fetch", "write", "zoom"]),
      `Unexpected Mate tools: ${mateTools.join(", ")}`,
    );
    assert(
      JSON.stringify([...workerTools].sort()) === JSON.stringify(["bash", "codemode", "edit", "read", "web_fetch", "write"]),
      `Unexpected Worker tools: ${workerTools.join(", ")}`,
    );
    assert(
      JSON.stringify([...dreamerTools].sort()) === JSON.stringify(["bash", "codemode", "read", "web_fetch"]),
      `Unexpected Dreamer tools: ${dreamerTools.join(", ")}`,
    );

    const runShim = async (role: "mate" | "worker" | "dreamer", bin: string, args: string[], token: string) => {
      const p = join(runtime.configStore.shimsDir, role, bin);
      const proc = Bun.spawn([p, ...args], {
        env: { ...process.env, FLEET_API_URL: `http://127.0.0.1:${PORT}`, FLEET_AXI_TOKEN: token, FLEET_HOME: E2E_HOME },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { exitCode, stdout, stderr };
    };
    const opTok = runtime.getOperatorToken();
    const verMate = await runShim("mate", "fleet", ["--version"], "");
    assert(verMate.exitCode === 0 && verMate.stdout.trim() === "0.1.0", `Expected fast-path version 0.1.0, got ${verMate.stdout}`);
    const mateHome = await runShim("mate", "fleet", [], opTok);
    assert(mateHome.exitCode === 0 && mateHome.stdout.includes("pulse:") && mateHome.stdout.includes("bin:"), `Expected TOON Mate home, got: ${mateHome.stdout}`);
    const badFlag = await runShim("mate", "fleet", ["cards", "--bogus"], opTok);
    assert(badFlag.exitCode === 2 && badFlag.stdout.includes("unknown flag --bogus") && badFlag.stdout.includes("usage:"), `Expected exit 2 + inline help, got code=${badFlag.exitCode} out=${badFlag.stdout}`);

    const axiWorkerCard = runtime.cards.create({ mate: "firstmate", title: "AXI worker scope check", body: "Verify worker AXI token isolation.", state: "running", holder: "worker", createdBy: "firstmate" });
    const workerTok = runtime.mintAxiToken({ role: "worker", cardId: axiWorkerCard.id, mateId: "firstmate", convId: "axi-test-conv", epoch: axiWorkerCard.epoch });
    const wHome = await runShim("worker", "fleet-worker", [], workerTok);
    assert(wHome.exitCode === 0 && wHome.stdout.includes(axiWorkerCard.id), `Expected worker home view for ${axiWorkerCard.id}, got: ${wHome.stdout}`);
    const wEscalate = await runShim("mate", "fleet", ["dispatch", "--body", "sneaky"], workerTok);
    assert(wEscalate.exitCode === 2 && wEscalate.stdout.includes("unknown command 'dispatch'"), `Worker token must NOT execute Mate dispatch; got code=${wEscalate.exitCode} out=${wEscalate.stdout}`);
    const wUi = await runShim("worker", "fleet-worker", ["ui", "--spec", JSON.stringify({ blocks: [{ type: "metric", label: "AXI", value: "OK" }] })], workerTok);
    assert(wUi.exitCode === 0 && runtime.cards.get(axiWorkerCard.id)?.cardUi?.spec?.blocks?.length === 1, `Worker UI attach failed: ${wUi.stdout}`);
    const wHandoff = await runShim("worker", "fleet-worker", ["handoff", "--summary", "Blocked on test token", "--recommendation", "Provide key"], workerTok);
    assert(wHandoff.exitCode === 0 && runtime.cards.get(axiWorkerCard.id)?.state === "held", `Worker handoff failed: ${wHandoff.stdout}`);

    const dreamerTok = runtime.mintAxiToken({ role: "dreamer", convId: "axi-dreamer-conv" });
    const dHome = await runShim("dreamer", "fleet-dreamer", [], dreamerTok);
    assert(dHome.exitCode === 0 && dHome.stdout.includes("pulse:"), `Dreamer home failed: ${dHome.stdout}`);
    const dMut = await runShim("dreamer", "fleet-dreamer", ["dispatch", "--body", "nope"], dreamerTok);
    assert(dMut.exitCode === 2 && dMut.stdout.includes("unknown command 'dispatch'"), `Dreamer must be read-only: ${dMut.stdout}`);
    runtime.cards.cancelCard(axiWorkerCard.id, "E2E cleanup", "firstmate");

    const cmReply = await runtime.sendChatMessage(
      "firstmate",
      "Call the codemode tool once with JS that runs `const r = await tools.bash({ command: \"fleet cards\" }); return { exitCode: r.exitCode, len: r.output.length };` and reply with the result.",
    );
    assert(
      (cmReply.tools ?? []).some((t) => t.name === "codemode" && t.status === "done") && cmReply.text.length > 0,
      `Expected First Mate to execute codemode tool; got tools=${(cmReply.tools ?? []).map((t) => `${t.name}:${t.status}`).join(",")}`,
    );
    console.log("   PASS: Scoped Pi tools (mate/worker/dreamer) + Fleet/Worker/Dreamer AXIs + durable codemode verified!");

    console.log("[7b/8] Testing real agentic Proactive Dreamer, 3h/nightly schedule, wake dedup, chase backoff, 3s coalesce, leases & empty-diff guard...");
    const dreamRes = await runtime.runProactiveDreamer("heartbeat");
    assert(dreamRes.checkpoint.content.trim().length > 20 && existsSync(dreamRes.checkpoint.path), "Proactive Dreamer must save a real checkpoint markdown file");
    assert(runtime.dreaming.isHeartbeatDue(dreamRes.checkpoint.createdAt + 3 * 60 * 60_000 + 1_000), "Heartbeat should be due after 3 hours");
    assert(!runtime.dreaming.isHeartbeatDue(dreamRes.checkpoint.createdAt + 60_000), "Heartbeat must not re-fire before 3 hours");
    const tomorrow3am = new Date(Date.now() + 24 * 60 * 60_000);
    tomorrow3am.setHours(3, 5, 0, 0);
    assert(runtime.dreaming.isNightlyDue(tomorrow3am), "Nightly dream should be due at 3am next day");
    assert(runtime.dreaming.shouldDeliverWake("Unique P1 alert: repo check"), "First alert should pass wake dedup");
    assert(!runtime.dreaming.shouldDeliverWake("Unique P1 alert: repo check"), "Identical repeated alert must be suppressed");
    runtime.cards.enqueueSystemWake("firstmate", "dream.alert", "Alert v1");
    runtime.cards.enqueueSystemWake("firstmate", "dream.alert", "Alert v2");
    const sysBatch = runtime.cards.nextWakeBatch("firstmate");
    assert(sysBatch && sysBatch.notes.filter((n) => n.startsWith("Alert v")).length === 1 && sysBatch.notes.includes("Alert v2"), "System wakes of same type must coalesce");
    if (sysBatch) runtime.cards.acknowledgeWakeBatch("firstmate", sysBatch.id, sysBatch.notes);

    await runtime.stop();
    const chaseMate = "recovery-lane";
    const chaseCard = runtime.cards.create({
      mate: chaseMate,
      title: "Verify recovery escalation",
      body: "Stays held until chased through exponential backoff.",
      state: "held",
      holder: chaseMate,
      createdBy: "captain",
    });
    const chaseStart = chaseCard.updatedAt;
    runtime.cards.enqueueStaleChases(() => "firstmate", { baseMs: 1_000, maxIntervalMs: 8_000, maxCount: 2, now: chaseStart + 5_000 });
    assert(runtime.cards.nextWakeBatch(chaseMate)?.notes.length === 1, "Undelivered initial wake must pause chasing");
    const initBatch = runtime.cards.nextWakeBatch(chaseMate);
    assert(initBatch && initBatch.notes.length === 1, "Initial wake should be queued");
    runtime.cards.acknowledgeWakeBatch(chaseMate, initBatch.id, initBatch.notes);
    const deliveredAt = Date.now();
    runtime.cards.enqueueStaleChases(() => "firstmate", { baseMs: 1_000, maxIntervalMs: 8_000, maxCount: 2, now: deliveredAt + 500 });
    assert(runtime.cards.nextWakeBatch(chaseMate) === null, "Chase #1 must not fire before baseMs after delivery");
    runtime.cards.enqueueStaleChases(() => "firstmate", { baseMs: 1_000, maxIntervalMs: 8_000, maxCount: 2, now: deliveredAt + 1_100 });
    const b1 = runtime.cards.nextWakeBatch(chaseMate);
    assert(b1 && b1.notes.length === 1, "Chase #1 should fire at baseMs");
    runtime.cards.acknowledgeWakeBatch(chaseMate, b1.id, b1.notes);
    const d1 = Date.now();
    runtime.cards.enqueueStaleChases(() => "firstmate", { baseMs: 1_000, maxIntervalMs: 8_000, maxCount: 2, now: d1 + 1_500 });
    assert(runtime.cards.nextWakeBatch(chaseMate) === null, "Chase #2 must respect 2x exponential backoff");
    runtime.cards.enqueueStaleChases(() => "firstmate", { baseMs: 1_000, maxIntervalMs: 8_000, maxCount: 2, now: d1 + 2_100 });
    const b2 = runtime.cards.nextWakeBatch(chaseMate);
    assert(b2 && b2.notes.length === 1, "Chase #2 should fire at 2*baseMs");
    runtime.cards.acknowledgeWakeBatch(chaseMate, b2.id, b2.notes);
    const d2 = Date.now();
    runtime.cards.enqueueStaleChases(() => "firstmate", { baseMs: 1_000, maxIntervalMs: 8_000, maxCount: 2, now: d2 + 4_100 });
    const stalled = runtime.cards.get(chaseCard.id)!;
    assert(stalled.state === "held" && stalled.holder === "captain" && stalled.cardUi?.actions.length === 2, `Expected captain stall card at cap, got ${stalled.state}/${stalled.holder}`);
    runtime.cards.cancelCard(chaseCard.id, "Cleanup", "captain");

    const coalesceMate = "coalesce-lane";
    const c1 = runtime.cards.create({ mate: coalesceMate, title: "Burst A", body: "A", state: "held", holder: coalesceMate, createdBy: "captain" });
    const c2 = runtime.cards.create({ mate: coalesceMate, title: "Burst B", body: "B", state: "held", holder: coalesceMate, createdBy: "captain" });
    const deliveredBatches: string[][] = [];
    const batchCount = () => deliveredBatches.length;
    const testTurns = new MateTurns(1_000, 300);
    testTurns.poll(runtime.cards, new Set([coalesceMate]), async (_m, _id, notes) => { deliveredBatches.push(notes); }, () => {});
    assert(batchCount() === 0, "Coalesce window must hold wakes before 300ms");
    await new Promise((r) => setTimeout(r, 360));
    testTurns.poll(runtime.cards, new Set([coalesceMate]), async (_m, _id, notes) => { deliveredBatches.push(notes); }, () => {});
    await new Promise((r) => setTimeout(r, 80));
    assert(batchCount() === 1 && deliveredBatches[0]!.length === 2, `Expected 1 coalesced batch of 2 notes, got ${JSON.stringify(deliveredBatches)}`);
    runtime.cards.cancelCard(c1.id, "Cleanup", "captain");
    runtime.cards.cancelCard(c2.id, "Cleanup", "captain");

    const remoteCard = runtime.cards.create({ mate: "firstmate", title: "Remote host task", body: "Runs on frontera", project: "demo-app", host: "frontera", state: "queued" });
    const claimedRemote = runtime.cards.claimNextQueued([runtime.configStore.getLocalHost().id, "frontera"], 1_000);
    assert(claimedRemote?.id === remoteCard.id && claimedRemote.state === "running" && claimedRemote.attempts === 1, "Enabled remote host card must be claimable");
    assert(runtime.cards.renewLease(remoteCard.id, -1_000), "Lease renewal should update lease_until");
    assert(runtime.reapExpiredLeases() === 1, "Expired running lease must be reaped");
    assert(runtime.cards.get(remoteCard.id)?.state === "queued", "First expired lease should re-queue card");
    const claimed2 = runtime.cards.claimCard(remoteCard.id, 60_000)!;
    assert(claimed2.attempts === 2, "Second claim should increment attempts");
    runtime.cards.suspendWorker(remoteCard.id, claimed2.epoch);
    assert(runtime.reapExpiredLeases(Date.now() + 86_400_000) === 0, "Suspended claim must survive downtime");
    runtime.cards.renewLease(remoteCard.id, -1_000);
    assert(runtime.reapExpiredLeases() === 1, "True lease expiry must still requeue");
    const claimed3 = runtime.cards.claimCard(remoteCard.id, -1_000)!;
    assert(claimed3.attempts === 3, "Third claim should reach MAX_WORKER_ATTEMPTS");
    assert(runtime.reapExpiredLeases() === 1, "Expired lease at attempt cap must be reaped");
    const heldAfterCap = runtime.cards.get(remoteCard.id)!;
    assert(heldAfterCap.state === "held" && heldAfterCap.holder === "firstmate", `Expected held/firstmate after 3 attempts, got ${heldAfterCap.state}/${heldAfterCap.holder}`);
    runtime.cards.cancelCard(remoteCard.id, "Cleanup", "captain");

    const demoRepo = runtime.configStore.getRepo("demo-app")!;
    const noopCard = runtime.cards.create({ mate: "firstmate", title: "No-op verify check", body: "Check empty diff guard", project: "demo-app", state: "held" });
    const emptyVer = await runInternalVerification({
      card: noopCard,
      repo: { ...demoRepo, mergePolicy: "auto" },
      worktreePath: demoRepo.path,
      review: async () => { throw new Error("Empty diff should not start a review."); },
      decisions: runtime.decisions,
      scrubber: runtime.scrubber,
    });
    assert(!emptyVer.readyToMerge && emptyVer.reason.includes("no code changes"), `Empty diff must not auto-merge: ${JSON.stringify(emptyVer)}`);
    runtime.cards.cancelCard(noopCard.id, "Cleanup", "captain");
    console.log("   PASS: Exponential chase backoff, 3s coalesce, remote claim, lease reaping, startup recovery & empty-diff guard verified!");

    console.log("[7c/8] Testing Infinitary Careful review loop, live proof, rebase-and-reverify, UI verdict & restart survivability...");
    const reviewRepoPath = join(E2E_ROOT, "review-loop-repo");
    mkdirSync(reviewRepoPath, { recursive: true });
    const rgit = (...args: string[]) => execFileSync("git", ["-C", reviewRepoPath, ...args], { encoding: "utf8" }).trim();
    rgit("init", "-b", "main");
    rgit("config", "user.email", "e2e@fleet.local");
    rgit("config", "user.name", "Fleet E2E");
    writeFileSync(join(reviewRepoPath, "base.txt"), "base\n", "utf8");
    rgit("add", "base.txt");
    rgit("commit", "-m", "base");
    const reviewWt = join(E2E_ROOT, "review-loop-wt");
    rgit("worktree", "add", "-b", "fleet/review-builder", reviewWt, "main");
    const wtGit = (...args: string[]) => execFileSync("git", ["-C", reviewWt, ...args], { encoding: "utf8" }).trim();
    writeFileSync(join(reviewWt, "feature.ts"), `export const payload = "${"x".repeat(70_000)}end-marker";\n`, "utf8");
    wtGit("add", "feature.ts");
    wtGit("commit", "-m", "add large feature");

    const fullChange = await readReviewChange(reviewWt, "main");
    assert(fullChange.diff.includes("end-marker"), "readReviewChange must inspect full >70KB patch without truncation");
    writeFileSync(join(reviewWt, "dirty.tmp"), "dirty", "utf8");
    let dirtyFailed = false;
    try { await readReviewChange(reviewWt, "main"); } catch { dirtyFailed = true; }
    assert(dirtyFailed, "readReviewChange must reject uncommitted worktree changes");
    rmSync(join(reviewWt, "dirty.tmp"));

    const sampleFinding = { id: "F1", severity: "warning" as const, action: "auto-fix" as const, file: "feature.ts", line: 1, text: "Trim payload size." };
    const clearSample = { head: fullChange.head, code: "clear" as const, risk: "low" as const, note: "Verified full diff.", findings: [] };
    for (const bad of [
      undefined,
      { ...clearSample, head: "0".repeat(40) },
      { ...clearSample, code: "findings" },
      { ...clearSample, findings: [sampleFinding] },
      { ...clearSample, findings: [{ ...sampleFinding, severity: "info", action: "ask-user" }] },
    ]) {
      let threw = false;
      try { validateVerdict(bad, fullChange.head); } catch { threw = true; }
      assert(threw, `validateVerdict must reject invalid verdict: ${JSON.stringify(bad)}`);
    }
    assert(validateVerdict({ ...clearSample, findings: [{ ...sampleFinding, severity: "info", action: "no-op" }] }, fullChange.head).code === "clear", "clear verdict should allow info/no-op");

    const carefulRepo = runtime.configStore.upsertRepo({
      id: "review-loop-repo",
      name: "Review Loop Repo",
      source: reviewRepoPath,
      path: reviewRepoPath,
      hostId: runtime.configStore.getLocalHost().id,
      baseBranch: "main",
      mergePolicy: "auto",
      rigor: "careful",
      review_reviewer_per_round: "same",
      sandbox: true,
      cowPaths: ["node_modules"],
      startupScript: "",
      maxReviewRounds: 3,
    });
    const reviewBuilder = runtime.cards.create({
      mate: "firstmate",
      title: "Careful review builder task",
      body: "Implement feature.ts and prove it works live.",
      project: carefulRepo.id,
      rigor: "careful",
      state: "held",
    });
    const boundBuilder = runtime.cards.updateExecution(reviewBuilder.id, { worktreePath: reviewWt, branchName: "fleet/review-builder" })!;

    for (const badReview of [async () => { throw new Error("timeout"); }, async () => null, async () => ({ verdict: { ...clearSample, head: "0".repeat(40) } })]) {
      const failRes = await runInternalVerification({
        card: boundBuilder,
        repo: carefulRepo,
        worktreePath: reviewWt,
        evidence: "Verified locally.",
        review: badReview as never,
        decisions: runtime.decisions,
        scrubber: runtime.scrubber,
      });
      assert(failRes.verify.status === "failed" && !failRes.readyToMerge && !failRes.needsCaptainMerge, "Failed/missing reviewer must fail closed");
    }

    const askVerdict = validateVerdict({
      head: fullChange.head,
      code: "findings",
      risk: "medium",
      note: "Needs captain choice before auto-fix.",
      findings: [
        sampleFinding,
        { id: "F2", severity: "warning", action: "ask-user", file: "feature.ts", line: 1, text: "Keep 70KB payload limit?" },
      ],
    }, fullChange.head);
    const askVerify = { status: "failed" as const, verifiedHead: fullChange.head, reviewRounds: 1, reviewerModel: "test/reviewer", verdict: askVerdict, reviewNotes: askVerdict.note, updatedAt: Date.now() };
    runtime.cards.updateExecution(boundBuilder.id, { verify: askVerify });
    assert(routeFindings(runtime.cards, runtime.cards.get(boundBuilder.id)!, askVerify), "routeFindings should create captain question child");
    const qChild = runtime.cards.list({ mate: "firstmate" }).find((c) => c.branchFrom === boundBuilder.id && c.createdBy === "system:review-question");
    assert(qChild && qChild.state === "held" && qChild.holder === "captain", "Question child must be held by captain");
    assert(runtime.cards.enqueueStaleChases(() => null, { baseMs: 0, now: Date.now() + 60_000 }) >= 0, "Stale chase check ran");
    assert(!runtime.cards.listEntries(boundBuilder.id).some((e) => e.text.includes("still waiting")), "Builder chase must be suppressed while captain question child is held");

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForSelector('aside button:has-text("Careful review builder task")');
    await page.click('aside button:has-text("Careful review builder task")');
    await page.waitForSelector('text=verdict: findings');
    await page.waitForSelector('text=feature.ts:1');
    await page.waitForSelector('text=rigor: careful');
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(SHOTS_DIR, "10-review-verdict.png"), fullPage: false });
    console.log("   PASS: Structured review verdict, risk badge, rigor badge & findings UI verified!");

    assert(resolveReviewQuestion(runtime.cards, qChild, "Decline F2; apply F1"), "resolveReviewQuestion should answer captain question");
    assert(runtime.cards.get(qChild.id)?.state === "done", "Question child should close when captain answers");
    assert(runtime.cards.get(boundBuilder.id)?.state === "queued" && runtime.cards.get(boundBuilder.id)?.attempts === 0, "Builder should re-queue with reset attempts after captain answer");

    const rTools = new ReviewWorkerTools((s) => s);
    let revTurn = 0;
    const mockConv = {
      id: 9001,
      submit: async () => ({
        wait: async () => {
          const a = rTools.assignments.get("9001")!;
          revTurn++;
          const diffOut = await rTools.execute("9001", ["read", "diff", "feature.ts"]);
          assert(diffOut.exitCode === 0, `fleet-review read diff failed: ${diffOut.stdout}`);
          const v = revTurn === 1
            ? { head: a.head, code: "findings", risk: "medium", note: "Fix payload.", findings: [sampleFinding] }
            : { head: a.head, code: "clear", risk: "low", note: revTurn === 2 ? "Patch clean; needs live proof." : "Live proof accepted.", findings: [] };
          const vOut = await rTools.execute("9001", ["verdict", JSON.stringify(v)]);
          assert(vOut.exitCode === 0, `fleet-review verdict failed: ${vOut.stdout}`);
          return { status: "done" };
        },
      }),
    };
    const mockHarness = {
      createConversation: async (p: { agent: { extensions: { name: string }[] } }) => {
        assert(p.agent.extensions.map((e) => e.name).join(",") === "fleet-review", "Reviewer must only have read-only fleet-review extension");
        return mockConv;
      },
      conversation: async () => mockConv,
    };
    const runMockReview = async () => runReviewRound({
      cards: runtime.cards,
      builder: runtime.cards.get(boundBuilder.id)!,
      tools: rTools,
      fresh: false,
      maxRounds: 3,
      host: runtime.configStore.getLocalHost(),
      router: { resolveReviewer: async () => ({ provider: "test", modelId: "reviewer-1", thinkingLevel: "low" }) } as never,
      harness: mockHarness as never,
      scrub: (s) => s,
      change: await readReviewChange(reviewWt, "main"),
    });

    const round1 = await runMockReview();
    assert(round1.verdict.code === "findings", "Round 1 should return findings");
    writeFileSync(join(reviewWt, "feature.ts"), 'export const payload = "clean-fix";\n', "utf8");
    wtGit("add", "feature.ts");
    wtGit("commit", "-m", "apply fix");
    const round2 = await runMockReview();
    assert(round2.verdict.code === "clear" && !round2.proofAccepted, "Round 2 clear verdict must require live proof before proofAccepted");
    runtime.cards.addEntry(boundBuilder.id, { by: `worker:${boundBuilder.id}`, kind: "reply", text: `**LIVE PROOF ${round2.verdict.head}:** Executed feature.ts and observed clean-fix output.` });
    const round3 = await runMockReview();
    assert(round3.verdict.code === "clear" && round3.proofAccepted === true, "Round 3 must accept head-bound live proof");

    const badLand = await landBranchOnBase({ repo: carefulRepo, worktreePath: reviewWt, branchName: "fleet/review-builder", verifiedHead: "0".repeat(40) });
    assert(badLand.status === "failed" && badLand.message.includes("changed"), `landBranchOnBase must refuse unverified head: ${JSON.stringify(badLand)}`);

    writeFileSync(join(reviewRepoPath, "other.txt"), "main moved forward\n", "utf8");
    rgit("add", "other.txt");
    rgit("commit", "-m", "advance main");
    const behindLand = await landBranchOnBase({ repo: carefulRepo, worktreePath: reviewWt, branchName: "fleet/review-builder", verifiedHead: round3.verdict.head });
    assert(behindLand.status === "behind", `Expected behind when main advances, got ${JSON.stringify(behindLand)}`);
    const rebased = await rebaseWorktreeOntoBase({ repo: carefulRepo, worktreePath: reviewWt });
    assert(rebased.status === "rebased", `Expected clean rebase, got ${JSON.stringify(rebased)}`);
    const carriedRound = await runMockReview();
    assert(carriedRound.round === round3.round && carriedRound.proofAccepted === true && carriedRound.verdict.head === wtGit("rev-parse", "HEAD"), "Identical rebased patch should carry clear verdict + proofAccepted without re-running reviewer");
    const finalLand = await landBranchOnBase({ repo: carefulRepo, worktreePath: reviewWt, branchName: "fleet/review-builder", verifiedHead: carriedRound.verdict.head });
    assert(finalLand.status === "merged", `Expected merged after rebase + re-verify, got ${JSON.stringify(finalLand)}`);

    const orphanParent = runtime.cards.create({ mate: "firstmate", title: "Cancel child cleanup", body: "Verify review child closes on cancel", project: carefulRepo.id, state: "held" });
    const orphanReview = runtime.cards.create({ mate: "firstmate", branchFrom: orphanParent.id, title: "Review: Cancel child cleanup", body: "review", createdBy: "system:review", state: "held" });
    runtime.cards.cancelCard(orphanParent.id, "Done testing", "captain");
    assert(runtime.cards.get(orphanReview.id)?.state === "canceled", "Canceling builder card must cancel open system:review child");
    runtime.cards.closeCard(boundBuilder.id, "Landed in E2E", "system:landing");
    console.log("   PASS: Careful review loop, live proof, fingerprint carryover, rebase-and-reverify & child cleanup verified!");

    const parkCard = runtime.cards.create({ mate: "firstmate", title: "Survive restart test", body: "Verify graceful shutdown parks running claim without burning attempts", project: "demo-app", state: "queued" });
    assert(runtime.cards.claimNextQueued([runtime.configStore.getLocalHost().id], 60_000, [parkCard.id]) === null, "claimNextQueued must exclude active/merge-gated card IDs");
    const claimedPark = runtime.cards.claimCard(parkCard.id, 60_000)!;
    assert(claimedPark.attempts === 1 && claimedPark.state === "running", "Park card claimed cleanly");
    runtime.cards.suspendWorker(parkCard.id, claimedPark.epoch, "Checkpointed before daemon restart");
    assert(runtime.cards.get(parkCard.id)?.leaseUntil === null && runtime.cards.get(parkCard.id)?.state === "running", "Suspended worker must have null lease and remain running");

    assert(consoleErrors.length === 0, `Unexpected browser errors: ${consoleErrors.join(" | ")}`);
    await browser.close();
    server.stop();
    await runtime.stop();
    runtime.cards.close();

    const restarted = await createFleetInstance({ fleetHome: E2E_HOME, startScheduler: false });
    try {
      const parkedBeforeStart = restarted.cards.get(parkCard.id)!;
      assert(parkedBeforeStart.state === "running" && parkedBeforeStart.attempts === 1 && parkedBeforeStart.leaseUntil === null, "Parked card must persist across daemon stop without consuming retries");
      assert(!restarted.cards.listEntries(parkCard.id).some((e) => e.text.includes("Harness is closed")), "Graceful shutdown must not log Harness is closed error");
      restarted.cards.cancelCard(parkCard.id, "Cleanup after restart check", "captain");
      console.log("   PASS: Graceful daemon restart survivability verified!");
    } finally {
      await restarted.stop();
      restarted.cards.close();
    }

    console.log("[8/8] ALL E2E ASSERTIONS PASSED WITH ZERO PAGE ERRORS!");
    return;
  } finally {
    await browser.close().catch(() => {});
    server.stop();
    await runtime.stop().catch(() => {});
    try { runtime.cards.close(); } catch {}
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
