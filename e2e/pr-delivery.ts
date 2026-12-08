import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFleetInstance } from "../src/cli.ts";
import { ReviewWorkerTools } from "../src/harness/reviewWorker.ts";
import { createPrivateWorktree } from "../src/runner/privateRefs.ts";
import { createGitFixture } from "../test-support/gitFixture.ts";
import { PullDelivery } from "../src/runner/pullDelivery.ts";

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
    printf '{"headRefName":"${branchName}","baseRefName":"main","baseRefOid":"%s","isCrossRepository":false,"headRefOid":"%s","state":"%s","mergeable":"%s","mergeStateStatus":"%s","reviewDecision":"","statusCheckRollup":[{"state":"%s","context":"build"}]}\\n' "$(remote rev-parse main)" "$(remote rev-parse "$ref")" "$state" "$mergeable" "$merge_state" "$ci" ;;
  "pr checks ${url} --required --json name,bucket,link") echo '[{"name":"build","bucket":"pending","link":"${url}/checks"}]' ;;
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
      const hostCommand = `git rev-parse HEAD >> '${root}/checked-heads' && test "$(git rev-parse HEAD)" = "$(git --git-dir='${origin}' rev-parse ${branchName})" && grep -qx upstream shared`;
      const repo = runtime.configStore.upsertRepo({
        hostChecks: [{ command: hostCommand }], id: "pr-rebase", name: "PR rebase", source: path, path,
        hostId: runtime.configStore.getLocalHost().id, baseBranch: "main", delivery: "pr", mergeMethod: "squash", mergePolicy: "auto",
        rigor: "standard", review_reviewer_per_round: "same", maxReviewRounds: 3, sandbox: false, cowPaths: [], startupScript: "",
      });
      const tools = new ReviewWorkerTools(s => s);
      const reviewBases: string[] = [];
      const reviewer = { id: 42, configure: async () => {}, submit: async () => ({ wait: async () => {
        const assignment = tools.assignments.get("42")!;
        reviewBases.push(assignment.base);
        if (scenario === "merge-race" && assignment.head !== original) {
          assert.equal(assignment.previous, original);
          assert.equal(assignment.previousBase, git(origin, "rev-parse", `${original}^`));
          const delta = await tools.execute("42", ["read", "range-diff", "shared"]);
          assert.equal(delta.exitCode, 0, delta.stdout);
          assert.match(delta.stdout, /builder/u);
        }
        const head = git(worktreePath, "rev-parse", "HEAD");
        const result = await tools.execute("42", ["verdict", JSON.stringify({ head, code: "clear", risk: "low", note: "Fixture review cleared", findings: [] })]);
        assert.equal(result.exitCode, 0, result.stdout);
        return { status: "done" };
      } }) };
      Object.assign(runtime, { reviewTools: tools, harness: { createConversation: async () => reviewer, conversation: async (id: number) => id === 42 ? reviewer : id === 17 && scenario === "dirty" ? { id } : undefined } });
      Object.assign(runtime.router, { resolveReviewer: async () => ({ provider: "test", modelId: "reviewer", thinkingLevel: "low", tier: "default", family: "other" }) });
      const card = runtime.cards.create({ mate: "firstmate", title: "Update shared", body: "Apply builder change", project: repo.id });
      runtime.cards.updateExecution(card.id, { branchName, worktreePath, conversationId: "17" });
      const mate = runtime.mintAxiToken({ role: "mate", mateId: "firstmate" });
      const merge = () => runtime.executeAxi(mate, ["merge", card.id]);
      const commands = ["git diff --check HEAD^ HEAD", "git status --porcelain"];
      const attachPass = async (command: string) => {
        assert.equal(git(worktreePath, ...command.split(" ").slice(1)), "");
        const attached = await runtime.executeAxi(mate, ["evidence", card.id, "--kind", "checks", "--command", command, "--result", "pass", "--summary", "Host check exited zero"]);
        assert.equal(attached.exitCode, 0, attached.stdout);
      };
      const report = async (needsHost = false) => {
        const claimed = runtime.cards.claimCard(card.id)!;
        const worker = runtime.mintAxiToken({ role: "worker", mateId: "firstmate", cardId: card.id, convId: claimed.conversationId ?? "pr-builder", epoch: claimed.epoch });
        const head = git(worktreePath, "rev-parse", "HEAD");
        for (const command of commands) assert.equal(git(worktreePath, ...command.split(" ").slice(1)), "");
        const result = await runtime.executeAxi(worker, ["report", "--status", "done", "--summary", "Committed builder change", "--commit", head, "--checks", [...commands.map(command => `${command}=pass`), ...(needsHost ? [`${hostCommand}=blocked`] : [])].join("; ")]);
        assert.equal(result.exitCode, 0, result.stdout);
      };
      await report();
      const initial = await merge();
      assert.equal(runtime.cards.get(card.id)?.prUrl, url, initial.stdout);
      assert.equal(runtime.cards.get(card.id)?.holder, "firstmate", initial.stdout);
      assert.match(initial.stdout, /GitHub CI is still pending/u);
      assert.equal(readFileSync(state, "utf8").trim(), "OPEN");
      assert.equal(git(origin, "rev-parse", branchName), original);
      const conflict = scenario === "dirty" || scenario === "merge-race";
      if (conflict) commitFile(upstream, "shared", shared("upstream", "base tail"));
      else if (scenario === "delta") commitFile(upstream, "shared", shared("base", "upstream tail"));
      else commitFile(upstream, "upstream-only", "upstream\n");
      git(upstream, "push", "origin", "main");
      const advanced = git(origin, "rev-parse", "main");
      writeFileSync(ci, "SUCCESS\n");
      await runtime["pollPulls"](repo);
      const landing = await runtime["drainQueue"](repo, card.id);
      if (conflict) {
        assert.match(landing.message, /GitHub PR conflicts with main.*Rebase conflicts: shared/u);
        assert.deepEqual(runtime.cards.mergeQueue.list(repo.id), []);
        const routed = runtime.cards.get(card.id)!;
        if (scenario === "dirty") {
          assert.equal(routed.state, "queued");
          assert.equal(routed.holder, "worker");
          assert.equal(routed.conversationId, "17");
          assert.equal(routed.worktreePath, worktreePath);
          assert.equal(routed.branchName, branchName);
          await report(true);
          assert.match((await merge()).stdout, /Host check failed/u);
          assert.equal(readFileSync(join(root, "checked-heads"), "utf8").trim(), original);
        } else {
          assert.equal(routed.state, "held");
          assert.equal(routed.holder, "firstmate");
          assert.ok(runtime.cards.nextWakeBatch("firstmate")?.notes.some(note => note.includes(url) && note.includes("Rebase conflicts: shared")));
        }
        assert.equal(git(origin, "rev-parse", branchName), original);
        assert.equal(git(worktreePath, "status", "--porcelain"), "");
        if (scenario === "merge-race") {
          commitFile(worktreePath, "unrelated", "same base\n");
          for (const command of commands) await attachPass(command);
          assert.match((await merge()).stdout, /Reported commit .* does not match current HEAD/u);
          git(worktreePath, "reset", "--keep", original);
        }
        assert.throws(() => git(worktreePath, "rebase", advanced));
        assert.equal(git(worktreePath, "diff", "--name-only", "--diff-filter=U"), "shared");
        writeFileSync(join(worktreePath, "shared"), shared("upstream\nbuilder", "base tail"));
        git(worktreePath, "add", "shared");
        git(worktreePath, "-c", "core.editor=true", "rebase", "--continue");
        if (scenario === "dirty") await report(true);
        else {
          for (const command of commands) {
            assert.match((await merge()).stdout, /Reported commit .* does not match current HEAD/u);
            await attachPass(command);
          }
        }
        const updated = await merge();
        assert.equal(runtime.cards.get(card.id)?.state, "done", updated.stdout);
      }
      const rebased = runtime.cards.get(card.id)?.verify?.pull?.head;
      assert.ok(rebased);
      assert.notEqual(rebased, original);
      if (scenario === "dirty") {
        assert.deepEqual(readFileSync(join(root, "checked-heads"), "utf8").trim().split("\n"), [original, rebased]);
        assert.equal(runtime.cards.listEntries(card.id).filter(e => e.by === "system:landing-rebase").length, 1);
      }
      if (scenario === "merge-race") assert.ok(runtime.cards.listEntries(card.id).some(e => e.by === "mate:firstmate" && e.meta?.rebasedFrom === original && e.meta.head === rebased));
      assert.equal(git(origin, "rev-parse", `${rebased}^`), advanced);
      if (scenario === "behind") assert.equal(reviewBases.length, 1);
      else assert.equal(reviewBases.at(-1), advanced);
      assert.equal(readFileSync(join(root, "updated-head"), "utf8").trim(), rebased);
      assert.equal(runtime.cards.get(card.id)?.prUrl, url);
      assert.equal(runtime.cards.get(card.id)?.verify?.pull?.head, rebased);
      assert.equal(runtime.cards.get(card.id)?.verify?.pull?.hold, undefined);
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

export async function verifyPullBlockers() {
  const protect = "GraphQL: Required conversation resolution is not satisfied (mergePullRequest)";
  const refusal = "GraphQL: Repository rules require a signed commit (mergePullRequest)";
  const cases = [
    { name: "review required", review: "REVIEW_REQUIRED", state: "BLOCKED", ci: "SUCCESS", error: "", reason: "This PR needs your approval on GitHub." },
    { name: "changes requested", review: "CHANGES_REQUESTED", state: "CLEAN", ci: "SUCCESS", error: "", reason: "GitHub requested changes. This PR needs your approval after the changes are addressed." },
    { name: "required CI failure", review: "", state: "BLOCKED", ci: "FAILURE", error: "", reason: "Required GitHub checks failed: build (https://github.com/example/fixture/actions/runs/9), lint (https://github.com/example/fixture/actions/runs/10). Fix them on the same branch and report the checks." },
    { name: "blocked", review: "", state: "BLOCKED", ci: "SUCCESS", error: protect, reason: protect },
    { name: "merge refused", review: "", state: "CLEAN", ci: "SUCCESS", error: refusal, reason: refusal },
    { name: "CI timeout", review: "", state: "BLOCKED", ci: "PENDING", error: "", reason: "GitHub CI is still pending. Wait timed out; Fleet will retry when the PR state changes." },
    { name: "rebase conflict", review: "", state: "DIRTY", ci: "SUCCESS", error: "", reason: "GitHub PR conflicts with main. Rebase conflicts: change-1" },
  ];
  for (const scenario of cases) {
    const fixture = createGitFixture();
    const { root, git } = fixture;
    const path = join(root, "managed");
    const origin = join(root, "origin");
    const url = "https://github.com/example/fixture/pull";
    const oldPath = process.env.PATH;
    const runtime = await createFleetInstance({ fleetHome: join(root, "fleet"), startScheduler: false });
    try {
      mkdirSync(path);
      fixture.init(path);
      writeFileSync(join(path, "change-1"), "base\n");
      git(path, "add", "change-1");
      git(path, "commit", "-qm", "Initial commit");
      git(path, "clone", "--bare", ".", origin);
      git(path, "remote", "add", "origin", origin);
      writeFileSync(join(root, "gh"), `#!/bin/sh
set -eu
cd "$(dirname "$0")"
remote() { git --git-dir=origin "$@"; }
case "$*" in
  "auth status") ;;
  "repo view "*) echo example/fixture ;;
  "pr --repo example/fixture list "*) ;;
  "pr --repo example/fixture create "*) echo "${url}/$(basename "$8")" ;;
  "pr --repo example/fixture edit "*) ;;
  "pr view ${url}/"*)
    id=$(basename "$3")
    head=$(remote rev-parse "refs/heads/fleet/$id")
    merge_state=$(cat "$id.merge")
    if test "$merge_state" = BEHIND && remote merge-base --is-ancestor main "$head"; then merge_state=CLEAN; fi
    printf '{"headRefName":"fleet/%s","baseRefName":"main","baseRefOid":"%s","isCrossRepository":false,"headRefOid":"%s","state":"%s","mergeable":"MERGEABLE","mergeStateStatus":"%s","reviewDecision":"%s","statusCheckRollup":[{"state":"%s","context":"build"}]}\\n' "$id" "$(remote rev-parse main)" "$head" "$(cat "$id.state")" "$merge_state" "$(cat "$id.review")" "$(cat "$id.ci")" ;;
  "pr checks ${url}/"*" --required --json name,bucket,link")
    id=$(basename "$3")
    case "$(cat "$id.ci"):$id" in
      FAILURE:1) echo '[{"name":"build","bucket":"fail","link":"https://github.com/example/fixture/actions/runs/9"},{"name":"lint","bucket":"fail","link":"https://github.com/example/fixture/actions/runs/10"}]' ;;
      PENDING:1) echo '[{"name":"build","bucket":"pending","link":"https://github.com/example/fixture/actions/runs/9"}]' ;;
      *) echo "no required checks reported on the 'fleet/$id' branch" >&2; exit 1 ;;
    esac ;;
  "pr merge ${url}/"*" --squash --match-head-commit "*)
    id=$(basename "$3")
    test "$6" = "$(remote rev-parse "refs/heads/fleet/$id")"
    if test -s "$id.error"; then cat "$id.error" >&2; exit 1; fi
    case "$(cat "$id.merge")" in
      CLEAN) ;;
      BEHIND) remote merge-base --is-ancestor main "$6" ;;
      *) exit 1 ;;
    esac
    test -z "$(cat "$id.review")"
    base=$(remote rev-parse main)
    tree=$(remote merge-tree --write-tree "$base" "$6")
    squash=$(remote commit-tree "$tree" -p "$base" -m 'GitHub squash')
    remote update-ref refs/heads/main "$squash" "$base"
    printf '%s\\n' MERGED > "$id.state" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
      process.env.PATH = `${root}:${oldPath}`;
      const host = runtime.configStore.getLocalHost();
      const repo = runtime.configStore.upsertRepo({
        id: "pr-blockers", name: "PR blockers", source: path, path, hostId: host.id, baseBranch: "main",
        delivery: "pr", mergeMethod: "squash", mergePolicy: "auto", rigor: "standard", review_reviewer_per_round: "same",
        maxReviewRounds: 3, sandbox: false, cowPaths: [], startupScript: "",
      });
      const write = (id: number, status: Record<string, string>) => {
        for (const [field, value] of Object.entries(status)) writeFileSync(join(root, `${id}.${field}`), value);
      };
      write(1, { state: "OPEN", review: scenario.review, merge: scenario.state, ci: scenario.ci, error: scenario.error });
      write(2, { state: "OPEN", review: "", merge: "CLEAN", ci: "FAILURE", error: "" });
      const publish = async (id: number) => {
        const worktreePath = join(root, `builder-${id}`);
        const branchName = `fleet/${id}`;
        fixture.worktree(path, worktreePath, branchName);
        const name = `change-${id}`;
        writeFileSync(join(worktreePath, name), `${name}\n`);
        git(worktreePath, "add", name);
        git(worktreePath, "commit", "-qm", name);
        const head = git(worktreePath, "rev-parse", "HEAD");
        const card = runtime.cards.create({ mate: "firstmate", title: name, body: name, project: repo.id });
        const pull = await new PullDelivery(repo, host, branchName).publish(head, card, name);
        assert.equal(pull.url, `${url}/${id}`);
        runtime.cards.updateExecution(card.id, { branchName, worktreePath, prUrl: pull.url, verify: { status: "passed", reviewRounds: 1, verifiedHead: head, pull, updatedAt: Date.now() } });
        runtime.cards.mergeQueue.admit({ project: repo.id, kind: "card", id: card.id, head, approval: null, phase: "ready" }, () => runtime.cards.parkForLanding(card.id));
        return card.id;
      };
      const first = await publish(1);
      const follower = await publish(2);
      let conflictingBase: string | undefined;
      if (scenario.state === "DIRTY") {
        writeFileSync(join(path, "change-1"), "upstream\n");
        git(path, "commit", "-qam", "Conflicting upstream change");
        git(path, "push", "origin", "main");
        conflictingBase = git(path, "rev-parse", "HEAD");
      }
      const wakes = () => runtime.cards.recentEvents(200).filter(event => event.type === "pr.blocked" && event.cardId === first);
      const landing = await runtime["drainQueue"](repo, first);
      assert.equal(readFileSync(join(root, "2.state"), "utf8").trim(), "MERGED", "Follower must merge in the same drain, despite its optional failed check");
      assert.equal(runtime.cards.get(follower)?.state, "done");
      assert.equal(readFileSync(join(root, "1.state"), "utf8").trim(), "OPEN");
      assert.deepEqual(runtime.cards.mergeQueue.list(repo.id), []);
      assert.equal(landing.message, scenario.ci === "PENDING" ? "GitHub CI is still pending." : scenario.reason);
      assert.equal(runtime.cards.get(first)?.state, scenario.ci === "FAILURE" ? "queued" : "held");
      assert.equal(runtime.cards.get(first)?.holder, scenario.review ? "captain" : scenario.ci === "FAILURE" ? "worker" : "firstmate");
      if (scenario.review) {
        const inbox = runtime.cards.listInbox().find(card => card.id === first);
        assert.equal(inbox?.prUrl, `${url}/1`);
        assert.equal(inbox?.verify?.landingMessage, scenario.reason);
      } else assert.deepEqual(runtime.cards.listInbox(), []);
      let pollingRepo = repo;
      if (scenario.ci === "PENDING") {
        assert.equal(wakes().length, 0);
        pollingRepo = runtime.configStore.upsertRepo({ ...repo, prCiTimeoutMs: 1 });
        await runtime["pollPulls"](pollingRepo);
      }
      assert.equal(runtime.cards.get(first)?.verify?.landingMessage, scenario.reason);
      if (scenario.ci === "FAILURE") {
        assert.equal(wakes().length, 0, "Self-healing CI fix queued to builder must not wake First Mate");
      } else {
        const batch = runtime.cards.nextWakeBatch("firstmate");
        assert.ok(batch?.notes.some(note => note.startsWith(`${first} ${url}/1: ${scenario.reason.split(". ")[0]}`)));
        assert.equal(wakes().length, 1);
        assert.equal(wakes()[0]?.payload.reason, scenario.reason);
      }
      if (!conflictingBase) {
        await runtime["pollPulls"](pollingRepo);
        assert.deepEqual(runtime.cards.mergeQueue.list(repo.id), []);
        assert.equal(wakes().length, scenario.ci === "FAILURE" ? 0 : 1, "Same GitHub state must not send another alert");
      }
      if (scenario.ci === "FAILURE") {
        const builder = runtime.cards.claimCard(first);
        assert.equal(builder?.holder, "worker");
        assert.ok(runtime.cards.listEntries(first).some(entry => entry.by === "system:review-fix" && entry.text === scenario.reason));
      } else {
        if (conflictingBase) {
          git(path, "revert", "--no-edit", conflictingBase);
          git(path, "push", "origin", "main");
        }
        write(1, { review: "", merge: conflictingBase ? "BEHIND" : scenario.error === refusal ? "UNSTABLE" : "CLEAN", ci: "SUCCESS", error: "" });
        await runtime["pollPulls"](repo);
        assert.deepEqual(runtime.cards.mergeQueue.list(repo.id).map(item => item.id), [first]);
        if (scenario.error === refusal) write(1, { merge: "CLEAN" });
        await runtime["drainQueue"](repo);
        assert.equal(runtime.cards.get(first)?.state, "done");
        assert.deepEqual(runtime.cards.listInbox(), []);
        assert.equal(git(origin, "show", "main:change-1"), "change-1");
      }
      assert.equal(git(origin, "show", "main:change-2"), "change-2");
      console.log(`PASS: GitHub ${scenario.name} releases the queue with the expected board alert.`);
    } finally {
      await runtime.stop();
      runtime.cards.close();
      process.env.PATH = oldPath;
      fixture.close();
    }
  }
}

if (import.meta.main) {
  await verifyPullBlockers();
  await verifyPullRebase();
}
