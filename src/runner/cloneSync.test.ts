import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RepoConfigSchema, type RepoConfig } from '../config/schema.ts';
import { SecretStore } from '../security/secretStore.ts';
import { SecretScrubber } from '../security/secretScrubber.ts';
import { createFleetInstance } from '../cli.ts';
import { provisionWorktree } from './worktree.ts';

let root: string, origin: string, upstream: string, repo: RepoConfig;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-C', cwd, ...args], {encoding:'utf8'}).trim();
const commit = (cwd: string, label: string) => { git(cwd, 'commit', '-qm', label, '--allow-empty'); return git(cwd, 'rev-parse', 'HEAD'); };
const advance = () => { const tip = commit(upstream, 'upstream'); git(upstream, 'push', '-q', 'origin', 'main'); return tip; };
function start(cardId: string) {
  const secretStore = new SecretStore(root);
  return provisionWorktree({cardId, repo, workspacesDir: join(root, 'workers'), secretStore, scrubber: new SecretScrubber(secretStore)});
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fleet-sync-'));
  origin = join(root, 'origin.git'); upstream = join(root, 'upstream');
  git(root, 'init', '-qb', 'main', upstream);
  commit(upstream, 'initial');
  git(root, 'clone', '-q', '--bare', upstream, origin);
  git(upstream, 'remote', 'add', 'origin', origin);
  const path = join(root, 'managed'); git(root, 'clone', '-q', origin, path);
  repo = RepoConfigSchema.parse({id: 'fixture', name: 'Fixture', path, cowPaths: []});
});
afterEach(() => rmSync(root, {recursive:true, force:true}));

test('worker provisions from the local base when origin is unreachable', async () => {
  const rt = await createFleetInstance({fleetHome: join(root, 'state'), startScheduler: false});
  try {
    // Stop after provisioning, without starting a model conversation.
    repo = rt.configStore.upsertRepo({...repo, startupScript: 'exit 1'});
    git(repo.path, 'remote', 'set-url', 'origin', join(root, 'missing-origin'));
    const base = git(repo.path, 'rev-parse', 'main');
    const card = rt.cards.create({project: repo.id, mate: 'firstmate', title: 'Offline worker', body: 'Change'});
    await rt.runWorkerCard(rt.cards.claimCard(card.id)!);
    const worker = rt.cards.get(card.id)!;
    expect(worker.branchName).toBe(`fleet/${card.id}`);
    expect(git(worker.worktreePath!, 'rev-parse', 'HEAD')).toBe(base);
    expect(rt.configStore.getRepo(repo.id)?.lastSync?.state).toContain('STUCK:');
    expect(rt.cards.mergeQueue.list(repo.id)).toEqual([]);
  } finally { rt.cards.close(); }
}, 30_000);

test('reprovisioning a missing worktree retains its existing branch tip', async () => {
  const worker = await start('resume');
  const head = commit(worker.worktreePath, 'worker checkpoint');
  rmSync(worker.worktreePath, {recursive: true});
  const restored = await start('resume');
  expect(git(restored.worktreePath, 'rev-parse', 'HEAD')).toBe(head);
}, 30_000);

test('worker starts at the managed base until the queued origin tip lands', async () => {
  const rt = await createFleetInstance({fleetHome: join(root, 'state'), startScheduler: false});
  try {
    repo = rt.configStore.upsertRepo(repo);
    const old = git(repo.path, 'rev-parse', 'main');
    const remote = advance();
    await rt['observeUpstream'](repo);
    await rt['observeUpstream'](repo);
    expect(rt.cards.mergeQueue.list(repo.id).map(i => i.head)).toEqual([remote]);
    expect(git((await start('before')).worktreePath, 'rev-parse', 'HEAD')).toBe(old);
    await rt['drainQueue'](repo);
    expect(git((await start('after')).worktreePath, 'rev-parse', 'HEAD')).toBe(remote);
  } finally { rt.cards.close(); }
}, 30_000);

test.each([false, true])('only the queue integrates divergence (conflict=%p)', async conflict => {
  const rt = await createFleetInstance({fleetHome: join(root, 'state'), startScheduler: false});
  try {
    repo = rt.configStore.upsertRepo(repo);
    writeFileSync(join(repo.path, 'local'), 'landed'); git(repo.path, 'add', 'local');
    const local = commit(repo.path, 'landed');
    const file = conflict ? 'local' : 'remote';
    writeFileSync(join(upstream, file), 'incoming'); git(upstream, 'add', file);
    const remote = advance();

    await rt['observeUpstream'](repo);
    expect(rt.cards.mergeQueue.list(repo.id).map(i => i.head)).toEqual([remote]);
    expect(git((await start('worker')).worktreePath, 'rev-parse', 'HEAD')).toBe(local);
    expect(git(repo.path, 'rev-parse', 'main')).toBe(local);
    await rt['drainQueue'](repo);
    if (!conflict) {
      expect(git(repo.path, 'show', '-s', '--format=%P', 'main')).toBe(local + ' ' + remote);
      expect(rt.cards.mergeQueue.list(repo.id)).toEqual([]);
    } else {
      await rt['observeUpstream'](repo);
      expect(rt.cards.mergeQueue.list(repo.id)[0]?.phase).toBe('blocked');
      const state = rt.configStore.getRepo(repo.id)?.lastSync?.state;
      expect(state).toContain('STUCK:'); expect(state).toContain(local); expect(state).toContain(remote);
      expect(rt.cards.nextWakeBatch('firstmate')?.notes.join(' ')).toContain(local);
      expect(git(repo.path, 'rev-parse', 'main')).toBe(local);
      expect(git(repo.path, 'status', '--porcelain')).toBe('');
    }
  } finally { rt.cards.close(); }
}, 30_000);

test.each(['local only', 'publish', 'origin advanced'])('queue landing: %s', async scenario => {
  const publishToOrigin = scenario !== 'local only';
  const rt = await createFleetInstance({fleetHome: join(root, 'state'), startScheduler: false});
  try {
    repo = rt.configStore.upsertRepo({...repo, publishToOrigin});
    const old = git(origin, 'rev-parse', 'main');
    const card = rt.cards.create({project:repo.id, mate:'firstmate', title:'Land', body:'Change'});
    const wt = await start(card.id);
    const head = commit(wt.worktreePath, 'verified');
    rt.cards.updateExecution(card.id, {branchName:wt.branchName, worktreePath:wt.worktreePath,
      verify:{status:'passed', reviewRounds:0, updatedAt:Date.now(), verifiedHead:head}});
    rt.cards.mergeQueue.admit({project:repo.id, kind:'card', id:card.id, phase:'ready', head, approval:null}, () => rt.cards.parkForLanding(card.id));
    const remote = scenario === 'origin advanced' ? advance() : old;
    const result = await rt['drainQueue'](repo, card.id);
    expect(git(repo.path, 'rev-parse', 'main')).toBe(head);
    if (remote !== old) {
      expect(result.status).toBe('failed');
      expect(result.message).toContain('Landed locally');
      expect(git(origin, 'rev-parse', 'main')).toBe(remote);
      expect(rt.cards.get(card.id)?.state).toBe('held');
    } else {
      expect(result.status).toBe('merged');
      expect(git(origin, 'rev-parse', 'main')).toBe(publishToOrigin ? head : old);
    }
  } finally { rt.cards.close(); }
}, 30_000);
