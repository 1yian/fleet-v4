import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { webkit } from "playwright";
import { aggregateCommand, aggregatePath } from "./aggregate-command.ts";
import { findChromeBinary } from "./cdp.ts";
import { installReviewFixture } from "../test-support/reviewFixture.ts";

const scripts = [
  "e2e/review-install.ts",
  "e2e/review-acp.ts",
  "e2e/repeat-decisions.ts",
  "e2e/bootstrap.ts",
  "e2e/open-intelligent-ui.ts",
  "e2e/browser-handoff-upgrade.ts",
  "e2e/card-ids.ts",
  "e2e/account-sign-in.ts",
  "e2e/grok-build.ts",
  "e2e/humanize.ts",
  "e2e/sources.ts",
  "e2e/pi-model-catalog.ts",
  "e2e/mate-extensions.ts",
  "e2e/card-header.ts",
  "e2e/tui.ts",
  "e2e/chat-header.ts",
  "e2e/chat-wakes.ts",
  "e2e/afk.ts",
  "e2e/mate-turns.ts",
  "e2e/wake-screening.ts",
  "e2e/chat-scroll.ts",
  "e2e/chat-optimistic.ts",
  "e2e/card-replies.ts",
  "e2e/card-qa.ts",
  "e2e/inbox-redesign.ts",
  "e2e/chat-steer.ts",
  "e2e/chat-queue.ts",
  "e2e/chat-wake-restart.ts",
  "e2e/chat-send-restart.ts",
  "e2e/crewmate-chat.ts",
  "e2e/voice-gestures.ts",
  "e2e/voice-standalone.ts",
  "e2e/sidebar-dependencies.ts",
  "e2e/project-upgrade.ts",
  "e2e/sidebar-projects.ts",
  "e2e/sidebar-scroll.ts",
  "e2e/sidebar-toggle.ts",
  "e2e/sidebar-swipe.ts",
  "e2e/inbox-routines.ts",
  "e2e/chat-timer.ts",
  "e2e/managed-upstream.ts",
  "e2e/usage-limit-fallback.ts",
  "e2e/mate-latency-guardrails.ts",
  "e2e/session-forking.ts",
  "e2e/scheduler-recovery.ts",
  "e2e/queue-wake.ts",
  "e2e/storage-pressure.ts",
  "e2e/readiness-monitor.ts",
  "e2e/discord.ts",
];
const args = process.argv.slice(2), live = args.includes("--live") || process.env["FLEET_E2E_LIVE"] === "1";
const build = Bun.spawn([process.execPath, "run", "build:web"], { stdout: "inherit", stderr: "inherit" });
if (await build.exited !== 0) process.exit(build.exitCode ?? 1);

const browserEnv: Record<string, string> = {};
try { browserEnv["CHROME_PATH"] = findChromeBinary(); } catch {}
try { const executable = webkit.executablePath(); if (existsSync(executable)) browserEnv["FLEET_E2E_WEBKIT"] = executable; } catch {}

async function runScript(script: string) {
  const aggregate = script === aggregatePath;
  const root = aggregate && live ? undefined : realpathSync(mkdtempSync(join(tmpdir(), "fleet-suite-")));
  const start = performance.now();
  try {
    let env = process.env;
    if (root) {
      const home = join(root, "home"), bin = join(root, "bin");
      mkdirSync(home); installReviewFixture(bin);
      writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Fleet E2E\n\temail = e2e@example.invalid\n");
      env = { ...process.env, ...browserEnv, HOME: home, PATH: `${bin}:${process.env["PATH"] ?? "/usr/bin:/bin"}`, GIT_CONFIG_GLOBAL: join(home, ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
      delete env["REVIEW_HOME"];
      delete env["FLEET_HOME"];
    }
    const proc = Bun.spawn(aggregate ? aggregateCommand(args, true) : [process.execPath, script], { stdout: "inherit", stderr: "inherit", env });
    const code = await proc.exited;
    console.log(`${script}: exit ${code} in ${((performance.now() - start) / 1000).toFixed(2)}s`);
    if (code !== 0) process.exitCode = code;
  } finally { if (root) rmSync(root, { recursive: true, force: true }); }
}

async function lane() {
  while (!process.exitCode) {
    const script = scripts.shift();
    if (!script) return;
    await runScript(script);
  }
}

if (!live) scripts.unshift(aggregatePath);
await Promise.all([lane(), lane(), lane()]);
if (live && !process.exitCode) await runScript(aggregatePath);
