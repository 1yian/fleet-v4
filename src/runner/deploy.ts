import type { DeployWatch } from "../board/types.ts";
import type { HostConfig } from "../config/schema.ts";
import { resolveRemotePathExpr, runHostCheck } from "./hosts.ts";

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

async function probeDeploy(watch: DeployWatch, host: HostConfig, path: string, includeSmoke: boolean) {
  const run = (cmd: string) => runHostCheck(host, `cd ${resolveRemotePathExpr(path)} && ( ${cmd}\n)`, 15_000);
  const version = await run(watch.config.liveVersion), sha = version.stdout.trim().toLowerCase();
  let live: string | null = null;
  if (version.ok && /^[a-f0-9]{7,64}$/u.test(sha)) {
    const full = await run(`git rev-parse --verify ${sha}^{commit}`);
    if (full.ok) live = full.stdout.trim();
  }
  const match = Boolean(live && (live === watch.commit || (await run(`git merge-base --is-ancestor ${watch.commit} ${live}`)).ok));
  const health = await run(watch.config.health);
  const smoke = includeSmoke ? await run(watch.config.smoke) : null;
  return { live, match, version, health, smoke, now: Date.now() };
}

export async function inspectDeploy(watch: DeployWatch, host: HostConfig, path: string, scrub: (text: string) => string): Promise<DeployInspection> {
  const { live, match, version, health, now } = await probeDeploy(watch, host, path, false);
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
  const smoke = await runHostCheck(host, `cd ${resolveRemotePathExpr(path)} && ( ${watch.config.smoke}\n)`, 15_000);
  const evidence = `Health ${formatCheck(health, scrub)}. Smoke ${formatCheck(smoke, scrub)}.`;
  return {
    wake: true,
    watch: { ...watch, live, endsAt, reason: !health.ok || !smoke.ok ? "unhealthy" : watch.endsAt ? "ended" : "landed", evidence },
  };
}

export async function verifyDeploy(watch: DeployWatch, host: HostConfig, path: string, scrub: (text: string) => string): Promise<DeployVerification> {
  const { live, match, version, health, smoke } = await probeDeploy(watch, host, path, true);
  const healthAndSmoke = `Health ${formatCheck(health, scrub)}. Smoke ${formatCheck(smoke!, scrub)}.`;
  if (!match) {
    const evidence = [`Expected ${watch.commit} or descendant (live: ${live ?? "unconfirmed"}).`, healthAndSmoke, scrub(version.stderr).trim().slice(0, 400)].filter(Boolean).join(" ");
    return { ok: false, live, evidence };
  }
  return { ok: health.ok && smoke!.ok, live, evidence: healthAndSmoke };
}
