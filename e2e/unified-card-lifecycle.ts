import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { chromium, type Browser } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { findChromeBinary } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";
import { createGitFixture } from "../test-support/gitFixture.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-unified-lifecycle-"));
const SHOTS = process.argv.includes("--shots");
const SHOTS_DIR = join(import.meta.dir, "screenshots");

const PLAN_OPENUI = [
  `$rollout = "canary"`,
  `root = Col([`,
  `  Title("Notifications Plan", "md"),`,
  `  SegmentedControl($rollout, ["canary", "staged", "all"], "Rollout pace"),`,
  `  Text("Compare push digest cadence before building."),`,
  `])`,
].join("\n");

const PLAN_TSX_V1 = `
export default function PlanV1() {
  return (
    <div style={{ display: "grid", gap: 10 }}>
      <section data-section="Plan Scope" style={{ padding: 12, borderRadius: 10, border: "1px solid var(--border-subtle)", background: "var(--bg-surface)" }}>
        <h3 style={{ margin: 0, fontSize: 16 }}>Notifications v1</h3>
        <p style={{ margin: "4px 0 0", color: "var(--text-secondary)", fontSize: 13 }}>Batch alerts every 30 minutes with quiet hours.</p>
      </section>
    </div>
  );
}
`;

const PLAN_TSX_V2 = `
export default function PlanV2() {
  return (
    <div style={{ display: "grid", gap: 10 }}>
      <section data-section="Plan Scope" style={{ padding: 12, borderRadius: 10, border: "1px solid var(--border-subtle)", background: "var(--bg-surface)" }}>
        <h3 style={{ margin: 0, fontSize: 16 }}>Notifications v2</h3>
        <p style={{ margin: "4px 0 0", color: "var(--text-secondary)", fontSize: 13 }}>Batch alerts every 15 minutes with quiet hours and urgent bypass.</p>
      </section>
    </div>
  );
}
`;

const PROTO_TSX_V1 = `
export default function SidebarProtoV1() {
  return (
    <div style={{ display: "grid", gap: 10 }}>
      <section data-section="Sidebar Option A" style={{ padding: 12, borderRadius: 10, border: "1px solid var(--border-subtle)", background: "var(--bg-surface)" }}>
        <h3 style={{ margin: 0, fontSize: 16 }}>Compact Sidebar (200px)</h3>
        <p style={{ margin: "4px 0 0", color: "var(--text-secondary)", fontSize: 13 }}>Single-column project tree with collapsed badges.</p>
      </section>
    </div>
  );
}
`;

const PROTO_TSX_V2 = `
export default function SidebarProtoV2() {
  return (
    <div style={{ display: "grid", gap: 10 }}>
      <section data-section="Sidebar Option A" style={{ padding: 12, borderRadius: 10, border: "1px solid var(--border-subtle)", background: "var(--bg-surface)" }}>
        <h3 style={{ margin: 0, fontSize: 16 }}>Compact Sidebar (240px)</h3>
        <p style={{ margin: "4px 0 0", color: "var(--text-secondary)", fontSize: 13 }}>Widened to 240px per captain pin with clear unread counts.</p>
      </section>
    </div>
  );
}
`;

const shellQuote = (s: string) => `'${s.replace(/'/gu, "'\\''")}'`;

const waitUntil = async (fn: () => boolean, label: string, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await Bun.sleep(40);
  }
  throw new Error(`Timed out waiting for: ${label}`);
};

const fixtureRoot = mkdtempSync(join(tmpdir(), "fleet-unified-git-"));
const fixture = createGitFixture(fixtureRoot);
const repoPath = join(fixture.root, "demo-app");
mkdirSync(repoPath, { recursive: true });
fixture.init(repoPath);
fixture.git(repoPath, "commit", "--allow-empty", "-m", "Initial commit");
let browser: Browser | null = null;

try {
  const seenMatePrompts: string[] = [];
  const seenWorkerPrompts: string[] = [];
  let protoRuns = 0;

  const runtime = await createFleetInstance({
    fleetHome: home,
    peerDiscovery: () => [],
    startScheduler: false,
    beforeStart: (inst) => {
      installFauxE2eProviders(inst.router.models, {
        scenario: (user, toolResults) => {
          if (user.startsWith("Captain message from card ")) {
            seenMatePrompts.push(user);
            return fauxAssistantMessage("Received your card feedback and updated the plan.");
          }
          if (user.includes("Notifications Plan") && !user.startsWith("Captain message from card ")) {
            seenWorkerPrompts.push(user);
            if (toolResults === 0) {
              return fauxAssistantMessage([
                fauxToolCall("bash", {
                  command: `fleet-worker handoff --status done --summary "Implemented notifications per approved plan"`,
                }),
              ], { stopReason: "toolUse" });
            }
            return fauxAssistantMessage("Implemented notifications.");
          }
          if ((user.includes("Prototype Sidebar") || user.includes("Widen the compact sidebar to 240px")) && !user.startsWith("Captain message from card ")) {
            seenWorkerPrompts.push(user);
            if (toolResults === 0) {
              protoRuns += 1;
              if (protoRuns === 1) {
                const actions = JSON.stringify([
                  { id: "build", label: "Build chosen", style: "primary", isDefault: true, effect: "approve" },
                  { id: "drop", label: "Drop", style: "danger", declines: true, effect: "decline" },
                ]);
                return fauxAssistantMessage([
                  fauxToolCall("bash", {
                    command: `fleet-worker ui --tsx ${shellQuote(PROTO_TSX_V1)} --title "Sidebar prototypes v1" && fleet-worker handoff --status needs-decision --summary "Prototype v1 ready for review" --actions ${shellQuote(actions)}`,
                  }),
                ], { stopReason: "toolUse" });
              }
              if (protoRuns === 2) {
                return fauxAssistantMessage([
                  fauxToolCall("bash", {
                    command: `fleet-worker ui --tsx ${shellQuote(PROTO_TSX_V2)} --title "Sidebar prototypes v2" && fleet-worker report --status needs-decision --summary "Widened compact sidebar to 240px"`,
                  }),
                ], { stopReason: "toolUse" });
              }
              return fauxAssistantMessage([
                fauxToolCall("bash", {
                  command: `fleet-worker handoff --status done --summary "Built chosen sidebar layout"`,
                }),
              ], { stopReason: "toolUse" });
            }
            return fauxAssistantMessage("Prototype step complete.");
          }
          return undefined;
        },
      });
    },
  });

  const repo = runtime.configStore.upsertRepo({
    id: "demo-app",
    name: "Demo App",
    source: repoPath,
    path: repoPath,
    hostId: runtime.configStore.getLocalHost().id,
    baseBranch: "main",
    cowPaths: [],
    startupScript: "",
  });

  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  const baseUrl = `http://127.0.0.1:${server.port}`;

  try {
    await runtime.start();
    const mateTok = runtime.getOperatorToken();
    const runAxi = (args: string[]) => runtime.executeAxi(mateTok, args);
    const createRes = await runAxi([
      "card", "create", "--ask",
      "--title", "Notifications Plan",
      "--project", repo.id,
      "--summary", "Review notification batching plan before dispatch.",
      "--openui", PLAN_OPENUI,
      "--tsx", PLAN_TSX_V1,
      "--actions", JSON.stringify([
        { id: "build", label: "Build this", style: "primary", isDefault: true, effect: "approve" },
        { id: "drop", label: "Drop", style: "danger", declines: true, effect: "decline" },
      ]),
    ]);
    assert.equal(createRes.exitCode, 0, createRes.stdout);
    const planCardId = /card:\s*(c-\d+)/u.exec(createRes.stdout)?.[1];
    assert(planCardId, `Expected card id in create output: ${createRes.stdout}`);
    assert(createRes.stdout.includes(`[[card:${planCardId}]]`), `Expected inline token hint: ${createRes.stdout}`);
    const inlineMsg = { id: crypto.randomUUID(), mateId: "firstmate", role: "assistant" as const, text: `Here is the interactive plan:\n\n[[card:${planCardId}]]`, ts: Date.now() + 5 };
    runtime.getChatHistory("firstmate").push(inlineMsg);
    runtime.bus.publish("chat.message", { message: inlineMsg });

    browser = await chromium.launch({
      executablePath: process.env.CHROME_PATH ?? findChromeBinary(),
      chromiumSandbox: process.env.FLEET_WORKER_SANDBOX !== "1",
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto(baseUrl);
    const planArticle = page.getByRole("article", { name: "Notifications Plan", exact: true });
    await planArticle.waitFor();
    await planArticle.getByText("Plan", { exact: true }).waitFor();

    await planArticle.getByRole("button", { name: "staged", exact: true }).click();
    await waitUntil(() => runtime.cards.get(planCardId)?.cardUi?.uiState["$rollout"] === "staged", "OpenUI selection saved");

    await planArticle.getByRole("switch", { name: "Annotate", exact: true }).click();
    await planArticle.locator("[data-fleet-openui] h3", { hasText: "Notifications Plan" }).click();
    await page.locator('[data-fleet-pin-popover] input[aria-label="Annotation comment"]').fill("Use 15 min batches with urgent bypass");
    await page.getByRole("button", { name: "Add pin", exact: true }).click();
    await planArticle.getByRole("button", { name: "Send 1 annotation to First Mate", exact: true }).waitFor();
    if (SHOTS) {
      mkdirSync(SHOTS_DIR, { recursive: true });
      await page.screenshot({ path: join(SHOTS_DIR, "unified-plan-iterate.png"), animations: "disabled" });
    }
    await planArticle.getByRole("button", { name: "Send 1 annotation to First Mate", exact: true }).click();
    await planArticle.getByText(/Sent to First Mate/u).waitFor();

    await waitUntil(() => seenMatePrompts.some((p) => p.includes("Use 15 min batches with urgent bypass") && p.includes("in-place visual feedback") && p.includes('"$rollout":"staged"')), "First Mate receives in-place visual feedback with interactive state");
    assert.equal(runtime.cards.get(planCardId)?.holder, "captain", "Plan card stays open with captain after iteration");
    assert.equal(runtime.cards.get(planCardId)?.cardUi?.uiState["$rollout"], "staged", "Iteration preserves interactive state");

    const updateRes = await runAxi([
      "card", "update", planCardId,
      "--tsx", PLAN_TSX_V2,
      "--summary", "Updated to 15 min batches with urgent bypass.",
    ]);
    assert.equal(updateRes.exitCode, 0, updateRes.stdout);
    const updatedPlan = runtime.cards.get(planCardId)!;
    assert.equal(updatedPlan.cardUi?.canvas?.version, 2, "Update increments canvas to v2");
    assert.equal(updatedPlan.cardUi?.uiState["$rollout"], "staged", "In-place update preserves interactive state");

    await planArticle.getByRole("button", { name: "Build this", exact: true }).click();
    await planArticle.getByText("Resolved", { exact: true }).waitFor();
    await waitUntil(() => runtime.cards.get(planCardId)?.holder === "firstmate", "Build action hands card to First Mate");

    const dispatchRes = await runAxi([
      "card", "dispatch", planCardId,
      "--project", repo.id,
      "--body", "Implement 15-minute batched notifications with quiet hours and urgent bypass.",
    ]);
    assert.equal(dispatchRes.exitCode, 0, dispatchRes.stdout);
    const dispatched = runtime.cards.get(planCardId)!;
    assert.equal(dispatched.state, "queued");
    assert.equal(dispatched.holder, "worker");
    assert(dispatched.plan?.canvas?.version === 2, "Same-card dispatch snapshots approved plan canvas v2");
    assert.equal(dispatched.plan?.uiState["$rollout"], "staged", "Same-card dispatch snapshots approved plan selections");

    const claimedPlan = runtime.cards.claimCard(planCardId)!;
    await runtime.runWorkerCard(claimedPlan);
    assert(seenWorkerPrompts.some((p) => p.includes("Approved visual plan attached") && p.includes('"$rollout":"staged"') && p.includes("Canvas v2 (tsx)")), `Worker prompt missing approved plan snapshot: ${seenWorkerPrompts.join("\n---\n")}`);

    await page.locator(`aside [data-card-id="${planCardId}"] button`).click();
    await page.getByText("Approved Plan", { exact: true }).waitFor();
    await page.getByText("Approved Plan", { exact: true }).click();
    await page.getByText('"$rollout": "staged"', { exact: false }).waitFor();
    if (SHOTS) {
      await page.screenshot({ path: join(SHOTS_DIR, "unified-approved-plan-detail.png"), animations: "disabled" });
    }
    console.log("PASS: Plan Card -> in-place Mate iteration (uiState preserved) -> same-card Build dispatch + Approved Plan snapshot verified.");

    const protoCreate = await runAxi([
      "card", "create", "--dispatch",
      "--project", repo.id,
      "--title", "Prototype Sidebar",
      "--body", "Build an interactive TSX prototype comparing compact sidebar layouts.",
    ]);
    assert.equal(protoCreate.exitCode, 0, protoCreate.stdout);
    const protoCardId = /card:\s*(c-\d+)/u.exec(protoCreate.stdout)?.[1];
    assert(protoCardId, `Expected prototype card id: ${protoCreate.stdout}`);

    await runtime.runWorkerCard(runtime.cards.claimCard(protoCardId)!);
    const heldProto = runtime.cards.get(protoCardId)!;
    assert.equal(heldProto.state, "held");
    assert.equal(heldProto.holder, "firstmate");
    assert.equal(heldProto.cardUi?.visualAuthor, "worker");
    assert.equal(heldProto.cardUi?.canvas?.version, 1);

    const detailOut = await runAxi(["card", "get", protoCardId]);
    assert.equal(detailOut.exitCode, 0);
    assert(detailOut.stdout.includes("visual_author: worker"), detailOut.stdout);

    const escOut = await runAxi(["card", "escalate", protoCardId]);
    assert.equal(escOut.exitCode, 0, escOut.stdout);
    assert.equal(runtime.cards.get(protoCardId)?.holder, "captain");
    assert.equal(runtime.cards.get(protoCardId)?.cardUi?.visualAuthor, "worker");

    for (let b = runtime.cards.dequeueWakes("firstmate"); b; b = runtime.cards.dequeueWakes("firstmate")) {
      runtime.cards.ackWakes("firstmate", b.batchId, b.notes);
    }

    await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: /^Inbox\b/u }).click();
    const protoRow = page.getByRole("article", { name: "Prototype Sidebar", exact: true });
    await protoRow.waitFor();
    await protoRow.getByRole("button", { name: "Open", exact: true }).click();
    await protoRow.getByRole("switch", { name: "Annotate", exact: true }).click();
    const protoFrame = protoRow.frameLocator("iframe[data-fleet-canvas-frame]");
    await protoFrame.getByText("Compact Sidebar (200px)", { exact: true }).waitFor();
    await protoFrame.getByText("Compact Sidebar (200px)", { exact: true }).click();
    await page.locator('[data-fleet-pin-popover] input[aria-label="Annotation comment"]').fill("Widen the compact sidebar to 240px");
    await page.getByRole("button", { name: "Add pin", exact: true }).click();
    await protoRow.getByRole("button", { name: "Send 1 annotation to worker", exact: true }).waitFor();
    if (SHOTS) {
      await page.screenshot({ path: join(SHOTS_DIR, "unified-worker-prototype-iterate.png"), animations: "disabled" });
    }
    await protoRow.getByRole("button", { name: "Send 1 annotation to worker", exact: true }).click();

    await waitUntil(() => {
      const current = runtime.cards.get(protoCardId);
      return current?.state === "held" && current.holder === "captain" && current.cardUi?.canvas?.version === 2 && !runtime["activeWorkers"].has(protoCardId);
    }, "Direct worker revision finishes and resurfaces Canvas v2 straight to captain");
    assert.equal(runtime.cards.dequeueWakes("firstmate"), null, "Direct captain-to-worker iteration must stay quiet and not wake First Mate");
    assert(runtime.cards.listEntries(protoCardId).some((e) => e.by === "captain" && e.meta?.directToWorker === true && e.text.includes("Widen the compact sidebar to 240px")), "Direct iteration entry recorded on card");
    assert(seenWorkerPrompts.some((p) => p.includes("Widen the compact sidebar to 240px")), "Worker received captain annotation directly");

    await protoRow.getByRole("button", { name: "Open", exact: true }).click().catch(() => {});
    await protoFrame.getByText("Compact Sidebar (240px)", { exact: true }).waitFor();
    await protoRow.getByRole("button", { name: "Build chosen", exact: true }).click();
    await waitUntil(() => runtime.cards.get(protoCardId)?.holder === "firstmate", "Decision action still routes to First Mate, not straight to worker");

    const returnBuild = await runAxi(["card", "return", protoCardId, "--summary", "Captain approved 240px compact sidebar; build it cleanly."]);
    assert.equal(returnBuild.exitCode, 0, returnBuild.stdout);
    const builtProto = runtime.cards.get(protoCardId)!;
    assert.equal(builtProto.state, "queued");
    assert.equal(builtProto.plan?.canvas?.version, 2, "Mate return snapshots approved prototype Canvas v2");

    await runtime.runWorkerCard(runtime.cards.claimCard(protoCardId)!);
    assert.equal(runtime.cards.get(protoCardId)?.state, "held");
    assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join("; ")}`);
    console.log("PASS: Worker prototype -> direct captain annotation iteration -> Canvas v2 resurface -> Mate-routed Build decision + plan snapshot verified.");
  } finally {
    if (browser) await browser.close();
    server.stop(true);
    await runtime.stop();
    runtime.cards.close();
  }
} finally {
  rmSync(fixtureRoot, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}
