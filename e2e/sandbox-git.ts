// Run on the host: bun e2e/sandbox-git.ts [scratch-parent]
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createGitFixture } from "../test-support/gitFixture.ts";
import { buildCleanShellEnv, buildMacSeatbeltProfile, checkSandboxReadiness, createWorkerExecutionEnv } from "../src/runner/sandbox.ts";

const sandbox = checkSandboxReadiness();
assert(sandbox.available, `${sandbox.tool} is not installed; run this check on a worker host`);
// Bubblewrap masks /tmp, so its shared repository must be elsewhere.
const parent = realpathSync(process.argv[2] ?? (process.platform === "linux" ? homedir() : tmpdir()));
assert(process.platform !== "linux" || (parent !== "/tmp" && !parent.startsWith("/tmp/")), "Use a scratch parent outside /tmp for bubblewrap");

const fixture = createGitFixture(parent);
try {
  const repo = join(fixture.root, "repo");
  const sibling = join(fixture.root, "sibling");
  const otherRepo = join(fixture.root, "other-repo");
  const worktreePath = join(fixture.root, "worker");
  const common = join(repo, ".git");
  const admin = join(common, "worktrees/worker");
  mkdirSync(repo);
  mkdirSync(otherRepo);
  fixture.init(repo);
  fixture.init(otherRepo);
  const hostGit = (cwd: string, ...args: string[]) => fixture.git(cwd, ...args);
  const commitFile = (cwd: string, name: string, value: string) => {
    writeFileSync(join(cwd, name), `${value}\n`);
    hostGit(cwd, "add", "--", name);
    hostGit(cwd, "commit", "-qm", value);
  };

  commitFile(repo, "shared", "base");
  fixture.worktree(repo, sibling, "sibling");
  fixture.worktree(repo, worktreePath, "worker");
  hostGit(repo, "branch", "moving");
  hostGit(repo, "branch", "conflict");
  commitFile(worktreePath, "shared", "worker");
  hostGit(worktreePath, "switch", "-qc", "side");
  commitFile(worktreePath, "side", "side commit");
  hostGit(worktreePath, "switch", "-q", "worker");
  commitFile(worktreePath, "topic", "topic commit");
  hostGit(worktreePath, "merge", "--no-edit", "side");
  commitFile(repo, "upstream", "advance main");
  hostGit(repo, "switch", "-q", "conflict");
  commitFile(repo, "shared", "conflicting change");
  commitFile(repo, "second-pick", "second pick");
  hostGit(repo, "switch", "-q", "main");
  hostGit(repo, "pack-refs", "--all");
  mkdirSync(join(common, "hooks"), { recursive: true });
  mkdirSync(join(common, "refs/remotes"), { recursive: true });

  const spec = {
    enabled: true, worktreePath, gitCommonDir: common, mainRepoPath: repo, otherRepoPaths: [otherRepo],
    // Put the fixture repos outside the Fleet deny roots to exercise the repo rules.
    fleetHome: join(fixture.root, "fleet"), workspacesRoot: join(fixture.root, "workspaces"), shimsDir: join(fixture.root, "shims"),
  };
  const grants = (profile: string) => profile.split("\n").filter((line) => line.startsWith("(allow file-write"));
  const checkoutGrant = `(allow file-write* (subpath "${worktreePath}"))`;
  assert.deepEqual(grants(buildMacSeatbeltProfile(spec)), [
    checkoutGrant,
    ...[admin, ...["objects", "refs/heads", "logs/refs/heads"].map((p) => join(common, p))].map((p) => `(allow file-write* (subpath "${p}"))`),
    ...["packed-refs", "packed-refs.lock", "packed-refs.new"].map((p) => `(allow file-write* (literal "${join(common, p)}"))`),
  ]);
  assert.deepEqual(grants(buildMacSeatbeltProfile({ ...spec, gitCommonDir: join(otherRepo, ".git") })), [checkoutGrant]);
  const worker = createWorkerExecutionEnv(spec);
  const gitEnv = Object.entries(process.env).filter(([key]) => key.startsWith("GIT_"));
  const env = Object.fromEntries([...Object.entries(buildCleanShellEnv(spec)), ...gitEnv]
    .filter((entry): entry is [string, string] => entry[1] !== undefined));
  async function run(argv: string[], expectFailure = false) {
    let output = "";
    const result = await worker.exec(argv, { env, inheritEnv: false, onOutput: (chunk) => { output += chunk; } }, BACKGROUND_CONTEXT);
    const label = argv.join(" ");
    if (!result.ok) throw new Error(`${label}: ${result.error.message}`);
    assert(expectFailure ? result.value.exitCode !== 0 : result.value.exitCode === 0, `${label}: exit ${result.value.exitCode}\n${output}`);
  }
  const git = (...args: string[]) => run(["git", ...args]);

  // Fail explicitly when called from a sandbox (rather than silently testing unsandboxed Git).
  await run(["/bin/sh", "-c", "echo OK > sandbox-probe"]).catch((cause: unknown) => {
    throw new Error(`Cannot launch ${sandbox.tool}; run directly on the host, not inside a Fleet worker`, { cause });
  });
  for (const path of [
    join(common, "config"), join(common, "hooks/sandbox-probe"), join(common, "refs/remotes/sandbox-probe"),
    join(common, "worktrees/sibling/sandbox-probe"), join(otherRepo, ".git/config"), join(common, "packed-refs.unrelated"),
  ]) {
    await run(["/bin/sh", "-c", 'test -d "${1%/*}" && ! (printf denied >> "$1")', "probe", path]);
  }
  console.log(`${sandbox.tool}: protected paths are read-only`);

  // Try all three workflows even if one fails on a particular platform.
  const checks = {
    "rebase --rebase-merges": async () => {
      const original = hostGit(worktreePath, "rev-parse", "HEAD");
      await git("rebase", "--rebase-merges", "main");
      hostGit(worktreePath, "merge-base", "--is-ancestor", "main", "HEAD");
      assert.notEqual(hostGit(worktreePath, "rev-parse", "HEAD"), original);
      assert.equal(hostGit(worktreePath, "rev-list", "--parents", "-1", "HEAD").split(" ").length, 3);
    },
    "cherry-pick --quit": async () => {
      await run(["git", "cherry-pick", "conflict~1", "conflict"], true);
      assert(existsSync(join(admin, "sequencer")), "Missing cherry-pick sequencer state");
      assert(existsSync(join(admin, "CHERRY_PICK_HEAD")), "Expected a real cherry-pick conflict");
      await git("cherry-pick", "--quit");
      for (const path of ["sequencer", "CHERRY_PICK_HEAD", "AUTO_MERGE"]) {
        assert(!existsSync(join(admin, path)), `cherry-pick --quit left ${path} behind`);
      }
    },
    "branch -f and delete packed ref": async () => {
      const packed = () => readFileSync(join(common, "packed-refs"), "utf8");
      assert.match(packed(), / refs\/heads\/moving$/m);
      await git("branch", "-f", "moving", "main");
      assert.equal(hostGit(worktreePath, "rev-parse", "moving"), hostGit(repo, "rev-parse", "main"));
      // The force-update can leave the old entry packed; delete it to force an atomic rewrite.
      await git("branch", "-D", "moving");
      assert.doesNotMatch(packed(), / refs\/heads\/moving$/m);
    },
  };
  let failed = false;
  for (const [label, check] of Object.entries(checks)) {
    try {
      await check();
      console.log(`${sandbox.tool}: ${label} passed`);
    } catch (error) {
      failed = true;
      console.error(`${sandbox.tool}: ${label} failed`, error);
    }
  }
  if (failed) process.exitCode = 1;
} finally {
  fixture.close();
}
