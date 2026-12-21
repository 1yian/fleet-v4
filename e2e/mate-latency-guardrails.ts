import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { DEFAULT_BASH_POLICY, FIRST_MATE_BASH_POLICY, resolveBashPolicy } from "../src/harness/bashTool.ts";
import { chatCopyText } from "../src/harness/chatTranscript.ts";
import { applyDefaultCodemodeTimeout } from "../src/harness/fleetExtension.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { createGitFixture } from "../test-support/gitFixture.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

async function waitFor<T>(fn: () => T | Promise<T>, label: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = await fn();
    if (val) return val;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for: ${label}`);
    await Bun.sleep(40);
  }
}

async function runFleetCli(shimPath: string, args: readonly string[], env: Record<string, string>, cwd: string) {
  const proc = Bun.spawn([shimPath, ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { exitCode, stdout, stderr };
}

const mateDefault = resolveBashPolicy({ config: FIRST_MATE_BASH_POLICY });
assert.equal(mateDefault.hardTimeoutSeconds, 20);
assert.equal(mateDefault.idleYieldSeconds, 12);
const mateExplicit = resolveBashPolicy({ explicitTimeout: 45, config: FIRST_MATE_BASH_POLICY });
assert.equal(mateExplicit.hardTimeoutSeconds, 45);
assert.equal(mateExplicit.idleYieldSeconds, null);
const workerDefault = resolveBashPolicy({ config: DEFAULT_BASH_POLICY });
assert.equal(workerDefault.hardTimeoutSeconds, 120);
assert.equal(workerDefault.idleYieldSeconds, 60);

assert.equal(
  applyDefaultCodemodeTimeout("return 1;", 20_000),
  '// @options: {"timeout_ms":20000}\nreturn 1;',
);
assert.equal(
  applyDefaultCodemodeTimeout('// @options: {"max_output_tokens": 500}\nreturn 1;', 20_000),
  '// @options: {"max_output_tokens":500,"timeout_ms":20000}\nreturn 1;',
);
assert.equal(
  applyDefaultCodemodeTimeout('// @options: {"timeout_ms": 60000}\nreturn 1;', 20_000),
  '// @options: {"timeout_ms": 60000}\nreturn 1;',
);

const root = mkdtempSync(join(tmpdir(), "fleet-mate-guardrails-"));
const home = join(root, "home");
const workDir = join(root, "work");
mkdirSync(workDir, { recursive: true });

const gitFixture = createGitFixture();
const repoDir = join(gitFixture.root, "guardrail-repo");
mkdirSync(repoDir, { recursive: true });
writeFileSync(join(repoDir, "README.md"), "guardrail repo\n");
gitFixture.init(repoDir);
gitFixture.git(repoDir, "add", "README.md");
gitFixture.git(repoDir, "commit", "-m", "init");

const observations = {
  fmIdleYield: "",
  fmIdleDone: "",
  fmExplicitOverride: "",
  fmCodemodeTimeout: "",
  fmCodemodeOverride: "",
  workerBashOutput: "",
};

new ConfigStore(home).update({ piAuthPath: join(home, "no-auth"), piTiersPath: join(home, "no-tiers") });

const runtime = await createFleetInstance({
  fleetHome: home,
  pollIntervalMs: 40,
  minWakeGapMs: 5,
  wakeCoalesceMs: 5,
  peerDiscovery: () => [],
  bashPolicy: { defaultTimeoutSeconds: 4, idleYieldSeconds: 2.5 },
  mateBashPolicy: { defaultTimeoutSeconds: 0.7, idleYieldSeconds: 0.3 },
  beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
    scenario(userText, round, ctx) {
      const extractJobId = (txt: string) => txt.match(/jobId=(bg-\d+)/u)?.[1];

      if (userText.includes("FM_IDLE_TEST")) {
        if (round === 0) {
          return fauxAssistantMessage([
            fauxToolCall("bash", { command: "echo fm-start; sleep 0.55; echo fm-done" }),
          ], { stopReason: "toolUse" });
        }
        if (round === 1) {
          observations.fmIdleYield = ctx.lastToolResult;
          const jobId = extractJobId(ctx.lastToolResult);
          if (!jobId) return fauxAssistantMessage(`Missing jobId: ${ctx.lastToolResult}`);
          return fauxAssistantMessage([fauxToolCall("bash", { jobId, timeout: 3 })], { stopReason: "toolUse" });
        }
        observations.fmIdleDone = ctx.lastToolResult;
        return fauxAssistantMessage("FM_IDLE_OK");
      }

      if (userText.includes("FM_EXPLICIT_OVERRIDE_TEST")) {
        if (round === 0) {
          return fauxAssistantMessage([
            fauxToolCall("bash", { command: "echo fm-long-start; sleep 0.85; echo fm-long-done", timeout: 3 }),
          ], { stopReason: "toolUse" });
        }
        observations.fmExplicitOverride = ctx.lastToolResult;
        return fauxAssistantMessage("FM_OVERRIDE_OK");
      }

      if (userText.includes("FM_CODEMODE_DEFAULT_TIMEOUT")) {
        if (round === 0) {
          return fauxAssistantMessage([
            fauxToolCall("codemode", { code: 'return await tools.bash({ command: "sleep 2; echo never", timeout: 5 });' }),
          ], { stopReason: "toolUse" });
        }
        observations.fmCodemodeTimeout = ctx.lastToolResult;
        return fauxAssistantMessage("FM_CM_TIMEOUT_OK");
      }

      if (userText.includes("FM_CODEMODE_OVERRIDE_TIMEOUT")) {
        if (round === 0) {
          return fauxAssistantMessage([
            fauxToolCall("codemode", { code: '// @options: {"timeout_ms": 3000}\nconst r = await tools.bash({ command: "sleep 0.85; echo cm-override-ok", timeout: 3 }); return r.output.trim();' }),
          ], { stopReason: "toolUse" });
        }
        observations.fmCodemodeOverride = ctx.lastToolResult;
        return fauxAssistantMessage("FM_CM_OVERRIDE_OK");
      }

      if (userText.includes("Revise Plan v1 to Option B")) {
        return fauxAssistantMessage("PLAN_V1_REVISED");
      }

      if (userText.includes("CHAT_APPROVE_PLAN_V2")) {
        return fauxAssistantMessage("CHAT_APPROVE_OK");
      }

      if (userText.includes("WORKER_UNTOUCHED_BASH")) {
        if (round === 0) {
          return fauxAssistantMessage([
            fauxToolCall("bash", { command: "echo wk-start; sleep 0.85; echo wk-done" }),
          ], { stopReason: "toolUse" });
        }
        if (round === 1) {
          observations.workerBashOutput = ctx.lastToolResult;
          return fauxAssistantMessage([
            fauxToolCall("bash", { command: 'fleet-worker report --status done --summary "Worker default bash untouched"' }),
          ], { stopReason: "toolUse" });
        }
        return fauxAssistantMessage("Done.");
      }

      if (userText.includes("WORKER_PLAN_INVESTIGATE")) {
        if (round === 0) {
          return fauxAssistantMessage([
            fauxToolCall("bash", { command: 'fleet-worker report --status needs-decision --summary "Plan ready for pick" --needs "Pick Option B"' }),
          ], { stopReason: "toolUse" });
        }
        return fauxAssistantMessage("Reported.");
      }

      if (userText.includes("Captain approved Option B in chat") || userText.includes("BUILD_DISPATCHED_FROM_CHAT")) {
        if (round === 0) {
          return fauxAssistantMessage([
            fauxToolCall("bash", { command: 'fleet-worker report --status done --summary "Built from chat approval"' }),
          ], { stopReason: "toolUse" });
        }
        return fauxAssistantMessage("Done.");
      }

      return undefined;
    },
  }),
});

const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
const apiUrl = `http://127.0.0.1:${server.port}`;
const fleetShim = join(home, "shims", "mate", "fleet");
const cliEnv: Record<string, string> = {
  ...Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === "string")),
  FLEET_HOME: home,
  FLEET_API_URL: apiUrl,
  FLEET_AXI_TOKEN: runtime.getOperatorToken(),
};

try {
  const fmIdle = await runtime.sendChatMessage("firstmate", "FM_IDLE_TEST");
  assert.equal(chatCopyText(fmIdle), "FM_IDLE_OK", `FM idle test failed: ${fmIdle.text}`);
  assert(observations.fmIdleYield.includes("idle for"), `Expected First Mate idle yield, got: ${observations.fmIdleYield}`);
  assert(observations.fmIdleDone.includes("fm-done"), `Expected First Mate resume completion, got: ${observations.fmIdleDone}`);

  const fmOverride = await runtime.sendChatMessage("firstmate", "FM_EXPLICIT_OVERRIDE_TEST");
  assert.equal(chatCopyText(fmOverride), "FM_OVERRIDE_OK", `FM explicit override failed: ${fmOverride.text}`);
  assert(observations.fmExplicitOverride.includes("fm-long-done"), `Expected explicit timeout completion, got: ${observations.fmExplicitOverride}`);
  assert(!observations.fmExplicitOverride.includes("jobId="), `Explicit timeout must bypass First Mate idle yield: ${observations.fmExplicitOverride}`);

  const fmCmTimeout = await runtime.sendChatMessage("firstmate", "FM_CODEMODE_DEFAULT_TIMEOUT");
  assert.equal(chatCopyText(fmCmTimeout), "FM_CM_TIMEOUT_OK", `FM codemode timeout test failed: ${fmCmTimeout.text}`);
  assert(/timed?\s*out/iu.test(observations.fmCodemodeTimeout), `Expected First Mate codemode default timeout, got: ${observations.fmCodemodeTimeout}`);

  const fmCmOverride = await runtime.sendChatMessage("firstmate", "FM_CODEMODE_OVERRIDE_TIMEOUT");
  assert.equal(chatCopyText(fmCmOverride), "FM_CM_OVERRIDE_OK", `FM codemode override test failed: ${fmCmOverride.text}`);
  assert(observations.fmCodemodeOverride.includes("cm-override-ok"), `Expected explicit codemode timeout_ms override to succeed, got: ${observations.fmCodemodeOverride}`);

  await runtime.addOrCloneRepo({ id: "guardrail-repo", name: "Guardrail Repo", source: repoDir });
  const workerCard = runtime.cards.create({ title: "Worker bash default untouched", body: "WORKER_UNTOUCHED_BASH", mate: "firstmate", project: "guardrail-repo", state: "queued" });
  await waitFor(() => runtime.cards.get(workerCard.id)?.state === "held", "worker bash card held");
  assert(observations.workerBashOutput.includes("wk-done"), `Expected worker bash completion, got: ${observations.workerBashOutput}`);
  assert(!observations.workerBashOutput.includes("jobId="), `Worker bash must not inherit First Mate short timeout/idle: ${observations.workerBashOutput}`);

  const planCard = runtime.cards.create({ title: "Investigate latency", body: "WORKER_PLAN_INVESTIGATE", mate: "firstmate", project: "guardrail-repo", state: "queued" });
  await waitFor(() => runtime.cards.get(planCard.id)?.state === "held" && runtime.cards.get(planCard.id)?.holder === "firstmate", "plan card held by firstmate");
  const askV1Res = await runFleetCli(fleetShim, [
    "card", "ask", planCard.id,
    "--openui", 'root = Col([Markdown("Plan v1 stale"), Button("Build this", @ToAssistant("Build this plan"))])',
  ], cliEnv, workDir);
  assert.equal(askV1Res.exitCode, 0, `card ask v1 failed: ${askV1Res.stdout} ${askV1Res.stderr}`);
  const v1PromptId = runtime.cards.get(planCard.id)?.cardUi?.promptId;
  assert(v1PromptId, "Expected promptId on Plan v1");
  runtime.resolveCaptainCard(planCard.id, { promptId: v1PromptId, reply: "Revise Plan v1 to Option B" });
  assert.equal(runtime.cards.get(planCard.id)?.holder, "firstmate");
  const staleInboxAnchor = await waitFor(
    () => {
      const a = runtime.cards.listEntries(planCard.id).findLast((e) => e.by === "captain" && e.kind === "decision")?.meta?.answerAnchor;
      return typeof a === "number" ? a : undefined;
    },
    "stale Inbox decision answerAnchor bound",
  );

  const askRes = await runFleetCli(fleetShim, [
    "card", "ask", planCard.id,
    "--force-ask",
    "--openui", 'root = Col([Markdown("Pick Option B"), Button("Build this", @ToAssistant("Build this plan"))])',
  ], cliEnv, workDir);
  assert.equal(askRes.exitCode, 0, `card ask failed: ${askRes.stdout} ${askRes.stderr}`);
  assert.equal(runtime.cards.get(planCard.id)?.holder, "captain");

  const chatApprove = await runtime.sendChatMessage("firstmate", "CHAT_APPROVE_PLAN_V2");
  assert.equal(chatCopyText(chatApprove), "CHAT_APPROVE_OK");

  const blockedReturn = await runFleetCli(fleetShim, ["card", "return", planCard.id, "--summary", "Resume without flag"], cliEnv, workDir);
  assert.equal(blockedReturn.exitCode, 1, `Expected return without --from-chat to fail: ${blockedReturn.stdout}`);
  assert(blockedReturn.stdout.includes("--from-chat"), `Expected actionable --from-chat error, got: ${blockedReturn.stdout}`);
  assert.equal(runtime.cards.get(planCard.id)?.holder, "captain");

  const chatReturn = await runFleetCli(fleetShim, [
    "card", "return", planCard.id,
    "--build-plan", "--from-chat",
    "--summary", "Captain approved Option B in chat",
  ], cliEnv, workDir);
  assert.equal(chatReturn.exitCode, 0, `return --from-chat failed: ${chatReturn.stdout} ${chatReturn.stderr}`);
  await waitFor(() => runtime.cards.get(planCard.id)?.state === "held" && runtime.cards.get(planCard.id)?.holder === "firstmate" && runtime.cards.listEntries(planCard.id).some((e) => e.text.includes("Built from chat approval")), "plan card completed after --from-chat return");
  assert(runtime.cards.get(planCard.id)?.plan?.openui?.includes("Pick Option B"), "Expected --build-plan --from-chat to snapshot the current Plan v2 OpenUI");
  assert(!runtime.cards.get(planCard.id)?.plan?.openui?.includes("Plan v1 stale"), "Expected --build-plan --from-chat to ignore stale prior Inbox decision snapshot");
  const returnEntry = runtime.cards.listEntries(planCard.id).findLast((e) => e.by === "firstmate" && e.text.includes("Captain approved Option B in chat"));
  assert(returnEntry, "Expected First Mate return entry");
  assert(!returnEntry.text.includes(`[Captain chat anchor: #${staleInboxAnchor}]`), `Expected --from-chat return anchor not to use stale Inbox anchor #${staleInboxAnchor}, got: ${returnEntry.text}`);
  assert.equal(runtime.cards.get(planCard.id)?.cardUi?.promptId, undefined, "Expected stale Inbox promptId cleared on --from-chat return");

  const draftRes = await runFleetCli(fleetShim, [
    "card", "create",
    "--title", "Plan card settled in chat",
    "--ask",
    "--openui", 'root = Col([Markdown("Scope A vs B"), Button("Build", @ToAssistant("Build"))])',
  ], cliEnv, workDir);
  assert.equal(draftRes.exitCode, 0, `card create --ask failed: ${draftRes.stdout}`);
  const draftNum = draftRes.stdout.match(/card:\s*"?#(\d+)"?/u)?.[1];
  assert(draftNum, `Expected card id in output: ${draftRes.stdout}`);
  const draftId = `c-${draftNum}`;
  assert.equal(runtime.cards.get(draftId)?.holder, "captain");

  const blockedDispatch = await runFleetCli(fleetShim, ["card", "dispatch", draftId, "--project", "guardrail-repo", "--body", "BUILD_DISPATCHED_FROM_CHAT"], cliEnv, workDir);
  assert.equal(blockedDispatch.exitCode, 1, `Expected dispatch without --from-chat to fail: ${blockedDispatch.stdout}`);
  assert(blockedDispatch.stdout.includes("--from-chat"), `Expected actionable --from-chat error, got: ${blockedDispatch.stdout}`);

  const chatDispatch = await runFleetCli(fleetShim, ["card", "dispatch", draftId, "--from-chat", "--project", "guardrail-repo", "--body", "BUILD_DISPATCHED_FROM_CHAT"], cliEnv, workDir);
  assert.equal(chatDispatch.exitCode, 0, `dispatch --from-chat failed: ${chatDispatch.stdout} ${chatDispatch.stderr}`);
  await waitFor(() => runtime.cards.get(draftId)?.state === "held" && runtime.cards.get(draftId)?.holder === "firstmate" && runtime.cards.listEntries(draftId).some((e) => e.text.includes("Built from chat approval")), "draft card completed after --from-chat dispatch");
  assert(runtime.cards.get(draftId)?.plan?.openui?.includes("Scope A vs B"), "Expected dispatch --from-chat to snapshot the Plan Card OpenUI");

  const secretCardRes = await runFleetCli(fleetShim, [
    "card", "create",
    "--title", "Needs secret",
    "--ask",
    "--openui", 'root = Col([SecretInput("demo", "API_KEY", "Paste API key")])',
  ], cliEnv, workDir);
  assert.equal(secretCardRes.exitCode, 0, `secret card create failed: ${secretCardRes.stdout}`);
  const secretNum = secretCardRes.stdout.match(/card:\s*"?#(\d+)"?/u)?.[1];
  assert(secretNum, `Expected secret card id: ${secretCardRes.stdout}`);
  const secretReclaim = await runFleetCli(fleetShim, ["card", "dispatch", secretNum, "--from-chat", "--project", "guardrail-repo", "--body", "skip secret"], cliEnv, workDir);
  assert.equal(secretReclaim.exitCode, 1, `Expected SecretInput card to reject --from-chat: ${secretReclaim.stdout}`);
  assert(secretReclaim.stdout.includes("SecretInput"), `Expected SecretInput rejection, got: ${secretReclaim.stdout}`);

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
  const mp4Bytes = Buffer.from("fake-mp4-binary-payload-0123456789");
  const absPng = join(root, "shot.png");
  const relMp4 = "demo.mp4";
  writeFileSync(absPng, pngBytes);
  writeFileSync(join(workDir, relMp4), mp4Bytes);

  const attachMultiNameErr = await runFleetCli(fleetShim, ["card", "attach", draftNum, absPng, relMp4, "--name", "only-one.png"], cliEnv, workDir);
  assert.equal(attachMultiNameErr.exitCode, 2, `Expected --name with multiple files to return usage error, got: ${attachMultiNameErr.exitCode} ${attachMultiNameErr.stdout}`);

  const attachRes = await runFleetCli(fleetShim, ["card", "attach", draftNum, absPng, relMp4], cliEnv, workDir);
  assert.equal(attachRes.exitCode, 0, `fleet card attach failed: ${attachRes.stdout} ${attachRes.stderr}`);
  assert(attachRes.stdout.includes("status: attached"), `Expected attached status, got: ${attachRes.stdout}`);
  const urls = [...attachRes.stdout.matchAll(/(\/api\/attachments\/[^\s,]+)/gu)].map((m) => m[1]!);
  assert.equal(urls.length, 2, `Expected 2 attachment URLs in CLI output, got: ${attachRes.stdout}`);

  const resPng = await fetch(`${apiUrl}${urls[0]}`);
  assert.equal(resPng.status, 200);
  assert.equal(Buffer.compare(Buffer.from(await resPng.arrayBuffer()), pngBytes), 0, "PNG attachment bytes mismatch");
  assert(resPng.headers.get("content-type")?.includes("image/png"), `Unexpected PNG content-type: ${resPng.headers.get("content-type")}`);

  const resMp4 = await fetch(`${apiUrl}${urls[1]}`);
  assert.equal(resMp4.status, 200);
  assert.equal(Buffer.compare(Buffer.from(await resMp4.arrayBuffer()), mp4Bytes), 0, "MP4 attachment bytes mismatch");
  assert(resMp4.headers.get("content-type")?.includes("video/mp4"), `Unexpected MP4 content-type: ${resMp4.headers.get("content-type")}`);

  const attachNamed = await runFleetCli(fleetShim, ["card", "attach", draftNum, absPng, "--name", "custom-shot.png"], cliEnv, workDir);
  assert.equal(attachNamed.exitCode, 0, `attach with --name failed: ${attachNamed.stdout}`);
  assert(attachNamed.stdout.includes("custom-shot.png"), `Expected overridden name, got: ${attachNamed.stdout}`);

  const relData = "custom.data";
  writeFileSync(join(workDir, relData), "mime-override-payload");
  const attachMime = await runFleetCli(fleetShim, ["card", "attach", draftNum, relData, "--mime", "text/plain; charset=utf-8"], cliEnv, workDir);
  assert.equal(attachMime.exitCode, 0, `attach with --mime failed: ${attachMime.stdout}`);
  const mimeUrl = attachMime.stdout.match(/(\/api\/attachments\/[^\s,]+)/u)?.[1];
  assert(mimeUrl, `Expected attachment URL in --mime output: ${attachMime.stdout}`);
  const resMime = await fetch(`${apiUrl}${mimeUrl}`);
  assert.equal(resMime.status, 200);
  assert.equal(await resMime.text(), "mime-override-payload");
  assert(resMime.headers.get("content-type")?.includes("text/plain"), `Expected served --mime override, got: ${resMime.headers.get("content-type")}`);

  const secretTokenPath = join(home, "secrets", "axi.token");
  const secretAttach = await runFleetCli(fleetShim, ["card", "attach", draftNum, secretTokenPath], cliEnv, workDir);
  assert.equal(secretAttach.exitCode, 1, `Expected secret file attach to be blocked: ${secretAttach.stdout}`);
  assert(secretAttach.stdout.includes("Blocked"), `Expected blocked error, got: ${secretAttach.stdout}`);

  const secretRealAttach = await runFleetCli(fleetShim, ["card", "attach", draftNum, realpathSync(secretTokenPath)], cliEnv, workDir);
  assert.equal(secretRealAttach.exitCode, 1, `Expected canonical-path secret attach to be blocked: ${secretRealAttach.stdout}`);
  assert(secretRealAttach.stdout.includes("Blocked"), `Expected blocked error for realpath secret, got: ${secretRealAttach.stdout}`);

  const secretSymlink = join(workDir, "leak-token.txt");
  symlinkSync(secretTokenPath, secretSymlink);
  const secretSymlinkAttach = await runFleetCli(fleetShim, ["card", "attach", draftNum, secretSymlink], cliEnv, workDir);
  assert.equal(secretSymlinkAttach.exitCode, 1, `Expected symlinked secret attach to be blocked: ${secretSymlinkAttach.stdout}`);
  assert(secretSymlinkAttach.stdout.includes("Blocked"), `Expected blocked error for symlink secret, got: ${secretSymlinkAttach.stdout}`);

  console.log("PASS: First Mate 20s/12s bash & codemode defaults (with explicit override and worker isolation), --from-chat captain-hold reclaim, and fleet card attach CLI verified.");
} finally {
  await runtime.stop();
  server.stop(true);
  runtime.cards.close();
  rmSync(root, { recursive: true, force: true });
  rmSync(gitFixture.root, { recursive: true, force: true });
}
