import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { createGitFixture } from "../test-support/gitFixture.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";
import { screenshot } from "./screenshot.ts";
import { CdpPage } from "./cdp.ts";

export async function verifyDeployWatch(root: string, shots: boolean) {
  const fixture = createGitFixture(root), home = join(fixture.root, "fleet"), source = join(fixture.root, "source");
  mkdirSync(source); fixture.init(source); fixture.git(source, "commit", "--allow-empty", "-m", "Initial release");
  const start = async () => {
    const runtime = await createFleetInstance({ fleetHome: home, startScheduler: false, pollIntervalMs: 600_000, peerDiscovery: () => [], beforeStart: (inst) => installFauxE2eProviders(inst.router.models, { scenario: (prompt, count, ctx) => {
      if (count > 0 && !ctx.lastToolResult.includes("Reported")) throw Error(ctx.lastToolResult);
      let command: string;
      if (prompt.includes("deployment landed")) command = 'fleet-worker report --status watching --summary "Live verified" --evidence "Smoke passed"';
      else if (prompt.includes("deployment ended")) command = 'fleet-worker report --status done --summary "Window complete" --evidence "Live SHA confirmed; health and smoke passed"';
      else if (prompt.includes("deployment unhealthy")) command = 'git switch -c revert-release && git -c user.name=Worker -c user.email=worker@example.invalid revert --no-edit HEAD && fleet-worker report --status regressed --pr https://github.com/example/app/pull/2 --summary "Revert for review" --evidence "Health check failed"';
      else if (prompt.includes("deployment timeout")) command = 'fleet-worker report --status blocked --summary "Deploy never landed" --evidence "No matching commit"';
      else if (prompt.includes("Ship approved release")) command = 'head=$(git rev-parse HEAD) && git -C "$(git rev-parse --git-common-dir)/.." merge --ff-only "$head" && fleet-worker report --status merged --commit "$(git rev-parse HEAD)" --summary "Fast-forwarded main"';
      else if (prompt.includes("Stage release")) command = 'echo "$FLEET_CARD_ID" >> releases && git add releases && git -c user.name=Worker -c user.email=worker@example.invalid commit -m Release && fleet-worker report --status ready-to-merge --summary "Review release" --pr https://github.com/example/app/pull/1';
      else return;
      return fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" });
    } }) });
    const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0, webDistDir: resolve("web/dist") }); await runtime.start();
    return { runtime, server, stop: async () => { await runtime.stop(); server.stop(true); runtime.cards.close(); } };
  };
  let app = await start();
  const mate = async (...args: string[]) => { const r = await app.runtime.executeAxi(app.runtime.getOperatorToken(), args); assert.equal(r.exitCode, 0, r.stdout); };
  const run = async (id: string) => { await app.runtime.runWorkerCard(app.runtime.cards.claimCard(id)!); return app.runtime.cards.get(id)!; };
  try {
    const { repo } = await app.runtime.addOrCloneRepo({ id: "release", name: "Release service", source });
    for (const mode of ["clean", "regressed", "timeout", "unwatched"]) {
      rmSync(join(repo.path, "unhealthy"), { force: true });
      const config = { liveVersion: "cat deployed", health: "test ! -e unhealthy", smoke: "git status --short", windowMinutes: mode === "clean" ? 0.01 : 30, timeoutMinutes: mode === "timeout" ? 0.00001 : 30 };
      await mate("setup", "update-repo", "--id", repo.id, "--deploy", JSON.stringify(mode === "unwatched" ? null : config));
      const task = app.runtime.cards.create({ title: `Release: ${mode}`, body: `Stage release ${mode}`, project: repo.id, mate: "firstmate", state: "queued" });
      const dependent = app.runtime.cards.create({ title: "Follow-up", body: "Follow-up", project: repo.id, mate: "firstmate", needs: [task.id] });
      const ready = await run(task.id); assert.equal(ready.workerStatus, "ready-to-merge");
      await mate("return", task.id, "--approve", "--summary", "Ship approved release");
      const merged = await run(task.id); assert.equal(merged.state, mode === "unwatched" ? "done" : "watching"); assert.equal(app.runtime.cards.get(dependent.id)?.state, "queued");
      if (mode === "unwatched") continue;
      if (mode === "clean") fixture.git(repo.path, "commit", "--allow-empty", "-m", "Later release");
      const deployed = fixture.git(repo.path, "rev-parse", "main");
      if (mode !== "timeout") writeFileSync(join(repo.path, "deployed"), deployed);
      await app.runtime.checkDeployments(); const landed = await run(task.id); assert.equal(landed.conversationId, ready.conversationId);
      if (mode === "timeout") { assert.equal(landed.state, "held"); assert.equal(landed.watch?.reason, "timeout"); continue; }
      assert.equal(landed.state, "watching"); assert.equal(landed.watch?.live, deployed); if (mode === "clean") assert.notEqual(deployed, merged.watch?.commit);
      if (mode === "regressed") writeFileSync(join(repo.path, "unhealthy"), "alert");
      if (mode === "clean") {
        await app.stop(); app = await start(); assert.equal(app.runtime.cards.get(task.id)?.state, "watching");
        await Bun.sleep(Math.max(0, landed.watch!.endsAt! - Date.now()));
      }
      if (shots && mode === "regressed") {
        await screenshot(app.server.url.href, resolve("artifacts/watching-board.png"), `aside [data-card-id="${task.id}"]`);
        const page = await CdpPage.launch({ userDataDir: join(fixture.root, "chrome"), captureShots: true });
        try { await page.goto(app.server.url.href); await page.clickSelector(`aside [data-card-id="${task.id}"] button`); await page.waitForSelector('main [title="Watching"]'); await page.screenshot(resolve("artifacts/watching-desktop.png")); await page.setViewport(390, 844, 2); await page.screenshot(resolve("artifacts/watching-phone.png")); } finally { await page.close(); }
      }
      await app.runtime.checkDeployments(); const finished = await run(task.id); assert.equal(finished.conversationId, ready.conversationId); assert.equal(finished.state, mode === "clean" ? "done" : "held");
      if (mode === "regressed") assert.equal(finished.prUrl, "https://github.com/example/app/pull/2");
    }
    console.log("PASS: Approved worker merges, parked deploy wakes, restart, regression/revert review, timeout and no-deploy completion");
  } finally { await app.stop(); fixture.close(); }
}
