// Run in a disposable HOME with git identity configured (see evidence/remote-sync.txt).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFleetInstance } from '../src/cli.ts';
import { RepoConfigSchema } from '../src/config/schema.ts';
import { provisionWorktree } from '../src/runner/worktree.ts';

const root = mkdtempSync(join(tmpdir(), 'fleet-remote-sync-'));
const rt = await createFleetInstance({fleetHome: root, startScheduler: false, peerDiscovery: () => []});
function git(dir: string, ...args: string[]) {
  const argv = ['git', '-C', dir, ...args];
  const p = Bun.spawnSync(argv);
  console.log(`$ ${argv.map(a => /\s/.test(a) ? JSON.stringify(a) : a).join(' ')}\n${p.stdout}${p.stderr}exit=${p.exitCode}`);
  assert.equal(p.exitCode, 0);
  return p.stdout.toString().trim();
}
function commit(dir: string, file: string, content: string) {
  writeFileSync(join(dir, file), content + '\n');
  git(dir, 'add', file); git(dir, 'commit', '-qm', content);
  return git(dir, 'rev-parse', 'HEAD');
}
function fixture(id: string, publishToOrigin = false) {
  const origin = join(root, id + '.git'), writer = join(root, id + '-writer');
  const path = rt.configStore.managedRepoPath(id);
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, writer);
  commit(writer, 'shared', 'initial'); git(writer, 'push', 'origin', 'main');
  git(root, 'clone', '-q', origin, path);
  const repo = rt.configStore.upsertRepo(RepoConfigSchema.parse({id, name:id, path, publishToOrigin, cowPaths:[]}));
  assert(rt.configStore.isManagedRepo(repo));
  return {repo, origin, writer};
}
async function divergence(conflict: boolean) {
  const {repo, writer, origin} = fixture(conflict ? 'conflict' : 'clean');
  const local = commit(repo.path, 'shared', 'local');
  const incoming = commit(writer, conflict ? 'shared' : 'other', 'incoming');
  git(writer, 'push', 'origin', 'main');
  const checkout = () => [git(repo.path, 'symbolic-ref', 'HEAD'), git(repo.path, 'rev-parse', 'HEAD'),
    git(repo.path, 'status', '--porcelain'), readFileSync(join(repo.path, 'shared'), 'utf8')];
  const before = checkout();
  await rt['observeUpstream'](repo);
  const queue = () => rt.cards.mergeQueue.list(repo.id);
  console.log('before drain:', queue());
  assert.equal(queue()[0]?.head, incoming);
  await rt['drainQueue'](repo);
  if (!conflict) {
    assert.equal(git(repo.path, 'show', '-s', '--format=%P', 'main'), `${local} ${incoming}`);
    assert.deepEqual(queue(), []);
  } else {
    await rt['observeUpstream'](repo); await rt['drainQueue'](repo);
    const after = checkout();
    console.log('checkout before/after:', before, after, 'queue:', queue());
    assert.deepEqual(before, after);
    assert.deepEqual(queue().map(i => [i.kind, i.phase, i.head]), [['upstream','blocked',incoming]]);
    const state = rt.configStore.getRepo(repo.id)?.lastSync?.state;
    const issue = (await rt.runDiagnostics()).issues.find(i => i.id === `repo-sync-${repo.id}`);
    console.log('lastSync:', state); console.log('setup issue:', issue);
    assert(state?.startsWith('STUCK:') && state.includes(local) && state.includes(incoming));
    assert.equal(issue?.detail, state);
    const events = rt.cards.recentEvents().filter(e => e.type === 'merge_queue.blocked');
    const wake = rt.cards.nextWakeBatch('firstmate');
    console.log('blocked events:', events.length, 'firstmate wake:', wake);
    assert.equal(events.length, 1); assert.equal(wake?.notes.length, 1);
    assert(wake.notes[0]?.includes(local) && wake.notes[0].includes(incoming));
  }
  assert.equal(git(origin, 'rev-parse', 'main'), incoming);
}
async function publication(enabled: boolean) {
  const {repo, origin, writer} = fixture(enabled ? 'publish' : 'local-only', enabled);
  for (const race of enabled ? [false, true] : [false]) {
    const card = rt.cards.create({project:repo.id, mate:'firstmate', title:'Land', body:'Change'});
    const wt = await provisionWorktree({cardId:card.id, repo, workspacesDir:rt.configStore.workspacesDir,
      secretStore:rt.secretStore, scrubber:rt.scrubber});
    const head = commit(wt.worktreePath, card.id, 'worker ' + card.id);
    rt.cards.updateExecution(card.id, {branchName:wt.branchName, worktreePath:wt.worktreePath,
      verify:{status:'passed', reviewRounds:0, updatedAt:Date.now(), verifiedHead:head}});
    rt.cards.mergeQueue.admit({project:repo.id, kind:'card', id:card.id, phase:'ready', head, approval:null}, () => rt.cards.parkForLanding(card.id));
    console.log('publishToOrigin:', repo.publishToOrigin, 'queued:', rt.cards.mergeQueue.list(repo.id));
    if (race) {
      git(writer, 'pull', '--ff-only', 'origin', 'main');
      commit(writer, 'other', 'remote advanced'); git(writer, 'push', 'origin', 'main');
    }
    const before = git(origin, 'rev-parse', 'main');
    const trace = join(root, card.id + '.trace');
    process.env.GIT_TRACE2_EVENT = trace;
    const result = await rt['drainQueue'](repo, card.id);
    delete process.env.GIT_TRACE2_EVENT;
    const records = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const pushes = records.filter(r => r.event === 'cmd_name' && r.name === 'push');
    assert.equal(pushes.length, enabled ? 1 : 0);
    console.log('git push invocations:', pushes.length);
    for (const push of pushes) {
      const command = records.find(r => r.sid === push.sid && r.event === 'start').argv;
      const code = records.find(r => r.sid === push.sid && r.event === 'exit').code;
      console.log(`$ ${command.join(' ')}\nexit=${code}`);
      assert.deepEqual(command.slice(command.indexOf('push')), ['push','origin','refs/heads/main:refs/heads/main']);
      assert.equal(code, race ? 1 : 0);
    }
    console.log('drain:', result);
    assert.equal(git(repo.path, 'rev-parse', 'main'), head);
    assert.equal(git(origin, 'rev-parse', 'main'), enabled && !race ? head : before);
    const landed = rt.cards.get(card.id)!;
    console.log('card:', landed.id, 'state:', landed.state, 'holder:', landed.holder, 'mate:', landed.mate);
    assert.equal(result.status, race ? 'failed' : 'merged');
    assert.equal(landed.state, race ? 'held' : 'done');
    if (race) assert.equal(landed.holder, landed.mate);
  }
}
try {
  await divergence(false); await divergence(true);
  await publication(true); await publication(false);
} finally {
  rt.cards.close(); rmSync(root, {recursive:true, force:true});
}
