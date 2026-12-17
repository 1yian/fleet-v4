import { unwatchFile, watchFile } from "node:fs";
import { join } from "node:path";
import bundledDeploy from "../../docs/fleet-v4-maverick-deploy.json";
import type { DeployWatch } from "../board/types.ts";
import type { HostConfig } from "../config/schema.ts";
import { resolveRemotePathExpr, runHostCheck } from "./hosts.ts";

export function usesBundledDeployLog(home: string, liveVersion: string) {
  return liveVersion === bundledDeploy.liveVersion && !!process.env["HOME"] && home === join(process.env["HOME"], ".fleet-v4");
}

export function watchDeployLog(home: string, signal: () => void) {
  const path = join(home, "logs", "deploy.log");
  const changed = () => signal();
  watchFile(path, { interval: 100, persistent: false }, changed);
  return () => unwatchFile(path, changed);
}

export async function runDeployChecks(checks: { host: HostConfig; run: () => Promise<void> }[], slots: (id: string) => number, failed: (error: unknown) => void) {
  const groups = new Map<string, typeof checks>();
  for (const check of checks) {
    const group = groups.get(check.host.id);
    if (group) group.push(check);
    else groups.set(check.host.id, [check]);
  }
  const workers: Promise<void>[] = [];
  for (const [id, queue] of groups) {
    const jobs = queue.values(), count = Math.min(queue.length, slots(id));
    let active = count;
    const run = async () => {
      for (const check of jobs) {
        try { await check.run(); } catch (error) { failed(error); }
        if (active > slots(id)) { active--; return; }
      }
    };
    for (let i = 0; i < count; i++) workers.push(run());
  }
  await Promise.all(workers);
}

export interface DeployInspection {
  readonly watch: DeployWatch;
  readonly wake: boolean;
}

export interface DeployVerification {
  readonly ok: boolean;
  readonly live: string | null;
  readonly evidence: string;
}

const formatCheck = (check: { readonly ok: boolean; readonly stdout: string; readonly stderr: string }, scrub: (text: string) => string) =>
  `${check.ok ? "ok" : "failed"}: ${scrub(check.stdout + check.stderr).trim().slice(0, 600)}`;

type DeployCheck = (command: string) => Promise<Awaited<ReturnType<typeof runHostCheck>> | null>;

export function deployCheck(host: HostConfig, path: string, isCurrent: () => boolean): DeployCheck {
  return async (command) => isCurrent() ? runHostCheck(host, `cd ${resolveRemotePathExpr(path)} && ( ${command}\n)`, 15_000) : null;
}

async function probeDeploy(watch: DeployWatch, run: DeployCheck) {
  const version = await run(watch.config.liveVersion);
  if (!version) return null;
  const sha = version.stdout.trim().toLowerCase();
  let live: string | null = null;
  if (version.ok && /^[a-f0-9]{7,64}$/u.test(sha)) {
    const full = await run(`git rev-parse --verify ${sha}^{commit}`);
    if (!full) return null;
    if (full.ok) live = full.stdout.trim();
  }
  let match = live === watch.commit;
  if (live && !match) {
    const ancestor = await run(`git merge-base --is-ancestor ${watch.commit} ${live}`);
    if (!ancestor) return null;
    match = ancestor.ok;
  }
  const health = await run(watch.config.health);
  return health ? { live, match, version, health, now: Date.now() } : null;
}

export async function inspectDeploy(watch: DeployWatch, run: DeployCheck, scrub: (text: string) => string): Promise<DeployInspection | null> {
  const probe = await probeDeploy(watch, run);
  if (!probe) return null;
  const { live, match, version, health, now } = probe;
  const mismatchEvidence = [
    `Expected ${watch.commit} or descendant.`,
    !health.ok ? `Health ${formatCheck(health, scrub)}.` : "",
    scrub(version.stderr).trim().slice(0, 500),
  ].filter(Boolean).join(" ");
  if (!match && !watch.endsAt) {
    if (now < watch.timeoutAt) {
      const evidence = !health.ok ? `Health ${formatCheck(health, scrub)}.` : `Waiting for ${watch.commit}. Live: ${live ?? "unconfirmed"}.`;
      return { wake: false, watch: { ...watch, live, reason: "pending", evidence } };
    }
    return { wake: true, watch: { ...watch, live, reason: "timeout", evidence: mismatchEvidence } };
  }
  if (!match) return { wake: true, watch: { ...watch, live, reason: "unhealthy", evidence: mismatchEvidence } };
  const endsAt = watch.endsAt ?? now + watch.config.windowMinutes * 60_000;
  if (watch.endsAt && health.ok && now < endsAt) return { wake: false, watch: { ...watch, live } };
  const smoke = await run(watch.config.smoke);
  if (!smoke) return null;
  const evidence = `Health ${formatCheck(health, scrub)}. Smoke ${formatCheck(smoke, scrub)}.`;
  return {
    wake: true,
    watch: { ...watch, live, endsAt, reason: !health.ok || !smoke.ok ? "unhealthy" : watch.endsAt ? "ended" : "landed", evidence },
  };
}

export async function verifyDeploy(watch: DeployWatch, run: DeployCheck, scrub: (text: string) => string): Promise<DeployVerification | null> {
  const probe = await probeDeploy(watch, run);
  if (!probe) return null;
  const smoke = await run(watch.config.smoke);
  if (!smoke) return null;
  const { live, match, version, health } = probe;
  const healthAndSmoke = `Health ${formatCheck(health, scrub)}. Smoke ${formatCheck(smoke, scrub)}.`;
  if (!match) {
    const evidence = [`Expected ${watch.commit} or descendant (live: ${live ?? "unconfirmed"}).`, healthAndSmoke, scrub(version.stderr).trim().slice(0, 400)].filter(Boolean).join(" ");
    return { ok: false, live, evidence };
  }
  return { ok: health.ok && smoke.ok, live, evidence: healthAndSmoke };
}
