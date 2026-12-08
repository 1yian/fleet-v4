import { expect, test } from "bun:test";
import { createGitFixture } from "../../test-support/gitFixture.ts";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkpointWorktree, monitorWorker, progressSignature } from "./workerWorktree.ts";

test("worker checkpoint preserves staged and unstaged work on its own branch only", async () => {
  const f = createGitFixture();
  const cwd = join(f.root, "repo");
  const git = (...args: string[]) => f.git(cwd, ...args);
  try {
    mkdirSync(cwd);
    f.init(cwd, "fleet/test");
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
    expect(await checkpointWorktree(undefined, cwd, "fleet/test")).toContain(git("rev-parse", "--short", "HEAD"));
    expect(git("show", "HEAD:new file")).toBe("more changes");
    expect(git("show", "HEAD:staged")).toBe("one");
    expect(git("status", "--porcelain")).toBe("");
    expect(await checkpointWorktree(undefined, cwd, "fleet/test")).toBe("");
  } finally { f.close(); }
});

test.each(["rebase", "merge"])("checkpoints an interrupted %s without losing partial resolutions", async op => {
  const f = createGitFixture();
  try {
    const repo = join(f.root, "repo"), cwd = join(f.root, "worker");
    mkdirSync(repo);
    f.init(repo);
    const commit = (dir:string, value:string) => {
      writeFileSync(join(dir, "conflict"), value);
      f.git(dir, "add", "conflict");
      f.git(dir, "commit", "-qm", value);
    };
    commit(repo, "base");
    f.worktree(repo, cwd, "fleet/test");
    commit(repo, "upstream");
    commit(cwd, "worker");
    const original = f.git(cwd, "rev-parse", "HEAD");
    expect(() => f.git(cwd, op, "main")).toThrow();
    writeFileSync(join(cwd, "conflict"), "partial resolution");
    await expect(checkpointWorktree(undefined, cwd, "other")).rejects.toThrow();
    const report = await checkpointWorktree(undefined, cwd, "fleet/test");
    expect(report).toContain("Aborted interrupted " + op);
    const ref = report.split("working files saved at ")[1]!.split(",")[0]!;
    expect(f.git(cwd, "show", ref + ":conflict")).toBe("partial resolution");
    const admin = f.git(cwd, "rev-parse", "--absolute-git-dir");
    expect(existsSync(join(admin, ref.split("/").pop()!, "index"))).toBe(true);
    expect(f.git(cwd, "branch", "--show-current")).toBe("fleet/test");
    expect(f.git(cwd, "rev-parse", "HEAD")).toBe(original);
    expect(f.git(cwd, "status", "--porcelain")).toBe("");
  } finally { f.close(); }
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
