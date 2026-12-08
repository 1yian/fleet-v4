import { routedCompaction } from './routedCompaction.ts';
import type { ModelRouter } from '../router/modelRouter.ts';
import { arr, obj, str } from "@earendil-works/pi-schema";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { runReviewerAxi } from "../axi/reviewer.ts";
import type { HostConfig } from "../config/schema.ts";
import { reviewExec, type ReviewLaunch } from "../runner/reviewSandbox.ts";
import { shellQuote } from "../runner/hosts.ts";
import { validateVerdict, type ReviewVerdict } from "../runner/reviewVerdict.ts";

export interface ReviewAssignment {
  onVerdict?: (verdict: ReviewVerdict) => void;
  host: HostConfig; launch: ReviewLaunch; worktree: string; head: string; base: string; previous?: string; previousBase?: string; verdict?: ReviewVerdict;
}
export class ReviewWorkerTools {
  readonly assignments = new Map<string, ReviewAssignment>();
  constructor(private readonly scrub: (s: string) => string, private readonly router?: () => ModelRouter) {}
  async execute(id: string, args: readonly string[]) {
    const r = this.assignments.get(id);
    if (!r || r.verdict) throw new Error("No open review assignment.");
    return runReviewerAxi(args, {
      verdict: (raw) => {
        const v = validateVerdict(raw, r.head);
        const verdict = validateVerdict({ ...v, note: this.scrub(v.note), findings: v.findings.map((f) => ({ ...f, id: this.scrub(f.id), file: this.scrub(f.file), text: this.scrub(f.text) })) }, r.head);
        r.onVerdict?.(verdict);
        r.verdict = verdict;
      },
      read: async (kind, file, start) => {
        if (!file || file.startsWith("/") || file.split("/").includes("..") || file.includes("\0")) throw new Error("Expected a repository-relative path.");
        if (!Number.isSafeInteger(start) || start < 0) throw new Error("Invalid offset.");
        const path = shellQuote(file);
        const oldBase = r.previousBase ?? r.base;
        const diffFrom = oldBase === r.base ? r.previous ?? r.base : r.base;
        const cmd = kind === "file" ? `cat-file blob ${shellQuote(`${r.head}:${file}`)}` : kind === "diff" ? `diff --no-ext-diff --no-textconv --binary ${diffFrom} ${r.head} -- ${path}` : kind === "range-diff" && r.previous ? `range-diff ${oldBase}..${r.previous} ${r.base}..${r.head} -- ${path}` : null;
        if (!cmd) throw new Error("Unavailable read kind.");
        const res = await reviewExec(r.host, r.launch, `git --literal-pathspecs -C ${shellQuote(r.worktree)} ${cmd}`);
        if (!res.ok) throw new Error(this.scrub(res.stderr));
        const source = this.scrub(res.stdout);
        return `${source.slice(start, start + 32000)}\n[${source.length > start + 32000 ? `next offset: ${start + 32000}` : "EOF"}]`;
      },
    });
  }
  readonly extension = defineExtension({ name: "fleet-review", hooks: [routedCompaction(() => this.router?.())], tools: [defineTool({ name: "fleet_review", description: "Run fleet-review with argv (no shell quoting). Use [\"--help\"] for the read and typed verdict commands. Page reads until EOF.", parameters: obj({ argv: arr(str()) }), execute: async (a, api) => { const result = await this.execute(String(api.conversationId), a.argv); return { output: [{ type: "text" as const, text: this.scrub(result.stdout) }], isError: result.exitCode !== 0 }; } })] });
}
