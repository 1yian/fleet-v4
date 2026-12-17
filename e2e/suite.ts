import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { webkit } from "playwright";
import { findChromeBinary } from "./cdp.ts";
import { installReviewFixture } from "../test-support/reviewFixture.ts";

const scripts = ["e2e/bootstrap.ts", "e2e/open-intelligent-ui.ts", "e2e/card-ids.ts", "e2e/account-sign-in.ts", "e2e/sources.ts", "e2e/pi-model-catalog.ts", "e2e/card-header.ts", "e2e/chat-header.ts", "e2e/chat-wakes.ts", "e2e/chat-scroll.ts", "e2e/chat-optimistic.ts", "e2e/card-replies.ts", "e2e/inbox-redesign.ts", "e2e/chat-steer.ts", "e2e/chat-queue.ts", "e2e/chat-wake-restart.ts", "e2e/chat-send-restart.ts", "e2e/crewmate-chat.ts", "e2e/voice-gestures.ts", "e2e/sidebar-dependencies.ts", "e2e/project-upgrade.ts", "e2e/sidebar-projects.ts", "e2e/sidebar-scroll.ts", "e2e/sidebar-toggle.ts", "e2e/sidebar-swipe.ts", "e2e/inbox-routines.ts", "e2e/chat-timer.ts", "e2e/repeat-decisions.ts", "e2e/managed-upstream.ts", "e2e/review-install.ts"];
const args = process.argv.slice(2), live = args.includes("--live") || process.env["FLEET_E2E_LIVE"] === "1";
const root = realpathSync(mkdtempSync(join(tmpdir(), "fleet-suite-"))), home = join(root, "home"), bin = join(root, "bin");
mkdirSync(home); installReviewFixture(bin);
writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Fleet E2E\n\temail = e2e@example.invalid\n");
const isolated = { ...process.env, HOME: home, PATH: `${bin}:${process.env["PATH"] ?? "/usr/bin:/bin"}`, GIT_CONFIG_GLOBAL: join(home, ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1" } as Record<string, string>;
delete isolated["REVIEW_HOME"];
try { isolated["CHROME_PATH"] = findChromeBinary(); } catch {}
try { const executable = webkit.executablePath(); if (existsSync(executable)) isolated["FLEET_E2E_WEBKIT"] = executable; } catch {}
try {
  for (const script of [...scripts, "e2e/run-e2e.ts"]) {
    const last = script === "e2e/run-e2e.ts";
    const proc = Bun.spawn([process.execPath, script, ...(last ? args : [])], { stdout: "inherit", stderr: "inherit", env: last && live ? process.env as Record<string, string> : isolated });
    const code = await proc.exited;
    if (code !== 0) { process.exitCode = code; break; }
  }
} finally { rmSync(root, { recursive: true, force: true }); }
