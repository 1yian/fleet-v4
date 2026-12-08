import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";

function isolation(root: string) {
  return { GIT_CEILING_DIRECTORIES: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Fleet Test", GIT_AUTHOR_EMAIL: "test@fleet.local", GIT_COMMITTER_NAME: "Fleet Test", GIT_COMMITTER_EMAIL: "test@fleet.local" };
}

function inside(root: string, path: string) {
  if (!realpathSync(path).startsWith(root + sep)) throw new Error(`Refusing Git outside fixture: ${path}`);
}

function run(root: string, cwd: string, args: string[], prefix: string[] = []) {
  inside(root, cwd);
  const [bin, ...argv] = [...prefix, "git", "-C", cwd, ...args];
  return execFileSync(bin!, argv, { cwd, encoding: "utf8", stdio: "pipe", env: {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))), ...isolation(root),
  } }).trim();
}

function checkedGit(root: string, cwd: string, args: string[], prefix?: string[]) {
  for (const flag of ["--show-toplevel", "--absolute-git-dir", "--git-common-dir"]) {
    // A checkout misconfigured as bare has no top level; still verify both Git dirs.
    if (flag === "--show-toplevel" && run(root, cwd, ["rev-parse", "--is-bare-repository"]) === "true") continue;
    inside(root, run(root, cwd, ["rev-parse", "--path-format=absolute", flag]));
  }
  return run(root, cwd, args, prefix);
}

// Also isolate Git subprocesses launched indirectly by the runtime under test.
// Fixtures changing process.env must not run concurrently within one process.
export function createGitFixture(parent = tmpdir()) {
  const root = realpathSync(mkdtempSync(join(parent, "fleet-test-")));
  const inherited = Object.entries(process.env).filter(([k]) => k.startsWith("GIT_"));
  for (const [k] of inherited) delete process.env[k];
  Object.assign(process.env, isolation(root));
  const git = (cwd: string, ...args: string[]) => checkedGit(root, cwd, args);
  return { root, git,
    sandboxGit: (prefix: string[], cwd: string, ...args: string[]) => checkedGit(root, cwd, args, prefix),
    init(cwd: string, branch = "main") {
      if (lstatSync(join(cwd, ".git"), { throwIfNoEntry: false })) throw new Error("Expected fresh fixture directory");
      run(root, cwd, ["init", "-b", branch]);
    },
    clone(source: string, target: string) {
      if (realpathSync(dirname(target)) !== root) inside(root, dirname(target));
      mkdirSync(target);
      inside(root, target);
      git(source, "clone", "--", ".", target);
    },
    worktree(repo: string, path: string, branch: string) {
      // Create exclusively, then canonicalize before registering it with Git.
      if (realpathSync(dirname(path)) !== root) inside(root, dirname(path));
      mkdirSync(path);
      inside(root, path);
      git(repo, "worktree", "add", "-b", branch, path);
    },
    close() {
      for (const k of Object.keys(isolation(root))) delete process.env[k];
      for (const [k, v] of inherited) if (v !== undefined) process.env[k] = v;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

// Used from inside the E2E worker shell, whose cwd is assigned by Fleet.
if (import.meta.main) {
  const [root, message] = process.argv.slice(2);
  if (!root || !message) throw new Error("Expected fixture root and commit message");
  checkedGit(root, process.cwd(), ["add", "-A"]);
  checkedGit(root, process.cwd(), ["commit", "-qm", message]);
}
