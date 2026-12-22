import { chatCopyText } from "../src/harness/chatTranscript.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { serveFleet } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import type { Card } from "../src/board/types.ts";
import type { ChatMessage } from "../src/harness/runtime.ts";
import { createGitFixture } from "../test-support/gitFixture.ts";
import { CdpPage } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

if (import.meta.main) {
  const home = process.env.FLEET_HOME!;
  new ConfigStore(home).update({ piAuthPath: join(home, "no-auth"), piTiersPath: join(home, "no-tiers") });
  await serveFleet(home, "127.0.0.1", 0, {
    restartGraceMs: Number(process.env.PROOF_GRACE),
    beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
      scenario(text, round, ctx) {
        if (text.includes("Restart Fleet cleanly now")) {
          if (round === 0) return fauxAssistantMessage([fauxToolCall("bash", { command: 'out1=$(fleet daemon restart) && echo "$out1" | grep -q "status: scheduled" && out2=$(fleet daemon restart) && echo "$out2" | grep -q "status: already_restarting"' })], { stopReason: "toolUse" });
          return fauxAssistantMessage("Restart scheduled cleanly.");
        }
        if (text.includes("Use the captain's correction")) return fauxAssistantMessage("Verification resumed with the captain's correction.");
        if (text.includes("Check the host")) return round || text.includes("Continuing:") ? fauxAssistantMessage("Host verification finished.") : fauxAssistantMessage([fauxToolCall("bash", { command: `curl -fsS ${process.env.PROOF_GATE}` })], { stopReason: "toolUse" });
        if (text.includes("Drain worker tool across restart")) {
          if (round === 0) return fauxAssistantMessage([fauxToolCall("bash", { command: `test "$FLEET_BRANCH" = feat/drain-worker-tool && ! fleet-worker rename-branch feat/existing && fleet-worker rename-branch feat/drain-tools && ! fleet-worker rename-branch feat/again && git push -u origin HEAD && echo edited >> README.md && echo pending >> draft.txt && curl -fsS ${process.env.PROOF_GATE} > tool-output.txt` })], { stopReason: "toolUse" });
          return fauxAssistantMessage("Unexpected extra round before restart.");
        }
        if (text.includes("Fleet restarted cleanly after your previous tool finished")) {
          if (round === 0) writeFileSync(join(process.env.FLEET_HOME!, "worker-system.txt"), ctx.systemText);
          return round === 0
            ? fauxAssistantMessage([fauxToolCall("bash", { command: 'test "$FLEET_BRANCH" = feat/drain-tools && test "$(git branch --show-current)" = "$FLEET_BRANCH" && test "$(cat tool-output.txt)" = "Verified" && test "$(tail -n +2 README.md)" = edited && test "$(cat draft.txt)" = pending && test "$(git ls-files --others --exclude-standard draft.txt)" = draft.txt && ! git diff --quiet -- README.md && fleet-worker report --status merged --summary "Worker resumed after tool drain"' })], { stopReason: "toolUse" })
            : fauxAssistantMessage("Done.");
        }
      },
    }),
  });
}

export async function verifyMateRestart(root: string) {
  let entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), baseUrl = "", chat = "";
  const gate = Bun.serve({ idleTimeout: 60, hostname: "127.0.0.1", port: 0, async fetch() { entered.resolve(); await release.promise; return new Response("Verified"); } });
  const start = (graceMs = 600_000) => Bun.spawn([process.execPath, import.meta.path], { env: { ...process.env, HOME: root, FLEET_HOME: join(root, "restart-home"), PROOF_GATE: gate.url.href, PROOF_GRACE: String(graceMs) }, stdout: "pipe", stderr: "inherit" });
  let child = start(), timer: ReturnType<typeof setTimeout> | undefined;
  const ready = async () => {
    let out = "";
    const reader = child.stdout.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out += new TextDecoder().decode(value);
      const url = out.match(/Fleet running at (http:\/\/[^ ]+) /u)?.[1];
      if (url) { baseUrl = url; return `${url}/api/chats/firstmate`; }
    }
    throw new Error("Fleet exited before opening its chat endpoint");
  };
  const history = async () => ((await (await fetch(chat)).json()) as { messages: ChatMessage[] }).messages;
  const send = (text: string) => fetch(`${chat}/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
  const workerFixture = createGitFixture();
  const workerRepo = join(workerFixture.root, "drain-repo");
  mkdirSync(workerRepo, { recursive: true });
  writeFileSync(join(workerRepo, "README.md"), "drain\n");
  workerFixture.init(workerRepo);
  workerFixture.git(workerRepo, "add", "README.md");
  workerFixture.git(workerRepo, "commit", "-m", "init");
  workerFixture.git(workerRepo, "branch", "feat/existing");
  const sequence = async () => {
    chat = await ready();
    const selfRestart = send("Restart Fleet cleanly now").then((r) => r.json()).catch(() => undefined);
    assert.equal(await child.exited, 0);
    assert.equal((await selfRestart)?.message.text, 'root = Col([Markdown("Restart scheduled cleanly.")])');
    child = start();
    chat = await ready();
    assert.equal(chatCopyText((await history()).at(-1)!), "Restart scheduled cleanly.");
    const quiet = send("Check the host before deploy").then((r) => r.json()).catch(() => undefined);
    await entered.promise;
    child.kill("SIGTERM");
    assert.equal((await history()).at(-1)?.text, "Check the host before deploy");
    release.resolve();
    assert.equal(await child.exited, 0);
    assert.equal((await quiet)?.message.text, 'root = Col([Markdown("Host verification finished.")])');
    entered = Promise.withResolvers<void>(); release = Promise.withResolvers<void>();
    child = start(75);
    chat = await ready();
    assert.equal(chatCopyText((await history()).at(-1)!), "Host verification finished.");
    const forced = send("Check the host again").catch(() => undefined);
    await entered.promise;
    assert.equal((await (await send("Use the captain's correction")).json()).message.delivery, "steer");
    child.kill("SIGTERM");
    assert.equal(await child.exited, 0);
    await forced; release.resolve();
    child = start();
    chat = await ready();
    for (;;) {
      const messages = await history();
      assert(!messages.some((m) => m.text.includes("Mate reply not delivered")));
      if (messages.at(-1) && chatCopyText(messages.at(-1)!) === "Verification resumed with the captain's correction." && !messages.some((m) => m.delivery === "steer")) {
        assert(messages.some((m) => m.role === "system" && m.text.includes("Tool work may be incomplete: $ curl") && m.text.includes("Continuing: Check the host again")));
        assert.equal(messages.filter((m) => m.role === "user" && m.text === "Use the captain's correction").length, 1);
        break;
      }
      await Bun.sleep(50);
    }
    entered = Promise.withResolvers<void>(); release = Promise.withResolvers<void>();
    const repoRes = await fetch(`${baseUrl}/api/repos`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: "drain-repo", name: "Drain Repo", source: workerRepo, cloneManaged: true }) });
    const repoBody = await repoRes.text();
    assert.equal(repoRes.status, 201, repoBody);
    const cardRes = await fetch(`${baseUrl}/api/cards`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ project: "drain-repo", title: "Drain worker tool", body: "Drain worker tool across restart" }) });
    const cardBody = await cardRes.text();
    assert.equal(cardRes.status, 201, cardBody);
    const { card: workerCard } = JSON.parse(cardBody) as { card: { id: string } };
    await entered.promise;
    const summaryUrl = `${baseUrl}/api/cards/${workerCard.id}/summary`;
    const { card: before } = await (await fetch(summaryUrl)).json() as { card: Card };
    assert(before.conversationId && before.worktreePath);
    assert.equal(before.branchName, "feat/drain-tools");
    assert.equal(workerFixture.git(workerRepo, "branch", "--list", "feat/drain-tools"), "feat/drain-tools");
    const managed = new ConfigStore(join(root, "restart-home")).managedRepoPath("drain-repo");
    const managedBranches = execFileSync("git", ["-C", managed, "branch", "--format=%(refname:short)"], { encoding: "utf8" }).split("\n").filter(Boolean);
    assert(managedBranches.includes("feat/drain-tools"), `managed clone branches: ${managedBranches}`);
    assert(!managedBranches.some((n) => n.startsWith("fleet-managed/")), `checkpoint refs must not be branches: ${managedBranches}`);
    assert(execFileSync("git", ["-C", managed, "for-each-ref", "--format=%(refname)", "refs/fleet-managed"], { encoding: "utf8" }).trim().endsWith(`refs/fleet-managed/${before.id}`));
    if (process.env.BRANCH_SHOT) {
      const page = await CdpPage.launch({ userDataDir: join(root, "branch-browser"), captureShots: true });
      try {
        await page.goto(baseUrl);
        await page.clickText(`aside [data-card-id="${before.id}"] button[title]`, before.title);
        await page.clickText('nav[aria-label="Card views"] button', "Summary");
        await page.waitFor('document.querySelector("main")?.innerText.includes("feat/drain-tools")', "card branch");
        await page.screenshot(process.env.BRANCH_SHOT);
      } finally { await page.close(); }
    }
    child.kill("SIGTERM");
    await Bun.sleep(150);
    assert.equal(child.exitCode, null, "SIGTERM must wait for in-flight worker tool call to finish");
    release.resolve();
    assert.equal(await child.exited, 0);
    const homeDir = join(root, "restart-home"), yamlPath = join(homeDir, "fleet.yaml");
    const legacyDb = new Database(join(homeDir, "board", "fleet.db"));
    legacyDb.query("UPDATE cards SET mate = 'legacy-lane' WHERE id = ?").run(workerCard.id);
    legacyDb.close();
    writeFileSync(yamlPath, stringifyYaml({ ...parseYaml(readFileSync(yamlPath, "utf8")), lanes: [{ id: "legacy-lane", allowedRepos: ["drain-repo"] }, { id: "ops-lane", allowedRepos: [] }] }));
    writeFileSync(join(homeDir, "charters", "legacy-lane.md"), "DRAIN-LANE-POLICY\n");
    writeFileSync(join(homeDir, "charters", "ops-lane.md"), "OPS-ONLY-GUIDANCE\n");
    writeFileSync(join(homeDir, "charters", "firstmate.md"), "FIRST-MATE-ONLY-GUIDANCE\n");
    const config = new ConfigStore(homeDir), owner = config.getLocalHost();
    config.upsertRepo({ id: "other-repo", name: "Other Repo", source: workerRepo, path: join(root, "other-repo"), hostId: "", baseBranch: "main", cowPaths: [], startupScript: "" });
    config.saveProjectCharter("other-repo", "OTHER-PROJECT-POLICY\n");
    config.upsertHost({ ...owner, maxConcurrentWorkers: 1 });
    config.upsertHost({ ...owner, id: "idle-peer", label: "Idle peer" });
    child = start();
    chat = await ready();
    for (;;) {
      const detail = (await (await fetch(`${baseUrl}/api/cards/${workerCard.id}/summary`)).json()) as { card: Card };
      if (detail.card.state === "done") {
        assert.equal(detail.card.branchName, before.branchName);
        assert.equal(detail.card.host, before.host);
        assert.equal(detail.card.worktreePath, before.worktreePath);
        assert.equal(detail.card.conversationId, before.conversationId);
        assert.equal(detail.card.epoch, before.epoch);
        assert.equal(detail.card.mate, "firstmate");
        const workerSystem = readFileSync(join(homeDir, "worker-system.txt"), "utf8");
        assert(workerSystem.includes("DRAIN-LANE-POLICY"), "Resumed worker must receive its project's migrated charter");
        for (const hidden of ["OPS-ONLY-GUIDANCE", "FIRST-MATE-ONLY-GUIDANCE", "OTHER-PROJECT-POLICY"]) assert(!workerSystem.includes(hidden), `Worker prompt leaked ${hidden}`);
        assert(detail.card.result?.includes("Worker resumed after tool drain"), `Unexpected worker result: ${detail.card.result}`);
        console.log("Mate & worker restart proof passed: a lane-owned pinned worker resumed at startup under First Mate on the same host, worktree, conversation and epoch with only its project charter; tracked and untracked worker edits survived SIGTERM.");
        return;
      }
      assert(detail.card.state !== "canceled", "Worker card must not be canceled");
      await Bun.sleep(50);
    }
  };
  try { await Promise.race([sequence(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Mate restart proof timed out")), 45_000); })]); }
  finally { clearTimeout(timer); release.resolve(); child.kill("SIGKILL"); await child.exited; gate.stop(true); workerFixture.close(); }
}
