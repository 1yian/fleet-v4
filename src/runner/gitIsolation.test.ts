import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createGitFixture } from "../../test-support/gitFixture.ts";
import { RepoConfigSchema } from "../config/schema.ts";
import { buildMacSeatbeltProfile, workerGitWriteDirs } from "./sandbox.ts";
import { landBranchOnBase } from "./verify.ts";

function setup() {
  const fixture = createGitFixture();
  const path = join(fixture.root, "repo");
  mkdirSync(path);
  fixture.init(path);
  fixture.git(path, "commit", "--allow-empty", "-m", "base");
  return { fixture, path };
}

test("Git fixture ignores inherited selectors and rejects a foreign common dir", () => {
  const outer = setup();
  try {
    const common = join(outer.path, ".git");
    process.env.GIT_DIR = common;
    process.env.GIT_WORK_TREE = outer.path;
    process.env.GIT_CONFIG_COUNT = "1";
    const inner = setup();
    try {
      inner.fixture.git(inner.path, "config", "core.bare", "true");
      expect(outer.fixture.git(outer.path, "config", "core.bare")).toBe("false");
      const foreign = join(inner.fixture.root, "foreign");
      mkdirSync(foreign);
      writeFileSync(join(foreign, ".git"), `gitdir: ${common}\n`);
      expect(() => inner.fixture.git(foreign, "config", "core.bare", "true")).toThrow("outside fixture");
      expect(() => inner.fixture.git(outer.path, "status")).toThrow("outside fixture");
    } finally { inner.fixture.close(); }
  } finally {
    delete process.env.GIT_DIR;
    delete process.env.GIT_WORK_TREE;
    delete process.env.GIT_CONFIG_COUNT;
    outer.fixture.close();
  }
});

test("landing repairs bare config, prunes stale registrations, and refuses stray fixture refs", async () => {
  const { fixture, path } = setup();
  try {
    const worktreePath = join(fixture.root, "worker");
    const branchName = "fleet/c-1";
    fixture.worktree(path, worktreePath, branchName);
    fixture.git(worktreePath, "commit", "--allow-empty", "-m", "change");
    const verifiedHead = fixture.git(worktreePath, "rev-parse", "HEAD");
    const stale = join(fixture.root, "parked");
    fixture.worktree(path, stale, "fleet/fixture-old");
    rmSync(stale, { recursive: true });
    fixture.git(path, "config", "core.bare", "true");
    const repo = RepoConfigSchema.parse({ id: "test", name: "Test", path, baseBranch: "main" });
    const land = () => landBranchOnBase({ repo, worktreePath, branchName, verifiedHead });
    const refused = await land();
    expect(refused.status).toBe("failed");
    expect(refused.message).toContain("Repaired core.bare");
    expect(refused.message).toContain("setup issue: Unexpected fleet/fixture");
    expect(fixture.git(path, "worktree", "list")).not.toContain(stale);
    expect(fixture.git(path, "rev-parse", "main")).not.toBe(verifiedHead);
    fixture.git(path, "branch", "-D", "fleet/fixture-old");
    expect((await land()).status).toBe("merged");
    expect(fixture.git(path, "rev-parse", "main")).toBe(verifiedHead);
  } finally { fixture.close(); }
});

test("worker Git write grants exclude common config and other worktree entries", () => {
  const { fixture, path } = setup();
  try {
    const worktreePath = join(fixture.root, "worker");
    fixture.worktree(path, worktreePath, "fleet/c-1");
    const common = join(path, ".git");
    const spec = { enabled: true, gitCommonDir: common, mainRepoPath: path, worktreePath, fleetHome: fixture.root, workspacesRoot: fixture.root, shimsDir: fixture.root };
    const dirs = workerGitWriteDirs(spec);
    expect(dirs.sort()).toEqual(["objects", "refs/heads", "logs/refs/heads", "worktrees/worker"].map((p) => join(common, p)).sort());
  } finally { fixture.close(); }
});

// macOS prohibits applying another Seatbelt profile inside a sandboxed worker.
const canApplySeatbelt = process.platform === "darwin" && Bun.spawnSync(["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/usr/bin/true"]).exitCode === 0;
test.skipIf(!canApplySeatbelt)("Seatbelt permits worker commits but not config or registry writes", () => {
  const { fixture, path } = setup();
  try {
    const worktreePath = join(fixture.root, "worker");
    fixture.worktree(path, worktreePath, "fleet/c-1");
    const spec = { enabled: true, gitCommonDir: join(path, ".git"), mainRepoPath: path, worktreePath, fleetHome: fixture.root, workspacesRoot: fixture.root, shimsDir: fixture.root };
    const prefix = ["/usr/bin/sandbox-exec", "-p", buildMacSeatbeltProfile(spec)];
    fixture.sandboxGit(prefix, worktreePath, "commit", "--allow-empty", "-m", "sandbox commit");
    expect(() => fixture.sandboxGit(prefix, worktreePath, "config", "core.bare", "true")).toThrow();
    expect(() => fixture.sandboxGit(prefix, path, "worktree", "add", "--detach", join(worktreePath, "unexpected"))).toThrow();
  } finally { fixture.close(); }
});
