import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { shellQuote } from "../src/runner/hosts.ts";
import { createGitFixture } from "../test-support/gitFixture.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";
import { screenshot } from "./screenshot.ts";
import { CdpPage } from "./cdp.ts";

export async function verifyDeployWatch(root: string, shots: boolean) {
  const fixture = createGitFixture(root), home = join(fixture.root, "fleet"), source = join(fixture.root, "source");
  mkdirSync(source); fixture.init(source); fixture.git(source, "commit", "--allow-empty", "-m", "Initial release");
  let unhealthyAction: "regressed" | "watching" | "done" = "regressed";
  let publishViaOrigin = "";
  const start = async () => {
    const runtime = await createFleetInstance({ fleetHome: home, startScheduler: false, pollIntervalMs: 600_000, peerDiscovery: () => [], beforeStart: (inst) => installFauxE2eProviders(inst.router.models, { scenario: (prompt, count, ctx) => {
      if (count > 0 && !ctx.lastToolResult.includes("Reported")) throw Error(ctx.lastToolResult);
      let command: string;
      if (prompt.includes("deployment landed")) command = 'fleet-worker report --status watching --summary "Live verified" --evidence "Smoke passed"';
      else if (prompt.includes("deployment ended")) command = 'fleet-worker report --status done --summary "Window complete" --evidence "Live SHA confirmed; health and smoke passed"';
      else if (prompt.includes("deployment unhealthy")) {
        command = unhealthyAction === "watching"
          ? 'fleet-worker report --status watching --summary "Transient blip recovered" --evidence "Live SHA, health, and smoke pass"'
          : unhealthyAction === "done"
            ? 'fleet-worker report --status done --summary "Recovered at window end" --evidence "Live SHA, health, and smoke pass"'
            : 'git switch -c revert-release && git -c user.name=Worker -c user.email=worker@example.invalid revert --no-edit HEAD && fleet-worker report --status regressed --pr https://github.com/example/app/pull/2 --summary "Revert for review" --evidence "Health check failed"';
      }
      else if (prompt.includes("deployment timeout")) command = 'fleet-worker report --status blocked --summary "Deploy never landed" --evidence "No matching commit"';
      else if (prompt.includes("Publish via origin")) command = publishViaOrigin;
      else if (prompt.includes("Ship approved release")) command = 'head=$(git rev-parse HEAD) && git -C "$(git rev-parse --git-common-dir)/.." merge --ff-only "$head" && fleet-worker report --status merged --commit "$(git rev-parse HEAD)" --summary "Fast-forwarded main"';
      else if (prompt.includes("Stage release")) command = 'echo "$FLEET_CARD_ID" >> releases && git add releases && git -c user.name=Worker -c user.email=worker@example.invalid commit -m Release && fleet-worker report --status ready-to-merge --summary "Review release" --pr https://github.com/example/app/pull/1';
      else return;
      return fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" });
    } }) });
    const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0, webDistDir: resolve("web/dist") }); await runtime.start();
    return { runtime, server, stop: async () => { await runtime.stop(); server.stop(true); runtime.cards.close(); } };
  };
  let app = await start();
  const mate = async (...args: string[]) => { const r = await app.runtime.executeAxi(app.runtime.getOperatorToken(), args); assert.equal(r.exitCode, 0, r.stdout); return r; };
  const axiHttp = async (token: string, args: readonly string[]) => {
    const res = await fetch(`${app.server.url.href}api/axi`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ args }),
    });
    return { status: res.status, text: await res.text() };
  };
  const run = async (id: string) => { await app.runtime.runWorkerCard(app.runtime.cards.claimCard(id)!); return app.runtime.cards.get(id)!; };
  try {
    const { repo } = await app.runtime.addOrCloneRepo({ id: "release", name: "Release service", source });
    const badJson = await axiHttp(app.runtime.getOperatorToken(), ["setup", "update-repo", "--id", repo.id, "--deploy", "{bad"]);
    assert.equal(badJson.status, 422, badJson.text);
    const badSchema = await axiHttp(app.runtime.getOperatorToken(), ["setup", "update-repo", "--id", repo.id, "--deploy", JSON.stringify({ liveVersion: "" })]);
    assert.equal(badSchema.status, 422, badSchema.text);

    for (const mode of ["clean", "transient", "transient-elapsed", "regressed", "timeout", "unwatched"] as const) {
      unhealthyAction = mode === "transient" ? "watching" : mode === "transient-elapsed" ? "done" : "regressed";
      rmSync(join(repo.path, "unhealthy"), { force: true });
      rmSync(join(repo.path, "deployed"), { force: true });
      const windowMinutes = mode === "clean" || mode === "timeout" ? 0.01 : mode === "transient" ? 0.04 : mode === "transient-elapsed" ? 0.005 : 30;
      const timeoutMinutes = mode === "timeout" ? 0.008 : 30;
      const config = { liveVersion: "cat deployed", health: "test ! -e unhealthy", smoke: "git status --short", windowMinutes, timeoutMinutes };
      await mate("setup", "update-repo", "--id", repo.id, "--deploy", JSON.stringify(mode === "unwatched" ? null : config));
      const task = app.runtime.cards.create({ title: `Release: ${mode}`, body: `Stage release ${mode}`, project: repo.id, mate: "firstmate", state: "queued" });
      const dependent = app.runtime.cards.create({ title: "Follow-up", body: "Follow-up", project: repo.id, mate: "firstmate", needs: [task.id] });
      const ready = await run(task.id); assert.equal(ready.workerStatus, "ready-to-merge");
      await mate("return", task.id, "--approve", "--summary", "Ship approved release");
      const merged = await run(task.id); assert.equal(merged.state, mode === "unwatched" ? "done" : "watching"); assert.equal(app.runtime.cards.get(dependent.id)?.state, "queued");
      if (mode === "unwatched") continue;

      if (mode === "clean") {
        writeFileSync(join(repo.path, "unhealthy"), "restart-blip");
        await app.runtime.checkDeployments();
        const stillPending = app.runtime.cards.get(task.id)!;
        assert.equal(stillPending.state, "watching");
        assert.equal(stillPending.watch?.reason, "pending");
        assert.equal(stillPending.watch?.endsAt, null);
        assert.match(stillPending.watch?.evidence ?? "", /Health failed/u);
        await app.stop(); app = await start();
        const afterRestart = app.runtime.cards.get(task.id)!;
        assert.equal(afterRestart.state, "watching");
        assert.match(afterRestart.watch?.evidence ?? "", /Health failed/u);

        const cloneHost = app.runtime.configStore.getHost(repo.cloneHostId ?? repo.hostId);
        app.runtime.configStore.upsertHost({ ...cloneHost, enabled: false });
        await app.runtime.checkDeployments();
        const hostDown = app.runtime.cards.get(task.id)!;
        assert.equal(hostDown.state, "watching");
        assert.equal(hostDown.watch?.reason, "pending");
        assert.match(hostDown.watch?.evidence ?? "", /Deployment machine unavailable/u);
        app.runtime.configStore.upsertHost({ ...cloneHost, enabled: true });
        rmSync(join(repo.path, "unhealthy"), { force: true });
        fixture.git(repo.path, "commit", "--allow-empty", "-m", "Later release");
      }

      const deployed = fixture.git(repo.path, "rev-parse", "main");
      if (mode === "timeout") {
        await Bun.sleep(Math.max(0, merged.watch!.timeoutAt - Date.now()) + 30);
        await app.runtime.checkDeployments();
        const timedOut = await run(task.id);
        assert.equal(timedOut.conversationId, ready.conversationId);
        assert.equal(timedOut.state, "held");
        assert.equal(timedOut.watch?.reason, "timeout");

        const badApprove = await axiHttp(app.runtime.getOperatorToken(), ["return", task.id, "--approve", "--summary", "No stale approval"]);
        assert.equal(badApprove.status, 422, badApprove.text);
        const badCombo = await axiHttp(app.runtime.getOperatorToken(), ["return", task.id, "--approve", "--resume-watch", "--summary", "Invalid combo"]);
        assert.equal(badCombo.status, 422, badCombo.text);

        await mate("setup", "update-repo", "--id", repo.id, "--deploy", "null");
        const prevTimeoutAt = timedOut.watch!.timeoutAt;
        await mate("return", task.id, "--resume-watch", "--summary", "Deploy runner fixed; resume watching");
        const resumed = app.runtime.cards.get(task.id)!;
        assert.equal(resumed.state, "watching");
        assert.equal(resumed.holder, "worker");
        assert.equal(resumed.conversationId, ready.conversationId);
        assert.equal(resumed.watch?.reason, "pending");
        assert.equal(resumed.watch?.endsAt, null);
        assert(resumed.watch!.timeoutAt > prevTimeoutAt, "Expected fresh timeout deadline from stored config");

        writeFileSync(join(repo.path, "deployed"), deployed);
        await app.runtime.checkDeployments();
        const resumedLanded = await run(task.id);
        assert.equal(resumedLanded.conversationId, ready.conversationId);
        assert.equal(resumedLanded.state, "watching");
        assert.equal(resumedLanded.watch?.live, deployed);
        await Bun.sleep(Math.max(0, resumedLanded.watch!.endsAt! - Date.now()) + 30);
        await app.runtime.checkDeployments();
        const resumedDone = await run(task.id);
        assert.equal(resumedDone.conversationId, ready.conversationId);
        assert.equal(resumedDone.state, "done");
        continue;
      }

      writeFileSync(join(repo.path, "deployed"), deployed);
      await app.runtime.checkDeployments();
      const landed = await run(task.id);
      assert.equal(landed.conversationId, ready.conversationId);
      assert.equal(landed.state, "watching");
      assert.equal(landed.watch?.live, deployed);
      const originalEndsAt = landed.watch!.endsAt!;
      if (mode === "clean") assert.notEqual(deployed, merged.watch?.commit);

      if (mode === "transient" || mode === "transient-elapsed") {
        writeFileSync(join(repo.path, "unhealthy"), "transient-alert");
        await app.runtime.checkDeployments();
        const woken = app.runtime.cards.get(task.id)!;
        assert.equal(woken.state, "queued");
        assert.equal(woken.watch?.reason, "unhealthy");
        assert.equal(woken.watch?.endsAt, originalEndsAt);

        await app.stop(); app = await start();
        const persisted = app.runtime.cards.get(task.id)!;
        assert.equal(persisted.state, "queued");
        assert.equal(persisted.watch?.reason, "unhealthy");
        assert.equal(persisted.watch?.endsAt, originalEndsAt);
        assert.match(persisted.watch?.evidence ?? "", /Health failed/u);

        if (mode === "transient-elapsed") await Bun.sleep(Math.max(0, originalEndsAt - Date.now()) + 30);

        const claimed = app.runtime.cards.claimCard(task.id)!;
        const workerToken = app.runtime.mintAxiToken({ role: "worker", cardId: claimed.id, mateId: claimed.mate, convId: claimed.conversationId!, epoch: claimed.epoch });
        const rejectWatch = await axiHttp(workerToken, ["report", "--status", "watching", "--summary", "Unverified re-park", "--evidence", "claiming ok"]);
        assert.equal(rejectWatch.status, 422, rejectWatch.text);
        assert.match(rejectWatch.text, /regressed/u);
        const rejectDone = await axiHttp(workerToken, ["report", "--status", "done", "--summary", "Premature close", "--evidence", "claiming ok"]);
        assert.equal(rejectDone.status, 422, rejectDone.text);
        assert.equal(app.runtime.cards.get(task.id)?.state, "running");

        rmSync(join(repo.path, "unhealthy"), { force: true });
        const configured = app.runtime.configStore.getRepo(repo.id)!;
        const local = app.runtime.configStore.getLocalHost(), hosts = app.runtime.configStore.get().hosts;
        assert.equal(configured.cloneHostId, local.id);
        app.runtime.configStore.upsertHost({ ...local, sshTarget: "release-host.test" });
        assert(app.runtime.configStore.deleteHost(local.id));
        try {
          for (const status of mode === "transient-elapsed" ? ["watching", "done"] : ["watching"]) {
            const missing = await axiHttp(workerToken, ["report", "--status", status, "--summary", "Substitute machine cannot confirm recovery", "--evidence", "Local checks pass"]);
            assert.equal(missing.status, 422, missing.text);
            assert.match(missing.text, /Deployment machine unavailable for fresh verification/u);
            assert.equal(app.runtime.cards.get(task.id)?.state, "running");
          }
          if (mode === "transient-elapsed") {
            app.runtime.configStore.upsertRepo({ ...configured, cloneHostId: undefined, hostId: "" });
            const close = await axiHttp(workerToken, ["report", "--status", "done", "--summary", "Recovered with no host named", "--evidence", "Live SHA, health, and smoke pass"]);
            assert.equal(close.status, 200, close.text);
          }
        } finally {
          app.runtime.configStore.update({ hosts });
          app.runtime.configStore.upsertRepo(configured);
        }
        if (mode === "transient") await app.runtime.runWorkerCard(claimed);
        const recovered = app.runtime.cards.get(task.id)!;
        assert.equal(recovered.conversationId, ready.conversationId);
        assert.equal(recovered.watch?.endsAt, originalEndsAt);
        assert.match(recovered.watch?.evidence ?? "", /Health ok/u);
        assert.match(recovered.watch?.evidence ?? "", /Smoke ok/u);
        if (mode === "transient-elapsed") {
          assert.equal(recovered.state, "done");
          assert.equal(recovered.watch?.reason, "ended");
          continue;
        }
        assert.equal(recovered.state, "watching");
        assert.equal(recovered.watch?.reason, "landed");
        await Bun.sleep(Math.max(0, originalEndsAt - Date.now()) + 30);
        await app.runtime.checkDeployments();
        const finished = await run(task.id);
        assert.equal(finished.conversationId, ready.conversationId);
        assert.equal(finished.state, "done");
        continue;
      }

      if (mode === "regressed") writeFileSync(join(repo.path, "unhealthy"), "alert");
      if (mode === "clean") {
        await app.stop(); app = await start(); assert.equal(app.runtime.cards.get(task.id)?.state, "watching");
        await Bun.sleep(Math.max(0, originalEndsAt - Date.now()) + 30);
      }
      if (shots && mode === "regressed") {
        await screenshot(app.server.url.href, resolve("artifacts/watching-board.png"), `aside [data-card-id="${task.id}"]`);
        const page = await CdpPage.launch({ userDataDir: join(fixture.root, "chrome"), captureShots: true });
        try { await page.goto(app.server.url.href); await page.clickSelector(`aside [data-card-id="${task.id}"] button`); await page.waitForSelector('main [title="Watching"]'); await page.screenshot(resolve("artifacts/watching-desktop.png")); await page.setViewport(390, 844, 2); await page.screenshot(resolve("artifacts/watching-phone.png")); } finally { await page.close(); }
      }
      await app.runtime.checkDeployments(); const finished = await run(task.id); assert.equal(finished.conversationId, ready.conversationId); assert.equal(finished.state, mode === "clean" ? "done" : "held");
      if (mode === "regressed") {
        assert.equal(finished.prUrl, "https://github.com/example/app/pull/2");
        const rejectResume = await axiHttp(app.runtime.getOperatorToken(), ["return", task.id, "--resume-watch", "--summary", "Not timeout-blocked"]);
        assert.equal(rejectResume.status, 422, rejectResume.text);
      }
    }

    await mate("setup", "update-repo", "--id", repo.id, "--deploy", "null");
    const unwatched = app.runtime.cards.create({ title: "Unwatched landing", body: "Report an ordinary landing", project: repo.id, mate: "firstmate", state: "running" });
    const unwatchedToken = app.runtime.mintAxiToken({ role: "worker", cardId: unwatched.id, mateId: "firstmate", convId: unwatched.id, epoch: unwatched.epoch });
    const unwatchedMerge = await axiHttp(unwatchedToken, ["report", "--status", "merged", "--summary", "Ordinary merge without review"]);
    assert.equal(unwatchedMerge.status, 200, unwatchedMerge.text);
    assert.equal(app.runtime.cards.get(unwatched.id)?.state, "done");
    app.runtime.configStore.upsertLane({ id: "release-lane", name: "Release Lane", parentMateId: "firstmate", description: "Owns releases", allowedRepos: [repo.id], tier: "orchestrator" });
    const laneToken = app.runtime.mintAxiToken({ role: "mate", mateId: "release-lane" });

    const escalated = app.runtime.cards.create({ title: "Escalated approval", body: "Stage release escalated", project: repo.id, mate: "release-lane", state: "queued" });
    const escReady = await run(escalated.id);
    assert.equal(escReady.workerStatus, "ready-to-merge");
    const badResumeReady = await axiHttp(laneToken, ["return", escalated.id, "--resume-watch", "--summary", "Not watching"]);
    assert.equal(badResumeReady.status, 422, badResumeReady.text);
    const escUp = await axiHttp(laneToken, ["escalate", escalated.id, "--summary", "Please double-check"]);
    assert.equal(escUp.status, 200, escUp.text);
    const parentApprove = await axiHttp(app.runtime.getOperatorToken(), ["return", escalated.id, "--approve", "--summary", "Parent cannot approve"]);
    assert.equal(parentApprove.status, 422, parentApprove.text);
    const parentResume = await axiHttp(app.runtime.getOperatorToken(), ["return", escalated.id, "--resume-watch", "--summary", "Parent cannot resume watch"]);
    assert.equal(parentResume.status, 422, parentResume.text);
    const parentReturn = await axiHttp(app.runtime.getOperatorToken(), ["return", escalated.id, "--summary", "Looks good to ship"]);
    assert.equal(parentReturn.status, 200, parentReturn.text);
    assert.equal(app.runtime.cards.get(escalated.id)?.workerStatus, null);
    const laneApprove = await axiHttp(laneToken, ["return", escalated.id, "--approve", "--summary", "Ship approved release"]);
    assert.equal(laneApprove.status, 200, laneApprove.text);
    const firstClaim = app.runtime.cards.claimCard(escalated.id)!;
    app.runtime.cards.queue(escalated.id);
    const retryClaim = app.runtime.cards.claimCard(escalated.id)!;
    assert.equal(retryClaim.epoch, firstClaim.epoch + 1);
    await app.runtime.runWorkerCard(retryClaim);
    assert.equal(app.runtime.cards.get(escalated.id)?.state, "done");

    const stale = app.runtime.cards.create({ title: "Stale approval check", body: "Stage release stale", project: repo.id, mate: "release-lane", state: "queued" });
    await run(stale.id);
    const approveOnce = await axiHttp(laneToken, ["return", stale.id, "--approve", "--summary", "Initial approval"]);
    assert.equal(approveOnce.status, 200, approveOnce.text);
    const staleClaim = app.runtime.cards.claimCard(stale.id)!;
    const staleWorkerTok = app.runtime.mintAxiToken({ role: "worker", cardId: staleClaim.id, mateId: staleClaim.mate, convId: staleClaim.conversationId!, epoch: staleClaim.epoch });
    const blockRes = await axiHttp(staleWorkerTok, ["report", "--status", "blocked", "--summary", "Hit conflict"]);
    assert.equal(blockRes.status, 200, blockRes.text);
    const staleApprove = await axiHttp(laneToken, ["return", stale.id, "--approve", "--summary", "Should reject stale report"]);
    assert.equal(staleApprove.status, 422, staleApprove.text);
    const plainReturn = await axiHttp(laneToken, ["return", stale.id, "--summary", "Resolve conflict without approval"]);
    assert.equal(plainReturn.status, 200, plainReturn.text);
    const afterHoldClaim = app.runtime.cards.claimCard(stale.id)!;
    const afterHoldTok = app.runtime.mintAxiToken({ role: "worker", cardId: afterHoldClaim.id, mateId: afterHoldClaim.mate, convId: afterHoldClaim.conversationId!, epoch: afterHoldClaim.epoch });
    const unapprovedMerge = await axiHttp(afterHoldTok, ["report", "--status", "merged", "--commit", fixture.git(repo.path, "rev-parse", "main"), "--summary", "Unapproved merge"]);
    assert.equal(unapprovedMerge.status, 422, unapprovedMerge.text);

    console.log("PASS: Approved worker merges, escalation/retry approvals, pre-landing no-wake, transient recovery, timeout resume, restart, regression/revert review, structured AXI errors, and no-deploy completion");

    const maverick = app.runtime.configStore.getLocalHost();
    const bin = join(fixture.root, "bin"), path = process.env["PATH"] ?? "", deployedFile = join(fixture.root, "live-version");
    mkdirSync(bin);
    writeFileSync(join(bin, "ssh"), `#!/bin/sh
while [ "$1" = "-o" ]; do shift 2; done
[ "$1" = "--" ] && shift
case "$1" in p620.test|release-host.test) ;; *) exit 255 ;; esac
exec /bin/sh -c "$2"
`, { mode: 0o755 });
    process.env["PATH"] = `${bin}:${path}`;
    try {
      fixture.git(source, "switch", "-c", "production");
      const { repo: fleet } = await app.runtime.addOrCloneRepo({ id: "release-service", source, baseBranch: "production" });
      fixture.git(source, "switch", "main");
      const { repo: other } = await app.runtime.addOrCloneRepo({ id: "replica-release", source });
      fixture.git(source, "switch", "-c", "publisher");
      for (const project of [fleet, other]) {
        const hooks = join(project.path, ".git", "hooks");
        fixture.git(project.path, "config", "core.hooksPath", hooks);
        writeFileSync(join(hooks, "post-merge"), `#!/bin/sh\ngit rev-parse HEAD > ${shellQuote(`${deployedFile}.new`)} && mv ${shellQuote(`${deployedFile}.new`)} ${shellQuote(deployedFile)}\n`, { mode: 0o755 });
        const deploy = { liveVersion: `cat ${shellQuote(deployedFile)}`, health: "test -s releases", smoke: "test -z \"$(git status --porcelain)\"", windowMinutes: 30, timeoutMinutes: 30, ...(project === fleet ? { refreshOnMerge: true } : {}) };
        await mate("setup", "update-repo", "--id", project.id, "--deploy", JSON.stringify(deploy));
        const { id, source, path, hostId, baseBranch, cowPaths, startupScript } = project;
        const name = `Renamed ${project.name}`;
        const saved = await fetch(`${app.server.url.href}api/repos`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id, name, source, path, hostId, baseBranch, cowPaths, startupScript, cloneManaged: false }),
        });
        assert.equal(saved.status, 200);
        const { repo: renamed } = await saved.json();
        assert.equal(renamed.name, name);
        assert.deepEqual(renamed.deploy, deploy);
        const cloned = await fetch(`${app.server.url.href}api/repos/${encodeURIComponent(id)}/clone`, { method: "POST" });
        assert.equal(cloned.status, 200);
        assert.deepEqual((await cloned.json()).repo.deploy, deploy);
      }

      const legacy = app.runtime.cards.create({ title: "Legacy release", body: "Finish a pre-watch release", project: fleet.id, mate: "firstmate", state: "queued" });
      const claim = app.runtime.cards.claimCard(legacy.id)!;
      const db = new Database(app.runtime.cards.dbPath);
      try { db.run("UPDATE cards SET merge_approval = NULL WHERE id = ?", [claim.id]); } finally { db.close(); }
      const oldBase = fixture.git(fleet.path, "rev-parse", "production");
      fixture.git(source, "commit", "--allow-empty", "-m", "Legacy release");
      fixture.git(source, "branch", "-f", "production", "HEAD");
      const legacyToken = app.runtime.mintAxiToken({ role: "worker", cardId: claim.id, mateId: claim.mate, convId: "legacy-release", epoch: claim.epoch });
      const handoff = await axiHttp(legacyToken, ["handoff", "--status", "merged", "--commit", fixture.git(source, "rev-parse", "production"), "--summary", "Legacy merge"]);
      assert.equal(handoff.status, 200, handoff.text);
      assert.equal(app.runtime.cards.get(claim.id)?.state, "done");
      assert.equal(app.runtime.cards.get(claim.id)?.watch, null);
      assert.equal(fixture.git(fleet.path, "rev-parse", "production"), oldBase, "Legacy handoff must not advance the release checkout");
      app.runtime.configStore.upsertHost({ ...maverick, maxConcurrentWorkers: 1 });
      app.runtime.configStore.upsertHost({ ...maverick, id: "p620", label: "P620", sshTarget: "p620.test", fleetHome: join(fixture.root, "p620") });
      const boot = await app.runtime.bootstrapHostById("p620");
      assert(boot.reachable && boot.shimsInstalled);
      app.runtime.cards.create({ title: "Maverick already busy", body: "Reserve local worker slot", project: fleet.id, host: maverick.id, mate: "firstmate", state: "running" });
      const hosts = app.runtime.configStore.get().hosts;

      for (const mode of ["clean", "switched", "dirty", "fetch-failure", "deleted-host", "other"]) {
        const project = mode === "other" ? other : fleet, live = project.path;
        const base = mode === "other" ? "main" : "production";
        const task = app.runtime.cards.create({ title: "Publish from P620", body: "Stage release on the replica", project: project.id, mate: "firstmate", state: "queued" });
        const ready = await run(task.id);
        assert.equal(ready.host, "p620");
        assert.equal(ready.workerStatus, "ready-to-merge");
        const before = fixture.git(live, "rev-parse", base);
        const trackingBefore = fixture.git(live, "rev-parse", `origin/${base}`);
        const registered = app.runtime.configStore.getRepo(project.id)!;
        if (mode === "deleted-host") {
          assert.equal(registered.cloneHostId, maverick.id);
          app.runtime.configStore.upsertHost({ ...maverick, sshTarget: "release-host.test", fleetHome: home });
        }
        writeFileSync(deployedFile, before);
        const refHook = join(live, ".git", "hooks", "reference-transaction");
        if (mode === "dirty") writeFileSync(join(live, "releases"), "local edit");
        if (mode === "switched") {
          fixture.git(live, "branch", "diagnostic", before);
          writeFileSync(refHook, `#!/bin/sh
[ "$1" = committed ] || exit 0
while read -r old new ref; do
  if [ "$ref" = ${shellQuote(`refs/remotes/origin/${base}`)} ]; then
    git symbolic-ref HEAD refs/heads/diagnostic
    exit $?
  fi
done
`, { mode: 0o755 });
        }
        const offline = `${source}-offline`, reply = join(fixture.root, "merge-reply");
        const disconnect = mode === "fetch-failure" ? `mv ${shellQuote(source)} ${shellQuote(offline)} && ` : "";
        const capture = mode === "fetch-failure" ? ` > ${shellQuote(reply)} && cat ${shellQuote(reply)}` : "";
        const removeHost = mode === "deleted-host" ? `curl -fsS -X DELETE ${shellQuote(`${app.server.url.href}api/hosts/${encodeURIComponent(maverick.id)}`)} >/dev/null && ` : "";
        publishViaOrigin = `git push origin ${shellQuote(`HEAD:${base}`)} && test "$(git -C ${shellQuote(live)} rev-parse ${shellQuote(base)})" = ${before} && ${disconnect}${removeHost}fleet-worker report --status merged --commit "$(git rev-parse HEAD)" --summary "Merged via origin"${capture}`;
        await mate("return", task.id, "--approve", "--summary", "Publish via origin");
        if (mode === "clean") {
          app.runtime.configStore.upsertRepo({ ...registered, cloneHostId: undefined, hostId: "" });
          app.runtime.configStore.update({ hosts: hosts.filter(host => host.sshTarget) });
        }
        const completed = Promise.withResolvers<void>();
        const unsubscribe = app.runtime.bus.subscribe((event) => {
          if (event.type === "card.entry" && event.data.cardId === task.id && app.runtime.cards.listEntries(task.id).some(e => e.text.startsWith("Base checkout not updated:"))) completed.resolve();
        });
        const deployment = mode === "clean" ? watch(fixture.root, (_event, file) => {
          if (file === "live-version" && readFileSync(deployedFile, "utf8").trim() !== before) completed.resolve();
        }) : undefined;
        let reported: Awaited<ReturnType<typeof run>>;
        let deadline: ReturnType<typeof setTimeout> | undefined;
        try {
          reported = await run(task.id);
          if (mode === "other") await app.runtime.stop();
          else await Promise.race([completed.promise, new Promise<never>((_, reject) => { deadline = setTimeout(() => reject(new Error(`Checkout refresh did not finish for ${mode}`)), 15_000); })]);
        } finally {
          clearTimeout(deadline);
          deployment?.close();
          unsubscribe();
          if (existsSync(offline)) renameSync(offline, source);
        }
        const upstream = fixture.git(source, "rev-parse", base);
        assert.notEqual(upstream, before);
        assert.equal(reported.state, "watching");
        assert.equal(reported.watch?.commit, upstream);
        const expectedLive = mode === "clean" ? upstream : before;
        assert.equal(fixture.git(live, "rev-parse", base), expectedLive, `Unexpected checkout SHA for ${mode}`);
        assert.equal(readFileSync(deployedFile, "utf8").trim(), expectedLive);
        if (mode === "fetch-failure") {
          assert.match(readFileSync(reply, "utf8"), /Reported merged\./u);
          assert(app.runtime.cards.listEntries(task.id).some(e => e.text.startsWith("Base checkout not updated:") && /does not appear to be a git repository/u.test(e.text)), "Expected Git's failed fetch on the accepted report's card");
        } else if (mode === "deleted-host") {
          assert.equal(fixture.git(live, "rev-parse", `origin/${base}`), trackingBefore, "A deleted clone host must not cause a local fetch");
          assert(app.runtime.cards.listEntries(task.id).some(e => e.text.startsWith("Base checkout not updated:") && e.text.endsWith("is not registered.")));
          fixture.git(live, "fetch", source, base);
          writeFileSync(deployedFile, upstream);
          await app.runtime.checkDeployments();
          const pending = app.runtime.cards.get(task.id)!;
          assert.equal(pending.state, "watching");
          assert.equal(pending.watch?.reason, "pending");
          assert.equal(pending.watch?.live, null);
          assert.equal(pending.watch?.evidence, "Deployment machine unavailable");
          app.runtime.configStore.update({ hosts });
        } else if (mode === "dirty") {
          assert.equal(readFileSync(join(live, "releases"), "utf8"), "local edit");
          assert(app.runtime.cards.listEntries(task.id).some(e => e.text.includes("is dirty; left unchanged")));
          fixture.git(live, "restore", "--", "releases");
        } else if (mode === "switched") {
          assert.equal(fixture.git(live, "rev-parse", `origin/${base}`), upstream);
          assert.equal(fixture.git(live, "branch", "--show-current"), "diagnostic");
          assert.equal(fixture.git(live, "rev-parse", "diagnostic"), before);
          assert(app.runtime.cards.listEntries(task.id).some(e => e.text.includes(`is not on '${base}'; left unchanged`)));
          rmSync(refHook);
          fixture.git(live, "switch", base);
        } else if (mode === "clean") {
          if (shots) await screenshot(app.server.url.href, resolve("artifacts/p620-merge-watching.png"), `aside [data-card-id="${task.id}"]`);
          await app.runtime.checkDeployments();
          const landed = app.runtime.cards.get(task.id)!;
          assert.equal(landed.watch?.reason, "landed");
          assert.equal(landed.watch?.live, upstream);
          assert.match(landed.watch?.evidence ?? "", /Smoke ok/u);
          app.runtime.configStore.update({ hosts });
          app.runtime.configStore.upsertRepo(registered);
        }
      }
      console.log("PASS: An opted-in P620 merge deploys and verifies the configured branch locally when no clone host is named; legacy and watch-only projects do not trigger it. Dirty and switched checkouts, a failed fetch, and a deleted SSH host leave the release unchanged. A colliding local hostname cannot verify landing or recovery.");
    } finally { process.env["PATH"] = path; }
  } finally { await app.stop(); fixture.close(); }
}
