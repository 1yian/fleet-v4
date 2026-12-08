import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CardStore } from "../board/store.ts";
import type { HostConfig, RepoConfig } from "../config/schema.ts";
import { resolveRemotePathExpr, runOnHost, shellQuote } from "./hosts.ts";
import { seedCowPathsScript } from "./worktree.ts";

const supervisor = readFileSync(new URL("./projectCheck.pl", import.meta.url), "utf8");

export async function runProjectCheck(opts: {
  cards: CardStore; cardId: string; repo: RepoConfig; host: HostConfig; sourceHost: HostConfig; worktree: string; head: string;
  rule: NonNullable<RepoConfig["hostChecks"]>[number]; env: Record<string, string>; evidenceDir: string; scrub: (s: string) => string; current: () => boolean;
}) {
  const { cards, cardId, repo, host, head, rule } = opts;
  const command = rule.command;
  const by = "system:host-check";
  const key = createHash("sha256").update(JSON.stringify([cardId, head, command, host.id])).digest("hex");
  const dir = resolveRemotePathExpr(join(host.fleetHome, "host-checks", key));
  const source = host.id === opts.sourceHost.id ? resolveRemotePathExpr(opts.worktree) : shellQuote(`${opts.sourceHost.sshTarget ?? opts.sourceHost.id}:${opts.worktree}`);
  const script = [
    "rm -rf checkout",
    `git clone -q --no-checkout -- ${source} checkout`,
    `git -C checkout checkout -q --detach ${shellQuote(head)}`,
    seedCowPathsScript(repo, '"$PWD/checkout"', host.id === opts.sourceHost.id ? opts.worktree : undefined, host.id === (repo.cloneHostId ?? repo.hostId)),
    "cd checkout",
    'export FLEET_WORKTREE="$PWD"',
    `/bin/sh -ec ${shellQuote(repo.startupScript)}`,
    `if [ -f package.json ] && [ ! -d node_modules ]; then
  echo 'Host check: no local node_modules after setup; installing project dependencies'
  if [ -f bun.lock ] || [ -f bun.lockb ]; then bun install --frozen-lockfile
  elif [ -f pnpm-lock.yaml ]; then pnpm install --frozen-lockfile
  elif [ -f yarn.lock ]; then yarn install --frozen-lockfile
  elif [ -f package-lock.json ] || [ -f npm-shrinkwrap.json ]; then npm ci
  else npm install; fi
fi`,
    `exec /bin/sh -ec ${shellQuote(command)}`,
  ].join("\n");
  let phase = cards.listEntries(cardId).findLast(e => e.by === by && e.meta?.key === key)?.meta?.phase;
  const status = (next: string) => {
    if (phase === next) return;
    phase = next;
    cards.addEntry(cardId, { by, kind: "status", text: `Host check ${next} on ${host.id}: ${command}`, meta: { phase, key, head, command } });
  };
  status("queued");
  while (opts.current()) {
    const poll = await runOnHost(host, `umask 077; mkdir -p ${dir} && cd ${dir} && exec perl -e ${shellQuote(supervisor)} ${host.heavyCommandSlots} ${(rule.timeoutMinutes ?? 60) * 60} ${shellQuote(script)}`, { env: { ...opts.env, FLEET_REPO_ID: repo.id } });
    if (!opts.current()) return;
    if (!poll.ok) throw Error(`Cannot run host check on ${host.id}: ${opts.scrub(poll.stderr)}`);
    const state = poll.stdout.trim();
    if (state === "queued" || state === "running") {
      status(state);
      await Bun.sleep(1000);
      continue;
    }
    if (!/^\d+ \d+ \d+$/u.test(state)) throw Error(`Invalid host check result from ${host.id}`);
    const [exitCode, startedAt, durationMs] = state.split(" ").map(Number) as [number, number, number];
    const log = await runOnHost(host, `cat ${dir}/log`);
    if (!opts.current()) return;
    if (!log.ok) throw Error(`Cannot retrieve host check log from ${host.id}`);
    const text = opts.scrub(log.stdout);
    const id = randomUUID();
    mkdirSync(join(opts.evidenceDir, cardId), { recursive: true, mode: 0o700 });
    writeFileSync(join(opts.evidenceDir, cardId, id), text, { mode: 0o600 });
    const result = exitCode === 0 ? "pass" : "fail";
    const summary = `${command}: ${result} on ${host.id} (exit ${exitCode}, ${durationMs} ms)${exitCode ? `\n${text.slice(-2000)}` : ""}`;
    cards.addEntry(cardId, { by, kind: "evidence", text: summary, meta: { kind: "checks", head, command, host: host.id, result, exitCode, startedAt, durationMs, files: [{ id, name: "host-check.log", mime: "text/plain" }] } });
    await runOnHost(host, `rm -rf ${dir}`);
    return;
  }
}
