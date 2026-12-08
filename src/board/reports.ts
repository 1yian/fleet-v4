import { z } from "zod";
import { CARD_STATES, type CardState, type Entry } from "./types.ts";

export const REPORT_STATUSES = ["working", "note", "paused", "blocked", "needs-decision", "resolved", "in-review", "done", "merged", "failed", "stopped"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

export const CHECK_RESULTS = ["pass", "fail", "blocked", "not-run", "not-runnable-in-sandbox"] as const;

export const WorkerReportSchema = z.object({
  status: z.enum(REPORT_STATUSES),
  summary: z.string().trim().min(1),
  evidence: z.string().trim().min(1).optional(),
  commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i, "Use the full commit SHA from git rev-parse HEAD").transform((s) => s.toLowerCase()).optional(),
  checks: z.array(z.object({ command: z.string().trim().min(1), result: z.enum(CHECK_RESULTS) }))
    .describe("List one exact command per check. Record commands that passed as pass and commands that need a host run as blocked or not-runnable-in-sandbox.").optional(),
  until: z.number().int().optional(),
  needs: z.string().trim().min(1).optional(),
  pr: z.string().regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[0-9]+$/, "Use a full GitHub pull request URL").optional(),
  replyTo: z.string().trim().min(1).optional(),
});
export type WorkerReport = z.infer<typeof WorkerReportSchema>;

const recordedReportSchema = WorkerReportSchema.omit({ summary: true }).extend({
  status: z.enum([...REPORT_STATUSES, "paused-expired"]),
  epoch: z.number().int(),
  stateAfter: z.enum(CARD_STATES),
});
export type RecordedReport = z.infer<typeof recordedReportSchema>;

export const REPORT_EFFECTS = {
  working: "continue", note: "continue", resolved: "continue", "in-review": "continue",
  paused: "wait", blocked: "hold", "needs-decision": "hold", failed: "hold", stopped: "hold",
  done: "verify", merged: "verify",
} as const satisfies Record<ReportStatus, "continue" | "wait" | "hold" | "verify">;

const wakingStatuses: ReadonlySet<RecordedReport["status"]> = new Set(["done", "blocked", "needs-decision", "failed", "stopped", "paused-expired"]);
export const reportWakesMate = (status: RecordedReport["status"]) => wakingStatuses.has(status);

export function reportWaitError(report: WorkerReport, now = Date.now()): string | undefined {
  if (report.status !== "paused") return report.until === undefined ? undefined : "--until is only valid for paused.";
  if (report.until === undefined || report.until <= now || report.until > now + 86_400_000) return "paused requires --until in the future and no more than 24 hours away.";
  return undefined;
}

export function readReport(entry: Entry): RecordedReport | undefined {
  if (entry.kind !== "report") return undefined;
  const parsed = recordedReportSchema.safeParse(entry.meta?.report);
  return parsed.success ? parsed.data : undefined;
}

export function latestWorkerReport(entries: readonly Entry[], epoch: number) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    const report = readReport(entry);
    if (report?.epoch === epoch) return { entry, report };
  }
  return undefined;
}

function compact(text: string, limit: number): string {
  const line = text.replaceAll(/\s+/gu, " ").trim();
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

export function formatReportLine(cardId: string, summary: string, report: RecordedReport): string {
  const unrun = report.checks?.filter(isUnrunCheck).map((check) => check.command).join(", ");
  return `[fleet] ${cardId} ${report.status}: ${compact(summary, 240)}`
    + (report.commit ? ` (${report.commit.slice(0, 12)})` : "")
    + (report.pr ? ` (${compact(report.pr, 180)})` : "")
    + ` (card now ${report.stateAfter})`
    + (report.status === "paused" && report.until ? ` (until ${new Date(report.until).toISOString()})` : "")
    + (report.needs ? ` (needs ${compact(report.needs, 160)})` : "")
    + (unrun ? ` (host run needed: ${compact(unrun, 160)})` : "")
    + (report.replyTo ? ` (replies ${compact(report.replyTo, 80)})` : "");
}

export function isUnrunCheck(check: NonNullable<WorkerReport["checks"]>[number]): boolean {
  return check.result !== "pass" && check.result !== "fail";
}

export function formatReportEvidence(report: Pick<RecordedReport, "commit" | "checks" | "evidence">): string {
  return [report.commit && `Commit: ${report.commit}`, ...((report.checks ?? []).map((c) => `${c.command}: ${c.result}`)), report.evidence].filter(Boolean).join("\n");
}

export function reportAdvice(status: ReportStatus, state: CardState): string {
  if (state === "running") return "Keep working; end the turn with a handoff or a tracked wait.";
  switch (REPORT_EFFECTS[status]) {
    case "verify": return "Ready for Fleet verification. Do not merge the branch yourself.";
    case "wait": return "Wait recorded. Your mate will be notified when it expires.";
    default: return "Handed back to your mate. Stop work until resumed.";
  }
}
