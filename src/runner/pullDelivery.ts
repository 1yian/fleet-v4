import type { Card, VerifySummary } from "../board/types.ts";
import type { HostConfig, RepoConfig } from "../config/schema.ts";
import { runOnHost, shellQuote as q } from "./hosts.ts";

export function pullBody(card: Card, evidence: string, fleetUrl: string): string {
  const images = card.attachments.filter(a => a.mimeType.startsWith("image/") && /^(?:https?:\/\/|\/api\/attachments\/)/u.test(a.url)).map(a => new URL(a.url, fleetUrl).href);
  return [card.body, evidence && `## Evidence and checks\n${evidence}`, ...images, `Fleet card: ${card.id}`].filter(Boolean).join("\n\n");
}

type Published = NonNullable<VerifySummary["pull"]>;
type Check = { name: string; bucket: "pass" | "fail" | "pending" | "skipping" | "cancel"; link: string };
type Snapshot = Pick<Published, "url" | "head" | "state" | "ci"> & { failed: Check[]; approval?: string; rebase?: string; calculating: boolean; key: string };
export class InvalidPull extends Error {}
const CI_REGISTRATION_GRACE_MS = 120_000;
const fields = "baseRefName,baseRefOid,headRefName,headRefOid,isCrossRepository,state,statusCheckRollup,mergeable,mergeStateStatus,reviewDecision";
export class PullDelivery {
  constructor(private repo: RepoConfig, private host: HostConfig | undefined, private branch: string) {
    if (!branch.startsWith("fleet/") || branch === repo.baseBranch) throw Error("Unsafe delivery branch.");
  }

  private command(command: string) {
    return runOnHost(this.host, command, { cwd: this.repo.path, env: { GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" } });
  }

  private async run(command: string, problem: string) {
    const r = await this.command(command);
    if (!r.ok) throw Error(problem);
    return r.stdout.trim();
  }

  async publish(head: string, card: Card, body: string, localBranch = this.branch): Promise<Published> {
    if (!/^[a-f0-9]{40,64}$/u.test(head)) throw Error("Invalid verified head.");
    await this.run("gh auth status >/dev/null 2>&1", "Authenticate gh on the project machine.");
    const target = await this.run('gh repo view "$(git remote get-url origin)" --json nameWithOwner --jq .nameWithOwner', "Cannot identify GitHub origin.");
    const gh = `gh pr --repo ${q(target)}`;
    const existing = card.verify?.pull?.url || await this.run(`${gh} list --state all --head ${q(this.branch)} --base ${q(this.repo.baseBranch)} --json url,isCrossRepository --jq ${q('map(select(.isCrossRepository == false))[0].url // empty')}`, "Cannot look up pull request.");
    if (existing && new URL(existing).pathname.split("/").slice(1, 3).join("/").toLowerCase() !== target.toLowerCase()) throw Error("PR does not belong to this origin.");
    const saved = card.verify?.pull;
    const publishedAt = saved?.head === head ? saved.publishedAt : Date.now();
    const prior = existing ? await this.inspect(existing, publishedAt, head) : undefined;
    if (prior && prior.state !== "open") return { url: prior.url, head: prior.head, state: prior.state, ci: prior.ci, publishedAt };
    const ref = `refs/heads/${this.branch}`;
    if (prior && saved && prior.head !== saved.head && prior.head !== head) throw Error("PR head changed since Fleet published it.");
    const lease = prior && saved ? q(`--force-with-lease=${ref}:${prior.head}`) : "";
    await this.run(`test "$(git rev-parse ${q(`refs/heads/${localBranch}`)})" = ${q(head)} && git push ${lease} origin ${q(`${head}:${ref}`)}`, "Cannot push verified worker branch; check origin and branch history.");
    if (existing) {
      if (prior?.head !== head || card.verify?.verifiedHead !== head) await this.run(`${gh} edit ${q(existing)} --body ${q(body)}`, "Cannot update PR evidence.");
      return { url: existing, head, publishedAt, state: "open", ci: prior?.head === head ? prior.ci : "pending" };
    }
    const url = await this.run(`${gh} create --base ${q(this.repo.baseBranch)} --head ${q(this.branch)} --title ${q(card.title)} --body ${q(body)}`, "Cannot open GitHub pull request.");
    return { url, head, publishedAt: Date.now(), state: "open", ci: "pending" };
  }

  async inspect(url: string, publishedAt: number, publishingHead?: string): Promise<Snapshot> {
    if (!/^https:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+\/pull\/\d+$/u.test(url)) throw new InvalidPull("Invalid GitHub pull request URL.");
    const p = JSON.parse(await this.run(`gh pr view ${q(url)} --json ${fields}`, "Cannot read GitHub pull request."));
    if (p.baseRefName !== this.repo.baseBranch || p.headRefName !== this.branch || p.isCrossRepository !== false || !["OPEN","CLOSED","MERGED"].includes(p.state)) throw new InvalidPull("Pull request target changed.");
    const checks: Check[] = [];
    const rollup = (p.statusCheckRollup ?? []) as Array<{ state?: string; status?: string; conclusion?: string }>;
    if ((!publishingHead || publishingHead === p.headRefOid) && p.state === "OPEN" && rollup.some(check => !["SUCCESS", "NEUTRAL", "SKIPPED"].includes(check.state ?? (check.status === "COMPLETED" ? check.conclusion ?? "" : "")))) {
      const result = await this.command(`gh pr checks ${q(url)} --required --json name,bucket,link`);
      if (result.ok) checks.push(...JSON.parse(result.stdout) as Check[]);
      else if (!/^no (?:required )?checks reported on the /u.test(result.stderr)) throw Error(result.stderr.trim() || "Cannot read required GitHub checks.");
    }
    const failed = checks.filter(check => check.bucket === "fail" || check.bucket === "cancel");
    const pending = checks.some(check => check.bucket === "pending") ||
      (rollup.length === 0 && p.mergeStateStatus !== "BLOCKED" && Date.now() - publishedAt < CI_REGISTRATION_GRACE_MS);
    const rebase = p.mergeable === "CONFLICTING" || ["CONFLICTING", "DIRTY"].includes(p.mergeStateStatus)
      ? `GitHub PR conflicts with ${this.repo.baseBranch}.`
      : p.mergeStateStatus === "BEHIND" ? `GitHub PR is behind ${this.repo.baseBranch}.` : undefined;
    const approval = p.reviewDecision === "REVIEW_REQUIRED" ? "This PR needs your approval on GitHub."
      : p.reviewDecision === "CHANGES_REQUESTED" ? "GitHub requested changes. This PR needs your approval after the changes are addressed." : undefined;
    const calculating = p.mergeable === "UNKNOWN" || p.mergeStateStatus === "UNKNOWN";
    const ci = failed.length ? "failed" : pending ? "pending" : "passed";
    const key = JSON.stringify([rebase ? p.baseRefOid : null, p.mergeable, p.mergeStateStatus, p.reviewDecision, ci, checks.map(c => `${c.name}:${c.bucket}`).sort()]);
    return { url, state: p.state.toLowerCase(), head: p.headRefOid, failed, approval, rebase, calculating, ci, key };
  }

  async merge(url: string, head: string): Promise<string | null> {
    const result = await this.command(`gh pr merge ${q(url)} --${this.repo.mergeMethod} --match-head-commit ${q(head)}`);
    return result.ok ? null : (result.stderr.trim() || result.stdout.trim() || `gh pr merge exited with status ${result.exitCode}.`);
  }

  async deleteBranch(head: string) {
    const ref = `refs/heads/${this.branch}`;
    await this.run(`remote=$(git ls-remote origin ${q(ref)}) && { test -z "$remote" || git push ${q(`--force-with-lease=${ref}:${head}`)} origin ${q(`:${ref}`)}; }`, "PR merged, but could not clean up its remote branch.");
  }
}
