import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HostConfig } from '../config/schema.ts';
import { resolveRemotePathExpr, runOnHost, shellQuote } from './hosts.ts';

type Location = {host:HostConfig; path:string};

export async function transferBranch(from:Location, to:Location, branch:string, destination = branch) {
  const url = (l:Location) => l.host.sshTarget ? `${l.host.sshTarget}:${l.path.replace(/^~\//u,'')}` : l.path;
  const src = `refs/heads/${branch}`, dst = `refs/heads/${destination}`;
  const git = async (command:string) => {
    const r = await runOnHost(undefined, `GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND='ssh -oBatchMode=yes -oConnectTimeout=8' git ${command}`, {timeoutMs:180000});
    if (!r.ok) throw Error(`Managed branch transfer failed (${branch}): ${r.stderr.trim()}`);
  };
  if (!to.host.sshTarget) return git(`-C ${resolveRemotePathExpr(to.path)} fetch --no-tags ${shellQuote(url(from))} ${shellQuote(`+${src}:${dst}`)}`);
  if (!from.host.sshTarget) return git(`-C ${resolveRemotePathExpr(from.path)} push ${shellQuote(url(to))} ${shellQuote(`+${src}:${dst}`)}`);
  const relay = mkdtempSync(join(tmpdir(),'fleet-ref-'));
  try {
    await git(`init -q --bare ${shellQuote(relay)}`);
    await git(`-C ${shellQuote(relay)} fetch --no-tags ${shellQuote(url(from))} ${shellQuote(`${src}:${dst}`)}`);
    await git(`-C ${shellQuote(relay)} push ${shellQuote(url(to))} ${shellQuote(`+${dst}:${dst}`)}`);
  } finally { rmSync(relay,{recursive:true,force:true}); }
}

export async function initializeReplica(to: Location, origin: Location) {
  const source = `${origin.host.sshTarget || origin.host.id}:${origin.path.replace(/^~\//u, "")}`;
  const r = await runOnHost(to.host, `set -e; p=${resolveRemotePathExpr(to.path)}; test -d "$p/.git" || git init -q -b fleet-cache "$p"; git -C "$p" remote get-url origin >/dev/null 2>&1 || git -C "$p" remote add origin ${shellQuote(source)}`);
  if (!r.ok) throw Error(`Cannot initialize managed clone on ${to.host.id}: ${r.stderr}`);
}
