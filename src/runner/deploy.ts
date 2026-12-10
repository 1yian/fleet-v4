import type { DeployWatch } from "../board/types.ts";
import type { HostConfig } from "../config/schema.ts";
import { resolveRemotePathExpr, runHostCheck } from "./hosts.ts";

export async function inspectDeploy(watch: DeployWatch, host: HostConfig, path: string, scrub: (text: string) => string): Promise<DeployWatch | null> {
  const run = (cmd: string) => runHostCheck(host, `cd ${resolveRemotePathExpr(path)} && ( ${cmd}\n)`, 15_000);
  const version = await run(watch.config.liveVersion), sha = version.stdout.trim().toLowerCase();
  let live: string | null = null;
  if (version.ok && /^[a-f0-9]{7,64}$/u.test(sha)) {
    const full = await run(`git rev-parse --verify ${sha}^{commit}`);
    if (full.ok) live = full.stdout.trim();
  }
  const match = live && (live === watch.commit || (await run(`git merge-base --is-ancestor ${watch.commit} ${live}`)).ok);
  const now = Date.now();
  const health = await run(watch.config.health);
  if (!match && !health.ok) return { ...watch, live, reason: "unhealthy", evidence: `Health failed: ${scrub(health.stdout + health.stderr).trim().slice(0, 600)}` };
  if (!match && !watch.endsAt && now < watch.timeoutAt) return null;
  if (!match) return { ...watch, live, reason: watch.endsAt ? "unhealthy" : "timeout", evidence: `Expected ${watch.commit} or descendant. ${scrub(version.stderr).slice(0, 500)}` };
  const endsAt = watch.endsAt ?? now + watch.config.windowMinutes * 60_000;
  if (health.ok && watch.endsAt && now < endsAt) return null;
  const smoke = await run(watch.config.smoke);
  const result = (check: typeof health) => `${check.ok ? "ok" : "failed"}: ${scrub(check.stdout + check.stderr).trim().slice(0, 600)}`;
  return { ...watch, live, endsAt, reason: !health.ok || !smoke.ok ? "unhealthy" : watch.endsAt ? "ended" : "landed", evidence: `Health ${result(health)}. Smoke ${result(smoke)}.` };
}
