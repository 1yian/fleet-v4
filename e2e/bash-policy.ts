import { chatCopyText } from "../src/harness/chatTranscript.ts";
import { DEFAULT_ANTHROPIC_CACHE_YIELD_SECONDS, DEFAULT_OTHER_CACHE_YIELD_SECONDS, resolveBashPolicy } from "../src/harness/bashTool.ts";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { createGitFixture } from "../test-support/gitFixture.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor<T>(fn: () => T | Promise<T>, label: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = await fn();
    if (val) return val;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for: ${label}`);
    await Bun.sleep(40);
  }
}

export async function verifyBashPolicy(root: string): Promise<void> {
  const home = join(root, "bash-policy-home");
  const binDir = join(root, "fake-bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    join(binDir, "ssh"),
    '#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in -o) shift 2 ;; --) shift; break ;; *) break ;; esac; done\nhost="$1"; shift\n[ "$host" = "offline.test" ] && exit 255\nexec /bin/sh -c "$1"\n',
  );
  chmodSync(join(binDir, "ssh"), 0o755);
  const prevPath = process.env["PATH"] ?? "";
  writeFileSync(
    join(binDir, "no-mistakes"),
    `#!/bin/sh\ncase "$*" in\n  *"slow-blocking-test"*) sleep 1.6; echo "outcome: ready"; exit 0 ;;\nesac\nPATH=${JSON.stringify(prevPath)} exec no-mistakes "$@"\n`,
  );
  chmodSync(join(binDir, "no-mistakes"), 0o755);
  process.env["PATH"] = `${binDir}:${prevPath}`;

  const gitFixture = createGitFixture();
  const repoDir = join(gitFixture.root, "bash-repo");
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, "README.md"), "bash policy repo\n");
  gitFixture.init(repoDir);
  gitFixture.git(repoDir, "add", "README.md");
  gitFixture.git(repoDir, "commit", "-m", "init");

  const pidFileHardKill = join(root, "hard-kill-child.pid");
  const pidFileManualKill = join(root, "manual-kill-child.pid");
  const observations = {
    idleYieldResult: "",
    idleFinalResult: "",
    explicitShortTimeoutResult: "",
    cacheYieldResult: "",
    manualKillResult: "",
    hardKillResult: "",
    stdinPromptResult: "",
    leaseYieldResult: "",
    leaseFinalResult: "",
    noMistakesBlockingResult: "",
    sshYieldResult: "",
    sshFinalResult: "",
    codemodeResult: "",
  };

  new ConfigStore(home).update({ piAuthPath: join(home, "no-auth"), piTiersPath: join(home, "no-tiers") });

  const runtime = await createFleetInstance({
    fleetHome: home,
    pollIntervalMs: 50,
    minWakeGapMs: 5,
    wakeCoalesceMs: 5,
    peerDiscovery: () => [],
    workerToolLeaseMs: 1_200,
    bashPolicy: {
      defaultTimeoutSeconds: 0.9,
      maxTimeoutSeconds: 86_400,
      idleYieldSeconds: 0.35,
      anthropicCacheYieldSeconds: 1.2,
      otherCacheYieldSeconds: 1.3,
      leaseReserveSeconds: 0.4,
    },
    beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
      scenario(userText, round, ctx) {
        const extractJobId = (txt: string) => txt.match(/jobId=(bg-\d+)/u)?.[1];

        if (userText.includes("SCENARIO_IDLE_RESUME")) {
          if (round === 0) {
            return fauxAssistantMessage([
              fauxToolCall("bash", { command: "echo started; sleep 0.55; echo completed-after-idle" }),
            ], { stopReason: "toolUse" });
          }
          if (round === 1) {
            observations.idleYieldResult = ctx.lastToolResult;
            const jobId = extractJobId(ctx.lastToolResult);
            if (!jobId) return fauxAssistantMessage(`Missing jobId: ${ctx.lastToolResult}`);
            return fauxAssistantMessage([fauxToolCall("bash", { jobId })], { stopReason: "toolUse" });
          }
          observations.idleFinalResult = ctx.lastToolResult;
          return fauxAssistantMessage("IDLE_RESUME_OK");
        }

        if (userText.includes("SCENARIO_EXPLICIT_SHORT_TIMEOUT")) {
          if (round === 0) {
            return fauxAssistantMessage([
              fauxToolCall("bash", { command: "echo short-start; sleep 0.5; echo short-done", timeout: 0.85 }),
            ], { stopReason: "toolUse" });
          }
          observations.explicitShortTimeoutResult = ctx.lastToolResult;
          return fauxAssistantMessage("EXPLICIT_SHORT_TIMEOUT_OK");
        }

        if (userText.includes("SCENARIO_CACHE_YIELD_KILL")) {
          if (round === 0) {
            return fauxAssistantMessage([
              fauxToolCall("bash", {
                command: `sleep 30 & echo $! > '${pidFileManualKill}'; echo cache-start; wait`,
                timeout: 15,
              }),
            ], { stopReason: "toolUse" });
          }
          if (round === 1) {
            observations.cacheYieldResult = ctx.lastToolResult;
            const jobId = extractJobId(ctx.lastToolResult);
            if (!jobId) return fauxAssistantMessage(`Missing jobId: ${ctx.lastToolResult}`);
            return fauxAssistantMessage([fauxToolCall("bash", { jobId, kill: true })], { stopReason: "toolUse" });
          }
          observations.manualKillResult = ctx.lastToolResult;
          return fauxAssistantMessage("CACHE_KILL_OK");
        }

        if (userText.includes("SCENARIO_HARD_TIMEOUT")) {
          if (round === 0) {
            return fauxAssistantMessage([
              fauxToolCall("bash", {
                command: `sleep 30 & echo $! > '${pidFileHardKill}'; i=0; while [ $i -lt 50 ]; do echo tick-$i; i=$((i+1)); sleep 0.1; done`,
              }),
            ], { stopReason: "toolUse" });
          }
          observations.hardKillResult = ctx.lastToolResult;
          return fauxAssistantMessage("HARD_TIMEOUT_OK");
        }

        if (userText.includes("SCENARIO_STDIN_PROMPT")) {
          if (round === 0) {
            return fauxAssistantMessage([
              fauxToolCall("bash", { command: `printf 'GIT=%s\\nProceed with deployment? [y/N]\\n' "$GIT_TERMINAL_PROMPT"` }),
            ], { stopReason: "toolUse" });
          }
          observations.stdinPromptResult = ctx.lastToolResult;
          return fauxAssistantMessage("STDIN_PROMPT_OK");
        }

        if (userText.includes("SCENARIO_CODEMODE_BASH")) {
          if (round === 0) {
            return fauxAssistantMessage([
              fauxToolCall("codemode", { code: 'const r = await tools.bash({ command: "echo codemode-ok" }); return { exitCode: r.exitCode, out: r.output.trim() };' }),
            ], { stopReason: "toolUse" });
          }
          observations.codemodeResult = ctx.lastToolResult;
          return fauxAssistantMessage("CODEMODE_OK");
        }

        if (userText.includes("WORKER_LEASE_CLAMP")) {
          if (round === 0) {
            return fauxAssistantMessage([
              fauxToolCall("bash", { command: "echo lease-start; sleep 0.65; echo lease-step-1; sleep 0.65; echo lease-done", timeout: 10 }),
            ], { stopReason: "toolUse" });
          }
          if (round === 1) {
            observations.leaseYieldResult = ctx.lastToolResult;
            const jobId = extractJobId(ctx.lastToolResult);
            if (!jobId) return fauxAssistantMessage(`Missing worker jobId: ${ctx.lastToolResult}`);
            return fauxAssistantMessage([fauxToolCall("bash", { jobId, timeout: 10 })], { stopReason: "toolUse" });
          }
          if (round === 2) {
            observations.leaseFinalResult = ctx.lastToolResult;
            return fauxAssistantMessage([
              fauxToolCall("bash", { command: 'fleet-worker report --status done --summary "Lease clamp verified"' }),
            ], { stopReason: "toolUse" });
          }
          return fauxAssistantMessage("Done.");
        }

        if (userText.includes("WORKER_NO_MISTAKES_BLOCKING")) {
          if (round === 0) {
            return fauxAssistantMessage([
              fauxToolCall("bash", { command: "no-mistakes axi run --wait 60m --intent slow-blocking-test", timeout: 10 }),
            ], { stopReason: "toolUse" });
          }
          if (round === 1) {
            observations.noMistakesBlockingResult = ctx.lastToolResult;
            return fauxAssistantMessage([
              fauxToolCall("bash", { command: 'fleet-worker report --status done --summary "Blocking no-mistakes completed in one call"' }),
            ], { stopReason: "toolUse" });
          }
          return fauxAssistantMessage("Done.");
        }

        if (userText.includes("WORKER_SSH_YIELD")) {
          if (round === 0) {
            return fauxAssistantMessage([
              fauxToolCall("bash", { command: "echo ssh-start; sleep 0.6; echo ssh-mid; sleep 0.6; echo ssh-finished", timeout: 10 }),
            ], { stopReason: "toolUse" });
          }
          if (round === 1) {
            observations.sshYieldResult = ctx.lastToolResult;
            const jobId = extractJobId(ctx.lastToolResult);
            if (!jobId) {
              return fauxAssistantMessage([
                fauxToolCall("bash", { command: 'fleet-worker report --status done --summary "SSH completed directly"' }),
              ], { stopReason: "toolUse" });
            }
            return fauxAssistantMessage([fauxToolCall("bash", { jobId, timeout: 10 })], { stopReason: "toolUse" });
          }
          if (round === 2) {
            observations.sshFinalResult = ctx.lastToolResult;
            return fauxAssistantMessage([
              fauxToolCall("bash", { command: 'fleet-worker report --status done --summary "SSH yield and resume verified"' }),
            ], { stopReason: "toolUse" });
          }
          return fauxAssistantMessage("Done.");
        }
        return undefined;
      },
    }),
  });

  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  const remoteHome = join(root, "remote-home");
  try {
    const idleReply = await runtime.sendChatMessage("firstmate", "SCENARIO_IDLE_RESUME");
    assert.equal(chatCopyText(idleReply), "IDLE_RESUME_OK", `Idle resume failed: ${idleReply.text}`);
    assert(observations.idleYieldResult.includes("idle for"), `Expected idle yield reason, got: ${observations.idleYieldResult}`);
    assert(observations.idleYieldResult.includes("started"), `Expected initial output before idle yield, got: ${observations.idleYieldResult}`);
    assert(observations.idleFinalResult.includes("completed-after-idle"), `Expected final output after resume, got: ${observations.idleFinalResult}`);

    const openaiPolicy = resolveBashPolicy({ provider: "openai-codex", explicitTimeout: 600 });
    assert.equal(openaiPolicy.waitSliceSeconds, DEFAULT_OTHER_CACHE_YIELD_SECONDS);
    assert(DEFAULT_OTHER_CACHE_YIELD_SECONDS >= 1_800, `Non-Anthropic cache yield must be raised, got: ${DEFAULT_OTHER_CACHE_YIELD_SECONDS}`);
    assert.equal(openaiPolicy.idleYieldSeconds, null, "Explicit timeout must disable idle yield");
    const anthropicPolicy = resolveBashPolicy({ provider: "anthropic", explicitTimeout: 600 });
    assert.equal(anthropicPolicy.waitSliceSeconds, DEFAULT_ANTHROPIC_CACHE_YIELD_SECONDS);

    const shortTimeoutReply = await runtime.sendChatMessage("firstmate", "SCENARIO_EXPLICIT_SHORT_TIMEOUT");
    assert.equal(chatCopyText(shortTimeoutReply), "EXPLICIT_SHORT_TIMEOUT_OK", `Explicit short timeout failed: ${shortTimeoutReply.text}`);
    assert(observations.explicitShortTimeoutResult.includes("short-done"), `Expected completion without idle yield, got: ${observations.explicitShortTimeoutResult}`);
    assert(!observations.explicitShortTimeoutResult.includes("jobId="), `Explicit timeout <= default must not idle-yield: ${observations.explicitShortTimeoutResult}`);

    const cacheReply = await runtime.sendChatMessage("firstmate", "SCENARIO_CACHE_YIELD_KILL");
    assert.equal(chatCopyText(cacheReply), "CACHE_KILL_OK", `Cache yield/kill failed: ${cacheReply.text}`);
    assert(observations.cacheYieldResult.includes("prompt-cache window"), `Expected prompt-cache yield (skipping idle yield for explicit long timeout), got: ${observations.cacheYieldResult}`);
    assert(observations.manualKillResult.includes("Terminated job"), `Expected kill confirmation, got: ${observations.manualKillResult}`);
    assert(existsSync(pidFileManualKill), "Expected child PID file for manual kill test");
    const manualPid = Number(readFileSync(pidFileManualKill, "utf8").trim());
    await Bun.sleep(100);
    assert(!isPidAlive(manualPid), `Background child PID ${manualPid} should be dead after bash({ jobId, kill: true })`);

    const hardReply = await runtime.sendChatMessage("firstmate", "SCENARIO_HARD_TIMEOUT");
    assert.equal(chatCopyText(hardReply), "HARD_TIMEOUT_OK", `Hard timeout failed: ${hardReply.text}`);
    assert(observations.hardKillResult.includes("timed out"), `Expected hard timeout error, got: ${observations.hardKillResult}`);
    assert(existsSync(pidFileHardKill), "Expected child PID file for hard timeout test");
    const hardPid = Number(readFileSync(pidFileHardKill, "utf8").trim());
    await Bun.sleep(100);
    assert(!isPidAlive(hardPid), `Child PID ${hardPid} should be SIGKILLed with process group on hard timeout`);

    const stdinReply = await runtime.sendChatMessage("firstmate", "SCENARIO_STDIN_PROMPT");
    assert.equal(chatCopyText(stdinReply), "STDIN_PROMPT_OK", `Stdin prompt test failed: ${stdinReply.text}`);
    assert(observations.stdinPromptResult.includes("GIT=0"), `Expected GIT_TERMINAL_PROMPT=0 default, got: ${observations.stdinPromptResult}`);
    assert(observations.stdinPromptResult.includes("interactive prompt"), `Expected stdin interactive prompt warning, got: ${observations.stdinPromptResult}`);

    const cmReply = await runtime.sendChatMessage("firstmate", "SCENARIO_CODEMODE_BASH");
    assert.equal(chatCopyText(cmReply), "CODEMODE_OK", `Codemode bash failed: ${cmReply.text}`);
    assert(observations.codemodeResult.includes("codemode-ok"), `Expected codemode bash output, got: ${observations.codemodeResult}`);

    await runtime.addOrCloneRepo({ id: "bash-repo", name: "Bash Repo", source: repoDir });
    const leaseCard = runtime.cards.create({ title: "Worker lease clamp", body: "WORKER_LEASE_CLAMP", mate: "firstmate", project: "bash-repo", state: "queued" });
    await waitFor(() => runtime.cards.get(leaseCard.id)?.state === "held", "lease clamp worker card held");
    assert(observations.leaseYieldResult.includes("worker lease budget window"), `Expected lease-budget yield, got: ${observations.leaseYieldResult}`);
    assert(observations.leaseYieldResult.includes("clamped to worker lease"), `Expected clamped-to-lease telemetry, got: ${observations.leaseYieldResult}`);
    assert(observations.leaseFinalResult.includes("lease-done"), `Expected lease-clamped job to resume to completion, got: ${observations.leaseFinalResult}`);

    runtime.router.applyTiers({ default: { chain: ["anthropic/claude-sonnet-5-5:medium"] }, deep: { chain: ["anthropic/claude-sonnet-5-5:medium"] } });
    const nmCard = runtime.cards.create({ title: "Worker blocking no-mistakes", body: "WORKER_NO_MISTAKES_BLOCKING", mate: "firstmate", project: "bash-repo", state: "queued" });
    await waitFor(() => runtime.cards.get(nmCard.id)?.state === "held", "blocking no-mistakes worker card held");
    assert(observations.noMistakesBlockingResult.includes("outcome: ready"), `Expected blocking no-mistakes outcome in single call, got: ${observations.noMistakesBlockingResult}`);
    assert(!observations.noMistakesBlockingResult.includes("jobId="), `Blocking no-mistakes must not yield to poll loops: ${observations.noMistakesBlockingResult}`);
    assert.equal(runtime.cards.get(nmCard.id)?.attempts, 1, "Blocking no-mistakes must renew lease and finish in attempt 1");

    runtime.configStore.upsertHost({ id: "peer", label: "Peer", sshTarget: "peer.test", fleetHome: remoteHome, enabled: true, tags: ["ssh"], maxConcurrentWorkers: 4, heavyCommandSlots: 2 });
    const boot = await runtime.bootstrapHostById("peer");
    assert(boot.reachable && boot.shimsInstalled && !boot.error, boot.error ?? "SSH peer bootstrap failed");
    runtime.configStore.upsertHost({ ...runtime.configStore.getLocalHost(), enabled: false });
    const sshCard = runtime.cards.create({ title: "Worker SSH yield", body: "WORKER_SSH_YIELD", mate: "firstmate", project: "bash-repo", state: "queued" });
    await waitFor(() => runtime.cards.get(sshCard.id)?.state === "held", "SSH worker card held");
    assert.equal(runtime.cards.get(sshCard.id)?.host, "peer");
    assert(observations.sshYieldResult.includes("ssh-start"), `Expected live streamed output before SSH yield, got: ${observations.sshYieldResult}`);
    assert(observations.sshFinalResult.includes("ssh-finished"), `Expected SSH job to finish after resume, got: ${observations.sshFinalResult}`);

    console.log("PASS: bash policy verified (idle yield + resume, cache-window yield + process-group kill, default hard timeout + tree kill, stdin prompt hint, codemode, worker lease clamping, and SSH streaming/yield).");
  } finally {
    process.env["PATH"] = prevPath;
    await runtime.stop();
    server.stop(true);
    runtime.cards.close();
    rmSync(gitFixture.root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  process.exitCode = await Bun.spawn([process.execPath, join(import.meta.dirname, "run-e2e.ts"), "--bash-policy-only"], { stdout: "inherit", stderr: "inherit" }).exited;
}
