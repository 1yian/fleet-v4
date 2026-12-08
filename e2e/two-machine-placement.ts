import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { createFleetInstance } from '../src/cli.ts';
import { startFleetHttpServer } from '../src/server/http.ts';
import { runOnHost, resolveRemotePathExpr } from '../src/runner/hosts.ts';
import { createGitFixture } from '../test-support/gitFixture.ts';
import { installFauxE2eProviders } from './fauxModels.ts';

const [target, bind] = process.argv.slice(2);
if (!target || !bind) throw Error('Usage: bun e2e/two-machine-placement.ts p620 <maverick-tailnet-ip>');
const summary = 'Placement smoke ran inside the worker sandbox';
const fixture = createGitFixture();
const runtime = await createFleetInstance({
  fleetHome: join(fixture.root, 'fleet'), startScheduler: false, peerDiscovery: false, pollIntervalMs: 2_147_483_647,
  beforeStart: inst => installFauxE2eProviders(inst.router.models, { scenario: (prompt, calls) => !calls && prompt.includes('Placement smoke')
    ? fauxAssistantMessage([fauxToolCall('bash', { command: `set -ex; test "$FLEET_WORKER_SANDBOX" = 1; test -f startup.ok; hostname > ran.on; fleet-worker report --status stopped --summary "${summary}"` })], { stopReason: 'toolUse' })
    : undefined }),
});
const server = startFleetHttpServer(runtime, { host: bind, port: 0 });
const local = runtime.configStore.getLocalHost();
const peer = { ...local, id: 'smoke-peer', sshTarget: target, fleetHome: `~/.fleet-placement-smoke-${randomUUID()}` };
try {
  runtime.configStore.update({ host: bind, port: server.port });
  await runtime.start();
  const path = join(fixture.root, 'source'); mkdirSync(path); fixture.init(path);
  writeFileSync(join(path, 'README'), 'Placement smoke'); fixture.git(path, 'add', 'README'); fixture.git(path, 'commit', '-qm', 'Smoke fixture');
  const { repo } = await runtime.addOrCloneRepo({ id: 'smoke', source: path, startupScript: 'touch startup.ok' });
  runtime.configStore.upsertHost(peer);
  const failures: string[] = [];
  for (const host of [local, peer]) {
    const label = host.sshTarget || host.id;
    let id: string | undefined;
    let proof: Awaited<ReturnType<typeof runOnHost>> | undefined;
    try {
      runtime.configStore.update({ hosts: [local, peer].map(h => ({ ...h, enabled: h.id === host.id })) });
      if (host.sshTarget) {
        const probe = await runtime.bootstrapHostById(host.id);
        if (!probe.reachable || !probe.shimsInstalled || !probe.tools.sandboxTool) throw Error(`Remote worker not ready: ${JSON.stringify(probe)}`);
      }
      const dispatched = await runtime.dispatchCard({ mate: 'firstmate', project: repo.id, title: 'Placement smoke', body: 'Record the hostname from the worker.' });
      id = dispatched.id;
      await runtime.runWorkerCard(runtime.cards.claimCard(id)!);
      const card = runtime.cards.get(id)!;
      if (card.host !== host.id || !card.worktreePath) throw Error(`Expected ${host.id} worktree, got ${card.host}:${card.worktreePath}`);
      proof = await runOnHost(host, 'set -ex; actual=$(cat ran.on); expected=$(hostname); test "$actual" = "$expected"; hostname; git branch --show-current', { cwd: card.worktreePath });
      const reported = runtime.cards.listEntries(id).some(e => e.kind === 'report' && e.by === `worker:${id}` && e.text === summary);
      if (!proof.ok || !reported) throw Error(`Execution proof ok=${proof.ok}, worker report found=${reported}`);
      console.log(`${id} ${label} ${card.worktreePath}: ${proof.stdout.trim()}`);
    } catch (error) {
      failures.push(label);
      const transcript = id && await runtime.olderWorkerTrace(id, Number.MAX_SAFE_INTEGER).catch(String);
      console.error(`${label} ${id || '(no card)'}: ${error}`, JSON.stringify({
        transcript: transcript ?? null, entries: id ? runtime.cards.listEntries(id) : [], runOnHost: proof ?? null,
      }, null, 2));
    }
  }
  if (failures.length) throw Error(`Placement smoke failed on ${failures.join(', ')}`);
} finally {
  server.stop(true); await runtime.stop(); runtime.cards.close();
  await runOnHost(peer, `rm -rf ${resolveRemotePathExpr(peer.fleetHome)}`); fixture.close();
}
