import type { Card, VerifySummary } from "../board/types.ts";
import type { HostConfig, RepoConfig } from "../config/schema.ts";
import { runOnHost, shellQuote as q } from "./hosts.ts";

export function pullBody(card: Card, evidence: string, fleetUrl: string): string {
  const images = card.attachments.filter(a => a.mimeType.startsWith("image/") && /^(?:https?:\/\/|\/api\/attachments\/)/u.test(a.url)).map(a => new URL(a.url, fleetUrl).href);
  return [card.body, evidence && `## Evidence and checks\n${evidence}`, ...images, `Fleet card: ${card.id}`].filter(Boolean).join("\n\n");
}

type Published = NonNullable<VerifySummary["pull"]>;
type Snapshot = Omit<Published, "publishedAt"> & { failed: string[]; blocked?: string; rebase?: string; calculating: boolean };
export class InvalidPull extends Error {}
const CI_REGISTRATION_GRACE_MS = 120_000;
const fields = "baseRefName,headRefName,headRefOid,isCrossRepository,state,statusCheckRollup,mergeable,mergeStateStatus,reviewDecision";
export class PullDelivery {
  constructor(private repo: RepoConfig, private host: HostConfig | undefined, private branch: string) {
    if (!branch.startsWith("fleet/") || branch === repo.baseBranch) throw Error("Unsafe delivery branch.");
  }

  private async run(command: string, problem: string) {
    const r = await runOnHost(this.host, command, { cwd: this.repo.path, env: { GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" } });
    if (!r.ok) throw Error(problem);
    return r.stdout.trim();
  }

  async publish(head: string, card: Card, body: string): Promise<Published> {
    if (!/^[a-f0-9]{40,64}$/u.test(head)) throw Error("Invalid verified head.");
    await this.run("gh auth status >/dev/null 2>&1", "Authenticate gh on the project machine.");
    const target = await this.run('gh repo view "$(git remote get-url origin)" --json nameWithOwner --jq .nameWithOwner', "Cannot identify GitHub origin.");
    const gh = `gh pr --repo ${q(target)}`;
    // Recover a create whose response was lost; never replace a closed PR.
    const existing = card.verify?.pull?.url || await this.run(`${gh} list --state all --head ${q(this.branch)} --base ${q(this.repo.baseBranch)} --json url,isCrossRepository --jq ${q('map(select(.isCrossRepository == false))[0].url // empty')}`, "Cannot look up pull request.");
    if (existing && new URL(existing).pathname.split("/").slice(1, 3).join("/").toLowerCase() !== target.toLowerCase()) throw Error("PR does not belong to this origin.");
    const saved = card.verify?.pull;
    const publishedAt = saved?.head === head ? saved.publishedAt : Date.now();
    const prior = existing ? await this.inspect(existing, publishedAt) : undefined;
    if (prior && prior.state !== "open") return { url: prior.url, head: prior.head, state: prior.state, ci: prior.ci, publishedAt };
    const ref = `refs/heads/${this.branch}`;
    // Only replace a non-fast-forward head that Fleet itself published. The
    // lease also detects an edit racing this snapshot.
    const lease = prior && saved?.head === prior.head ? q(`--force-with-lease=${ref}:${prior.head}`) : "";
    await this.run(`test "$(git rev-parse ${q(ref)})" = ${q(head)} && git push ${lease} origin ${q(`${head}:${ref}`)}`, "Cannot push verified worker branch; check origin and branch history.");
    if (existing) {
      if (prior?.head !== head) await this.run(`${gh} edit ${q(existing)} --body ${q(body)}`, "Cannot update PR evidence.");
      return { url: existing, head, publishedAt, state: "open", ci: prior?.head === head ? prior.ci : "pending" };
    }
    const url = await this.run(`${gh} create --base ${q(this.repo.baseBranch)} --head ${q(this.branch)} --title ${q(card.title)} --body ${q(body)}`, "Cannot open GitHub pull request.");
    return { url, head, publishedAt: Date.now(), state: "open", ci: "pending" };
  }

  async inspect(url: string, publishedAt: number): Promise<Snapshot> {
    if (!/^https:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+\/pull\/\d+$/u.test(url)) throw new InvalidPull("Invalid GitHub pull request URL.");
    const p = JSON.parse(await this.run(`gh pr view ${q(url)} --json ${fields}`, "Cannot read GitHub pull request."));
    if (p.baseRefName !== this.repo.baseBranch || p.headRefName !== this.branch || p.isCrossRepository !== false || !["OPEN","CLOSED","MERGED"].includes(p.state)) throw new InvalidPull("Pull request target changed.");
    const failed: string[] = [];
    let pending = p.statusCheckRollup.length === 0 && Date.now() - publishedAt < CI_REGISTRATION_GRACE_MS;
    for (const check of p.statusCheckRollup) {
      const result = check.state || (check.status === "COMPLETED" ? check.conclusion : "PENDING");
      if (["FAILURE","ERROR","TIMED_OUT","CANCELLED","ACTION_REQUIRED","STARTUP_FAILURE","STALE"].includes(result)) failed.push(check.name || check.context || "CI check");
      else if (!["SUCCESS","NEUTRAL","SKIPPED"].includes(result)) pending = true;
    }
    const rebase = p.mergeable === "CONFLICTING" || p.mergeStateStatus === "DIRTY"
      ? `GitHub PR conflicts with ${this.repo.baseBranch}.`
      : p.mergeStateStatus === "BEHIND" ? `GitHub PR is behind ${this.repo.baseBranch}.` : undefined;
    const blocked = !rebase && p.mergeStateStatus === "BLOCKED"
      ? p.reviewDecision === "CHANGES_REQUESTED" ? "GitHub review changes requested"
        : p.reviewDecision === "REVIEW_REQUIRED" ? "required GitHub approval" : "GitHub merge requirements"
      : undefined;
    const calculating = p.mergeable === "UNKNOWN" || p.mergeStateStatus === "UNKNOWN";
    return { url, state: p.state.toLowerCase(), head: p.headRefOid, failed, blocked, rebase, calculating, ci: failed.length ? "failed" : pending ? "pending" : "passed" };
  }

  async merge(url: string, head: string) {
    // No --admin or --auto. GitHub is authoritative for required checks and reviews.
    await this.run(`gh pr merge ${q(url)} --${this.repo.mergeMethod} --match-head-commit ${q(head)}`, "GitHub did not merge the verified PR head.");
  }

  async deleteBranch(head: string) {
    const ref = `refs/heads/${this.branch}`;
    await this.run(`remote=$(git ls-remote origin ${q(ref)}) && { test -z "$remote" || git push ${q(`--force-with-lease=${ref}:${head}`)} origin ${q(`:${ref}`)}; }`, "PR merged, but could not clean up its remote branch.");
  }
}
