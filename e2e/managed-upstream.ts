import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFleetInstance } from "../src/cli.ts";
import { assertWorktreeRepo, prepareProjectReview } from "../src/runner/review.ts";
import { fetchOriginBase, initializeReplica } from "../src/runner/worktree.ts";
import { createGitFixture } from "../test-support/gitFixture.ts";
import { installReviewFixture } from "../test-support/reviewFixture.ts";

const fixture = createGitFixture(), { git } = fixture;
const upstream = join(fixture.root, "upstream"), mirror = join(fixture.root, "mirror"), replica = join(fixture.root, "replica"), cache = join(fixture.root, "cache");
const tools = join(fixture.root, "tools"), review = join(fixture.root, "review-fixture");
installReviewFixture(tools);
process.env.PATH = `${tools}:${process.env.PATH}`;
process.env.HOME = fixture.root;
const fleet = await createFleetInstance({ fleetHome: join(fixture.root, "fleet"), peerDiscovery: () => [], startScheduler: false });
try {
  mkdirSync(upstream); fixture.init(upstream);
  writeFileSync(join(upstream, "sidebar"), "old"); git(upstream, "add", "."); git(upstream, "commit", "-qm", "original sidebar");
  fixture.clone(upstream, mirror);
  const { repo } = await fleet.addOrCloneRepo({ id: "dashboard", source: upstream });
  const { repo: legacy } = await fleet.addOrCloneRepo({ id: "legacy", source: upstream });
  const live = repo.path, host = fleet.configStore.getLocalHost(), original = git(upstream, "rev-parse", "HEAD");
  const gate = git(live, "remote", "get-url", "no-mistakes");
  assert.ok(gate.startsWith(`${review}/`));
  assert.equal(git(upstream, "remote"), "");
  assert.equal(readFileSync(join(review, "running"), "utf8"), "start\n");
  git(live, "update-ref", "refs/remotes/no-mistakes/keep", "HEAD"); git(live, "config", "remote.no-mistakes.tagOpt", "--no-tags");
  git(live, "remote", "set-url", "--push", "no-mistakes", "ssh://elsewhere.invalid/old-gate");
  await Promise.all([fleet.bootstrapHostById(host.id), fleet.bootstrapHostById(host.id)]);
  assert.equal(git(live, "remote", "get-url", "--push", "no-mistakes"), gate);
  assert.equal(git(live, "remote"), "no-mistakes\norigin");
  assert.equal(readFileSync(join(gate, "registered"), "utf8"), "init\n");
  assert.equal(git(live, "rev-parse", "refs/remotes/no-mistakes/keep"), original);
  assert.equal(git(live, "config", "remote.no-mistakes.tagOpt"), "--no-tags");
  console.log("PASS: Concurrent setup preserved a registered gate and replaced a stale push URL without reinitializing or losing other remote state.");
  rmSync(join(gate, "hooks", "post-receive"));
  await fleet.bootstrapHostById(host.id);
  assert.ok(existsSync(join(gate, "hooks", "post-receive")));
  assert.equal(git(live, "remote", "get-url", "no-mistakes"), gate);
  assert.equal(git(live, "rev-parse", "refs/remotes/no-mistakes/keep"), original);
  console.log("PASS: A missing gate hook is repaired in place while the matching remote and its state survive.");
  git(live, "remote", "add", "fleet-held-no-mistakes", "ssh://operator.invalid/own"); git(live, "config", "remote.fleet-held-no-mistakes.tagOpt", "--no-tags"); git(live, "update-ref", "refs/remotes/fleet-held-no-mistakes/mine", "HEAD");
  rmSync(join(gate, "registered"));
  git(live, "remote", "set-url", "no-mistakes", "ssh://elsewhere.invalid/other");
  await fleet.bootstrapHostById(host.id);
  assert.equal(git(live, "remote"), "fleet-held-no-mistakes\nno-mistakes\norigin");
  assert.equal(git(live, "remote", "get-url", "no-mistakes"), gate);
  assert.equal(git(live, "remote", "get-url", "fleet-held-no-mistakes"), "ssh://operator.invalid/own");
  assert.equal(git(live, "rev-parse", "refs/remotes/fleet-held-no-mistakes/mine"), original);
  assert.equal(git(live, "config", "remote.fleet-held-no-mistakes.tagOpt"), "--no-tags");
  assert.equal(git(live, "config", "remote.no-mistakes.tagOpt"), "--no-tags");
  assert.equal(git(live, "rev-parse", "refs/remotes/no-mistakes/keep"), original);
  console.log("PASS: A lost registration with a foreign remote URL is repaired without touching unrelated remotes, refs or settings.");
  const gitDir = git(live, "rev-parse", "--absolute-git-dir"), savedUrls = join(gitDir, "fleet-no-mistakes-urls");
  const origin1 = "ssh://operator.invalid/orig", origin2 = "ssh://operator.invalid/orig2", push = "ssh://operator.invalid/orig-push";
  const urls = (key: string) => git(live, "config", "--get-all", `remote.no-mistakes.${key}`);
  writeFileSync(join(review, "init-fails"), "");
  rmSync(join(gate, "registered"));
  git(live, "config", "remote.no-mistakes.url", origin1); git(live, "config", "--add", "remote.no-mistakes.url", origin2); git(live, "config", "remote.no-mistakes.pushurl", push);
  await fleet.bootstrapHostById(host.id);
  assert.equal(urls("url"), `${origin1}\n${origin2}`); assert.equal(urls("pushurl"), push);
  assert.equal(existsSync(savedUrls), false);
  const interrupted = (apply: () => void) => { writeFileSync(savedUrls, `url ${origin1}\nurl ${origin2}\npush ${push}\n`); apply(); };
  interrupted(() => git(live, "config", "--unset-all", "remote.no-mistakes.url"));
  await fleet.bootstrapHostById(host.id);
  assert.equal(urls("url"), `${origin1}\n${origin2}`); assert.equal(urls("pushurl"), push);
  assert.equal(existsSync(savedUrls), false);
  interrupted(() => { git(live, "config", "--unset-all", "remote.no-mistakes.url"); git(live, "config", "--unset-all", "remote.no-mistakes.pushurl"); git(live, "config", "remote.no-mistakes.url", origin1); });
  await fleet.bootstrapHostById(host.id);
  assert.equal(urls("url"), `${origin1}\n${origin2}`); assert.equal(urls("pushurl"), push);
  assert.equal(existsSync(savedUrls), false);
  mkdirSync(`${savedUrls}.tmp`);
  await fleet.bootstrapHostById(host.id);
  assert.equal(urls("url"), `${origin1}\n${origin2}`); assert.equal(urls("pushurl"), push);
  rmSync(`${savedUrls}.tmp`, { recursive: true });
  const lockPath = join(gitDir, "fleet-review.lock"), lockHeld = () => Bun.spawnSync(["perl", "-MFcntl=:flock", "-e", 'open(F, ">>", $ARGV[0]) or exit 2; exit(flock(F, LOCK_EX | LOCK_NB) ? 0 : 1)', lockPath]).exitCode === 1;
  const cleared = () => { try { git(live, "config", "--get-all", "remote.no-mistakes.url"); return false; } catch { return true; } };
  writeFileSync(join(review, "init-kill"), "");
  await fleet.bootstrapHostById(host.id);
  for (let i = 0; i < 100 && !existsSync(join(review, "init-ready")); i++) await Bun.sleep(50);
  assert.equal(existsSync(join(review, "init-ready")), true);
  assert.equal(existsSync(savedUrls), true);
  assert.equal(statSync(savedUrls).mode & 0o777, 0o600);
  assert.equal(lockHeld(), true, "The repair lock was released while the interrupted init was still running");
  assert.equal(cleared(), true);
  rmSync(join(review, "init-kill"));
  let recovered = false;
  const recovery = fleet.bootstrapHostById(host.id).finally(() => { recovered = true; });
  await Bun.sleep(1000);
  assert.equal(recovered, false, "Recovery ran while the interrupted init was still writing");
  assert.equal(existsSync(savedUrls), true);
  assert.equal(cleared(), true);
  writeFileSync(join(review, "init-release"), "");
  await recovery;
  assert.equal(existsSync(join(review, "late-writes")), true);
  assert.equal(urls("url"), `${origin1}\n${origin2}`); assert.equal(urls("pushurl"), push);
  assert.equal(existsSync(savedUrls), false);
  assert.equal(lockHeld(), false);
  rmSync(join(review, "init-ready")); rmSync(join(review, "init-release"));
  rmSync(join(review, "init-fails"));
  await fleet.bootstrapHostById(host.id);
  assert.equal(git(live, "remote", "get-url", "no-mistakes"), gate);
  assert.equal(git(live, "remote", "get-url", "--push", "no-mistakes"), gate);
  assert.equal(existsSync(savedUrls), false);
  rmSync(join(gate, "hooks", "post-receive"));
  git(live, "config", "--replace-all", "remote.no-mistakes.url", origin1); git(live, "config", "remote.no-mistakes.pushurl", push);
  writeFileSync(join(review, "init-fails"), "");
  await fleet.bootstrapHostById(host.id);
  assert.equal(urls("url"), origin1); assert.equal(urls("pushurl"), push);
  assert.equal(existsSync(savedUrls), false);
  rmSync(join(review, "init-fails"));
  await fleet.bootstrapHostById(host.id);
  assert.equal(git(live, "remote", "get-url", "no-mistakes"), gate);
  console.log("PASS: Remote URL lists are journaled privately before any change, survive failed, interrupted and unwritable-journal registration, and are replaced once registration succeeds.");
  const worktree = join(fixture.root, "card-worktree");
  fixture.worktree(live, worktree, "card-branch");
  git(live, "tag", "card-branch");
  await prepareProjectReview(host, live, { path: worktree, branch: "card-branch" });
  git(worktree, "switch", "-q", "-c", "other-branch");
  await assert.rejects(prepareProjectReview(host, live, { path: worktree, branch: "card-branch" }), /not on its card branch/);
  console.log("PASS: A retained worktree must be on its card branch before it is reviewed.");
  const other = join(fixture.root, "other"), foreign = join(fixture.root, "foreign-worktree");
  mkdirSync(other); fixture.init(other); git(other, "commit", "--allow-empty", "-qm", "initial");
  fixture.worktree(other, foreign, "card-branch");
  await assert.rejects(prepareProjectReview(host, live, { path: foreign, branch: "card-branch" }), /different repository/);
  await assertWorktreeRepo(host, worktree, live);
  await assert.rejects(assertWorktreeRepo(host, foreign, live), /different repository/);
  console.log("PASS: A retained worktree from another repository is rejected even on a same-named branch.");
  git(live, "config", "--replace-all", "remote.no-mistakes.url", origin1);
  const holder = Bun.spawn(["perl", "-MFcntl=:flock", "-e", 'open(F, ">>", $ARGV[0]) or die; flock(F, LOCK_EX) or die; $| = 1; print "held\\n"; <STDIN>', lockPath], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  let finished = false, pending: Promise<{ error?: string }> | undefined;
  try {
    await holder.stdout.getReader().read();
    pending = fleet.bootstrapHostById(host.id).finally(() => { finished = true; });
    await Bun.sleep(1500);
    assert.equal(finished, false, "Repair finished while another process held the checkout lock");
    assert.equal(git(live, "remote", "get-url", "no-mistakes"), origin1);
    holder.stdin.end();
    const waited = await pending;
    assert.ok(!waited.error, waited.error);
    assert.equal(git(live, "remote", "get-url", "no-mistakes"), gate);
  } finally {
    holder.stdin.end();
    await holder.exited;
    await pending?.catch(() => {});
  }
  console.log("PASS: Repair cannot touch a conflicting URL while another process holds the checkout lock, and proceeds after release.");
  fixture.clone(live, replica);
  git(replica, "remote", "set-url", "--push", "origin", legacy.path);
  git(legacy.path, "config", "receive.denyCurrentBranch", "ignore");
  git(live, "config", "receive.denyCurrentBranch", "ignore");
  git(upstream, "switch", "-c", "publisher"); git(mirror, "switch", "-c", "publisher"); git(replica, "switch", "-c", "feature");
  writeFileSync(join(replica, "sidebar"), "pinned"); git(replica, "commit", "-qam", "pin sidebar");
  const landed = git(replica, "rev-parse", "HEAD");
  git(replica, "push", "origin", "HEAD:main");
  const assertStale = () => {
    assert.equal(git(legacy.path, "rev-parse", "HEAD"), landed);
    assert.equal(git(legacy.path, "show", ":sidebar"), "old");
    assert.equal(readFileSync(join(legacy.path, "sidebar"), "utf8"), "old");
  };
  assertStale();
  console.log("Reproduced: legacy push advanced main but left the index and sidebar behind.");

  await fleet.start();
  git(replica, "remote", "set-url", "--push", "origin", live);
  assert.throws(() => git(replica, "push", "origin", "HEAD:main"), /checked out/iu);
  git(live, "config", "--add", "remote.origin.url", mirror);
  git(live, "config", "--add", "remote.origin.pushurl", upstream);
  git(live, "config", "--add", "remote.origin.pushurl", mirror);
  const canonical = { host, path: live };
  await Promise.all([replica, cache, cache, replica].map(path => initializeReplica({ host, path }, canonical)));
  for (const path of [replica, cache]) {
    assert.deepEqual(git(path, "remote", "get-url", "--all", "origin").split("\n"), [upstream, mirror]);
    assert.deepEqual(git(path, "remote", "get-url", "--push", "--all", "origin").split("\n"), [upstream, mirror]);
  }
  git(replica, "push", "origin", "HEAD:main");
  assert.equal(git(upstream, "rev-parse", "main"), landed); assert.equal(git(mirror, "rev-parse", "main"), landed);
  assert.equal(git(live, "rev-parse", "HEAD"), original);
  assert.equal(readFileSync(join(live, "sidebar"), "utf8"), "old");
  assert.equal(git(live, "status", "--porcelain"), "");

  assert.deepEqual(await fetchOriginBase(legacy, host, true), { ok: false, reason: `Managed checkout on ${host.id} is dirty; left unchanged.` });
  assertStale();
  assert.deepEqual(await fetchOriginBase(repo, host, true), { ok: true });
  assert.equal(git(live, "rev-parse", "HEAD"), landed);
  assert.equal(readFileSync(join(live, "sidebar"), "utf8"), "pinned");
  assert.equal(git(live, "status", "--porcelain"), "");

  const fetchUrl = "https://reader@example.invalid/source?branch=main#docs", pushUrl = "example::publish";
  git(live, "config", "--replace-all", "remote.origin.url", fetchUrl);
  git(live, "config", "--replace-all", "remote.origin.pushurl", pushUrl);
  git(live, "config", "url.https://mirror.invalid/.insteadOf", "https://reader@example.invalid/");
  const bin = join(fixture.root, "bin"), previousPath = process.env["PATH"] ?? "";
  mkdirSync(bin);
  writeFileSync(join(bin, "ssh"), `#!/bin/sh
while [ "$1" = "-o" ]; do shift 2; done
shift 2
case "$1" in
  *pushurl*) printf 'Cannot enter canonical checkout\\n' >&2; exit 1 ;;
esac
exec /bin/sh -c "$1"
`, { mode: 0o755 });
  process.env["PATH"] = `${bin}:${previousPath}`;
  try {
    const remoteCanonical = { ...canonical, host: { ...host, sshTarget: "canonical.test" } };
    await assert.rejects(initializeReplica({ host, path: cache }, remoteCanonical), /Cannot read canonical origin configuration/u);
  } finally { process.env["PATH"] = previousPath; }
  assert.deepEqual(git(cache, "remote", "get-url", "--all", "origin").split("\n"), [upstream, mirror]);
  assert.deepEqual(git(cache, "remote", "get-url", "--push", "--all", "origin").split("\n"), [upstream, mirror]);
  await initializeReplica({ host, path: cache }, canonical);
  assert.equal(git(cache, "config", "--local", "--get-all", "remote.origin.url"), fetchUrl);
  assert.equal(git(cache, "config", "--local", "--get-all", "remote.origin.pushurl"), pushUrl);
  git(live, "config", "--unset-all", "remote.origin.pushurl");
  await initializeReplica({ host, path: cache }, canonical);
  assert.equal(git(cache, "remote", "get-url", "--push", "--all", "origin"), fetchUrl);
  assert.equal(git(cache, "config", "--local", "--name-only", "--list").split("\n").includes("remote.origin.pushurl"), false);
  git(replica, "fetch", "origin", "main");
  assert.equal(git(replica, "rev-parse", "origin/main"), landed);
  git(live, "remote", "remove", "origin");
  const freshReplica = join(fixture.root, "fresh-replica");
  for (const path of [replica, freshReplica]) {
    await assert.rejects(initializeReplica({ host, path }, canonical), /has no origin remote/u);
  }
  assert.equal(existsSync(freshReplica), false);
  assert.deepEqual(git(replica, "remote", "get-url", "--all", "origin").split("\n"), [upstream, mirror]);
  assert.deepEqual(git(replica, "remote", "get-url", "--push", "--all", "origin").split("\n"), [upstream, mirror]);
  assert.equal(git(replica, "rev-parse", "origin/main"), landed);
  console.log("PASS: Fleet protects managed checkouts, copies configured origin URLs verbatim, and preserves replicas on failed canonical origin reads.");
} finally {
  await fleet.stop(); fleet.cards.close();
  if (existsSync(join(review, "init-ready"))) {
    writeFileSync(join(review, "init-release"), "");
    for (let i = 0; i < 60 && !existsSync(join(review, "late-writes")); i++) await Bun.sleep(100);
  }
  fixture.close();
}
