import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFleetInstance } from "../src/cli.ts";
import { fetchOriginBase, initializeReplica } from "../src/runner/worktree.ts";
import { createGitFixture } from "../test-support/gitFixture.ts";

const fixture = createGitFixture(), upstream = join(fixture.root, "upstream"), replica = join(fixture.root, "replica");
const fleet = await createFleetInstance({ fleetHome: join(fixture.root, "fleet"), peerDiscovery: () => [], startScheduler: false });
try {
  mkdirSync(upstream); fixture.init(upstream);
  writeFileSync(join(upstream, "sidebar"), "old"); fixture.git(upstream, "add", "."); fixture.git(upstream, "commit", "-qm", "original sidebar");
  const { repo } = await fleet.addOrCloneRepo({ id: "dashboard", source: upstream });
  const live = repo.path, host = fleet.configStore.getLocalHost(), original = fixture.git(live, "rev-parse", "HEAD");
  fixture.clone(live, replica); fixture.git(replica, "remote", "set-url", "--push", "origin", live);
  fixture.git(live, "config", "--unset", "core.bare"); fixture.git(live, "config", "--unset", "receive.denyCurrentBranch");
  fixture.git(upstream, "switch", "-c", "publisher"); fixture.git(replica, "switch", "-c", "feature");
  writeFileSync(join(replica, "sidebar"), "pinned"); fixture.git(replica, "commit", "-qam", "pin sidebar");
  const landed = fixture.git(replica, "rev-parse", "HEAD");
  fixture.git(replica, "fetch", ".", "feature");
  const before = Bun.spawnSync(["git", "-C", replica, "push", "origin", "FETCH_HEAD:main"]);
  if (before.exitCode === 0) {
    assert.equal(fixture.git(live, "rev-parse", "HEAD"), landed); assert.equal(readFileSync(join(live, "sidebar"), "utf8"), "old");
    console.log("Reproduced: worker push advanced live main without updating sidebar."); fixture.git(live, "reset", "--hard", original);
  }
  await fleet.start();
  assert.throws(() => fixture.git(replica, "push", "origin", "FETCH_HEAD:main"), /checked out/iu);
  await initializeReplica({ host, path: replica }, { host, path: live });
  assert.equal(fixture.git(replica, "remote", "get-url", "origin"), upstream); assert.equal(fixture.git(replica, "remote", "get-url", "--push", "origin"), upstream);
  fixture.git(replica, "push", "origin", "FETCH_HEAD:main");
  assert.equal(fixture.git(upstream, "rev-parse", "main"), landed); assert.equal(fixture.git(live, "rev-parse", "HEAD"), original);
  assert.equal(readFileSync(join(live, "sidebar"), "utf8"), "old"); assert.equal(fixture.git(live, "status", "--porcelain"), "");
  assert.deepEqual(await fetchOriginBase(repo, host), { ok: true });
  assert.equal(fixture.git(live, "rev-parse", "HEAD"), landed); assert.equal(readFileSync(join(live, "sidebar"), "utf8"), "pinned"); assert.equal(fixture.git(live, "status", "--porcelain"), "");
  console.log(`PASS: legacy origin repaired; push rejected by live checkout; worker landed ${landed.slice(0, 7)} upstream; Fleet fast-forwarded files and index cleanly.`);
} finally { await fleet.stop(); fleet.cards.close(); fixture.close(); }
