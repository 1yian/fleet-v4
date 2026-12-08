import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkpointWorktree, monitorWorker, progressSignature } from "./workerWorktree.ts";

test("worker checkpoint preserves staged and unstaged work on its own branch only", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "worker-wip-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  try {
    git("init", "-q", "-b", "fleet/test");
    git("config", "user.name", "Worker Test");
    git("config", "user.email", "test@example.invalid");
    git("commit", "--allow-empty", "-qm", "base");
    writeFileSync(join(cwd, "staged"), "one");
    git("add", "staged");
    writeFileSync(join(cwd, "new file"), "two");
    const before = await progressSignature(undefined, cwd);
    writeFileSync(join(cwd, "new file"), "more changes");
    expect(await progressSignature(undefined, cwd)).not.toBe(before);
    await expect(checkpointWorktree(undefined, cwd, "other")).rejects.toThrow();
    expect(await checkpointWorktree(undefined, cwd, "fleet/test")).toBe(git("rev-parse", "--short", "HEAD"));
    expect(git("show", "HEAD:new file")).toBe("more changes");
    expect(git("show", "HEAD:staged")).toBe("one");
    expect(git("status", "--porcelain")).toBe("");
    expect(await checkpointWorktree(undefined, cwd, "fleet/test")).toBe("");
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("idle monitor flags once per unchanged stretch, rearms on progress and stops on teardown", async () => {
  let signature = "initial", flags = 0;
  const stop = monitorWorker(async () => signature, () => { flags++; }, 5, 15);
  try {
    await Bun.sleep(60);
    expect(flags).toBe(1);
    signature = "next report";
    await Bun.sleep(60);
    expect(flags).toBe(2);
  } finally { stop(); }
  signature = "after stop";
  await Bun.sleep(60);
  expect(flags).toBe(2);
});
