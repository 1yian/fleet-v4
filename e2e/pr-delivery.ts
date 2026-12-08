import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFleetInstance } from "../src/cli.ts";
import { ReviewWorkerTools } from "../src/harness/reviewWorker.ts";
import { createPrivateWorktree } from "../src/runner/privateRefs.ts";
import { createGitFixture } from "../test-support/gitFixture.ts";

export async function verifyPullRebase() {
  for (const scenario of ["dirty", "behind", "delta", "merge-race"] as const) {
    const fixture = createGitFixture();
    const { root, git } = fixture;
    const path = join(root, "managed");
    const origin = join(root, "origin");
    const upstream = join(root, "upstream");
    const worktreePath = join(root, "pr-rebase");
    const privateRefs = scenario === "behind" && process.platform === "linux" && !!Bun.which("bwrap");
    const branchName = "fleet/pr-rebase";
    const url = "https://github.com/example/fixture/pull/1";
    const oldPath = process.env.PATH;
    const runtime = await createFleetInstance({ fleetHome: join(root, "fleet"), startScheduler: false });
    const harness = runtime["harness"];
    const commitFile = (cwd: string, file: string, text: string) => {
      writeFileSync(join(cwd, file), text);
      git(cwd, "add", file);
      git(cwd, "commit", "-qm", text.trim());
    };
    try {
      mkdirSync(path);
      fixture.init(path);
      const middle = "same\n".repeat(10);
      const shared = (top: string, bottom: string) => `${top}\n${middle}${bottom}\n`;
      commitFile(path, "shared", shared("base", "base tail"));
      git(path, "clone", "--bare", ".", origin);
      fixture.clone(origin, upstream);
      git(path, "remote", "add", "origin", origin);
      if (privateRefs) await createPrivateWorktree(path, worktreePath, branchName, "refs/heads/main");
      else fixture.worktree(path, worktreePath, branchName);
      commitFile(worktreePath, "shared", shared("builder", "base tail"));
      const original = git(worktreePath, "rev-parse", "HEAD");
      writeFileSync(join(root, "gh"), `#!/bin/sh
set -eu
cd "$(dirname "$0")"
ref=refs/heads/${branchName}
remote() { git --git-dir=origin "$@"; }
case "$*" in
  "auth status") ;;
  "repo view "*) echo example/fixture ;;
  "pr --repo example/fixture list "*) test ! -f pr || printf '%s\\n' ${url} ;;
  "pr --repo example/fixture create "*) test ! -f pr; printf '%s\\n' ${url} > pr; echo ${url} ;;
  "pr --repo example/fixture edit ${url} --body "*) remote rev-parse "$ref" > updated-head ;;
  "pr view ${url} --json "*)
    case ",$5," in *,mergeable,*) ;; *) exit 1 ;; esac
    state=$(cat state)
    ci=$(cat ci)
    mergeable=MERGEABLE
    merge_state=CLEAN
    if test "$state" = OPEN && ! remote merge-base --is-ancestor main "$ref"; then
      case ${scenario} in
        dirty) merge_state=DIRTY ;;
        behind|delta) merge_state=BEHIND ;;
        merge-race) if test -f raced; then mergeable=CONFLICTING; fi ;;
      esac
    fi
    review=
    if test -f review-required; then merge_state=BLOCKED; review=REVIEW_REQUIRED; fi
    printf '{"headRefName":"${branchName}","baseRefName":"main","isCrossRepository":false,"headRefOid":"%s","state":"%s","mergeable":"%s","mergeStateStatus":"%s","reviewDecision":"%s","statusCheckRollup":[{"state":"%s","context":"build"}]}\\n' "$(remote rev-parse "$ref")" "$state" "$mergeable" "$merge_state" "$review" "$ci" ;;
  "pr merge ${url} --squash --match-head-commit "*)
    test "$6" = "$(remote rev-parse "$ref")"
    if ! remote merge-base --is-ancestor main "$ref"; then touch raced; exit 1; fi
    base=$(remote rev-parse main)
    squash=$(remote commit-tree "$6^{tree}" -p "$base" -m 'GitHub squash')
    remote update-ref refs/heads/main "$squash" "$base"
    printf '%s\\n' MERGED > state ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
      process.env.PATH = `${root}:${oldPath}`;
      const state = join(root, "state");
      const ci = join(root, "ci");
      writeFileSync(state, "OPEN\n");
      writeFileSync(ci, "PENDING\n");
      const repo = runtime.configStore.upsertRepo({
        id: "pr-rebase", name: "PR rebase", source: path, path,
        hostId: runtime.configStore.getLocalHost().id, baseBranch: "main", delivery: "pr", mergeMethod: "squash", mergePolicy: "auto",
        rigor: "standard", review_reviewer_per_round: "same", maxReviewRounds: 3, sandbox: false, cowPaths: [], startupScript: "",
      });
      const tools = new ReviewWorkerTools(s => s);
      const reviewBases: string[] = [];
      const reviewer = { id: 42, configure: async () => {}, submit: async () => ({ wait: async () => {
        const assignment = tools.assignments.get("42")!;
        reviewBases.push(assignment.base);
        const head = git(worktreePath, "rev-parse", "HEAD");
        const result = await tools.execute("42", ["verdict", JSON.stringify({ head, code: "clear", risk: "low", note: "Fixture review cleared", findings: [] })]);
        assert.equal(result.exitCode, 0, result.stdout);
        return { status: "done" };
      } }) };
      Object.assign(runtime, { reviewTools: tools, harness: { createConversation: async () => reviewer, conversation: async () => reviewer } });
      Object.assign(runtime.router, { resolveReviewer: async () => ({ provider: "test", modelId: "reviewer", thinkingLevel: "low", tier: "default", family: "other" }) });
      const card = runtime.cards.create({ mate: "firstmate", title: "Update shared", body: "Apply builder change", project: repo.id });
      runtime.cards.updateExecution(card.id, { branchName, worktreePath });
      const mate = runtime.mintAxiToken({ role: "mate", mateId: "firstmate" });
      const merge = () => runtime.executeAxi(mate, ["merge", card.id]);
      const report = async () => {
        const claimed = runtime.cards.claimCard(card.id)!;
        const worker = runtime.mintAxiToken({ role: "worker", mateId: "firstmate", cardId: card.id, convId: "pr-builder", epoch: claimed.epoch });
        const head = git(worktreePath, "rev-parse", "HEAD");
        git(worktreePath, "diff", "--check", "HEAD^", "HEAD");
        const result = await runtime.executeAxi(worker, ["report", "--status", "done", "--summary", "Committed builder change", "--commit", head, "--checks", "git diff --check HEAD^ HEAD=pass"]);
        assert.equal(result.exitCode, 0, result.stdout);
      };
      await report();
      const initial = await merge();
      assert.equal(runtime.cards.get(card.id)?.prUrl, url, initial.stdout);
      assert.equal(runtime.cards.get(card.id)?.holder, "merge-queue", initial.stdout);
      assert.equal(readFileSync(state, "utf8").trim(), "OPEN");
      assert.equal(git(origin, "rev-parse", branchName), original);

      if (scenario === "behind") {
        const required = join(root, "review-required");
        writeFileSync(required, "");
        writeFileSync(ci, "SUCCESS\n");
        const blocked = await runtime["drainQueue"](repo);
        assert.match(blocked.message, /required GitHub approval/u);
        assert.equal(readFileSync(state, "utf8").trim(), "OPEN");
        rmSync(required);
      }
      const conflict = scenario === "dirty" || scenario === "merge-race";
      if (conflict) commitFile(upstream, "shared", shared("upstream", "base tail"));
      else if (scenario === "delta") commitFile(upstream, "shared", shared("base", "upstream tail"));
      else commitFile(upstream, "upstream-only", "upstream\n");
      git(upstream, "push", "origin", "main");
      const advanced = git(origin, "rev-parse", "main");
      writeFileSync(ci, "SUCCESS\n");
      const landing = await runtime["drainQueue"](repo);
      if (conflict) {
        assert.match(landing.message, /GitHub PR conflicts with main.*Rebase conflicts: shared.*Builder queued for rebase/u);
        assert.equal(runtime.cards.get(card.id)?.holder, "worker");
        assert.equal(git(origin, "rev-parse", branchName), original);
        assert.equal(git(worktreePath, "status", "--porcelain"), "");
        assert.throws(() => git(worktreePath, "rebase", advanced));
        assert.equal(git(worktreePath, "diff", "--name-only", "--diff-filter=U"), "shared");
        writeFileSync(join(worktreePath, "shared"), shared("upstream\nbuilder", "base tail"));
        git(worktreePath, "add", "shared");
        git(worktreePath, "-c", "core.editor=true", "rebase", "--continue");
        await report();
        const updated = await merge();
        assert.equal(runtime.cards.get(card.id)?.holder, "merge-queue", updated.stdout);
      }
      const rebased = git(origin, "rev-parse", branchName);
      assert.notEqual(rebased, original);
      assert.equal(git(origin, "rev-parse", `${rebased}^`), advanced);
      if (scenario === "behind") assert.equal(reviewBases.length, 1);
      else assert.equal(reviewBases.at(-1), advanced);
      assert.equal(readFileSync(join(root, "updated-head"), "utf8").trim(), rebased);
      assert.equal(runtime.cards.get(card.id)?.prUrl, url);
      assert.equal(runtime.cards.get(card.id)?.verify?.pull?.head, rebased);
      assert.equal(runtime.cards.get(card.id)?.verify?.pull?.waitingForApproval, false);
      await runtime["drainQueue"](repo);
      assert.equal(runtime.cards.get(card.id)?.state, "done");
      assert.equal(runtime.cards.get(card.id)?.verify?.pull?.state, "merged");
      assert.equal(readFileSync(state, "utf8").trim(), "MERGED");
      assert.equal(git(origin, "show", "main:shared"), shared(conflict ? "upstream\nbuilder" : "builder", scenario === "delta" ? "upstream tail" : "base tail").trim());
      const merged = git(origin, "rev-parse", "main");
      assert.equal(git(path, "rev-parse", "main"), merged);
      assert.equal(runtime.configStore.getRepo(repo.id)?.lastSync?.state, `integrated origin ${merged}`);
      if (scenario === "behind") assert.equal(git(origin, "show", "main:upstream-only"), "upstream");
      console.log(`PASS: PR ${scenario}${privateRefs ? " with private refs" : ""} rebased and merged on the same PR with both changes intact.`);
    } finally {
      Object.assign(runtime, { harness });
      await runtime.stop();
      runtime.cards.close();
      process.env.PATH = oldPath;
      fixture.close();
    }
  }
}

if (import.meta.main) await verifyPullRebase();
