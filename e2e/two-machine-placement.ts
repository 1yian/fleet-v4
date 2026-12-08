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
const fixture = createGitFixture();
const runtime = await createFleetInstance({fleetHome:join(fixture.root,'fleet'),startScheduler:false,beforeStart:inst=>installFauxE2eProviders(inst.router.models,{scenario:(prompt, calls) => !calls && prompt.includes('Placement smoke') ? fauxAssistantMessage([fauxToolCall('bash',{command:'test "$FLEET_WORKER_SANDBOX" = 1 && test -f startup.ok && hostname > ran.on && fleet-worker report --status stopped --summary "Placement smoke ran inside the worker sandbox"'})],{stopReason:'toolUse'}) : undefined})});
const server = startFleetHttpServer(runtime,{host:bind,port:0});
const local = runtime.configStore.getLocalHost();
const peer = {...local,id:'smoke-peer',sshTarget:target,fleetHome:`~/.fleet-placement-smoke-${randomUUID()}`};
try {
  runtime.configStore.update({host:bind,port:server.port});
  const path = join(fixture.root,'source'); mkdirSync(path); fixture.init(path);
  writeFileSync(join(path,'README'),'Placement smoke'); fixture.git(path,'add','README'); fixture.git(path,'commit','-qm','Smoke fixture');
  const {repo} = await runtime.addOrCloneRepo({id:'smoke',source:path,startupScript:'touch startup.ok'});
  runtime.configStore.upsertHost(peer);
  const probe = await runtime.bootstrapHostById(peer.id);
  if (!probe.reachable || !probe.shimsInstalled || !probe.tools.sandboxTool) throw Error(`Remote worker not ready: ${probe.error || 'check shims and sandbox tool'}`);
  for (const host of [local,peer]) {
    runtime.configStore.update({hosts:[local,peer].map(h=>({...h,enabled:h.id===host.id}))});
    const dispatched = await runtime.dispatchCard({mate:'firstmate',project:repo.id,title:'Placement smoke',body:'Record the hostname from the worker.'});
    await runtime.runWorkerCard(runtime.cards.claimCard(dispatched.id)!);
    const card = runtime.cards.get(dispatched.id)!;
    if (card.host!==host.id || !card.worktreePath) throw Error(`Placement failed for ${host.id}`);
    const proof = await runOnHost(host,'test "$(cat ran.on)" = "$(hostname)" && hostname && git branch --show-current',{cwd:card.worktreePath});
    if (!proof.ok || !runtime.cards.listEntries(card.id).some(e=>e.text.includes('Placement smoke ran inside the worker sandbox'))) throw Error(`Missing execution or report from ${card.id} on ${host.id}`);
    console.log(`${card.id} ${host.id} ${card.worktreePath}: ${proof.stdout.trim()}`);
  }
} finally {
  server.stop(true); await runtime.stop(); runtime.cards.close();
  await runOnHost(peer,`rm -rf ${resolveRemotePathExpr(peer.fleetHome)}`); fixture.close();
}
