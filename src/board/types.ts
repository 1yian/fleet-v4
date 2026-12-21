import { cardLabel, displayCardRefs } from "./cardIds.ts";
import { z } from "zod";

export interface LiveBusEvent { readonly type: string; readonly seq: number; readonly ts: number; readonly data: Record<string, unknown>; }
type BusListener = (event: LiveBusEvent) => void;
export class EventBus {
  private readonly listeners = new Set<BusListener>(); private readonly ring: LiveBusEvent[] = []; private counter = 0;
  get seq() { return this.counter; }
  publish(type: string, data: Record<string, unknown>): LiveBusEvent {
    const event: LiveBusEvent = { type, seq: ++this.counter, ts: Date.now(), data }; this.ring.push(event);
    if (this.ring.length > 150) this.ring.splice(0, this.ring.length - 150);
    for (const listener of this.listeners) try { listener(event); } catch {}
    return event;
  }
  subscribe(listener: BusListener): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  recent = (limit = 50): readonly LiveBusEvent[] => this.ring.slice(-limit);
}

export const CARD_STATES = ["waiting", "queued", "running", "held", "watching", "done", "canceled"] as const;
export type CardState = (typeof CARD_STATES)[number];
export const ENTRY_KINDS = ["reply", "status", "decision", "escalation", "answer", "report", "system"] as const;
export type EntryKind = (typeof ENTRY_KINDS)[number];
export type WorkerStatus = "working" | "in-review" | "ready-to-merge" | null;

export const CardAttachmentSchema = z.object({
  id: z.string().min(1), name: z.string().min(1), mimeType: z.string().min(1),
  url: z.string().min(1), size: z.number().int().nonnegative().default(0), createdAt: z.number().int(),
});
export type CardAttachment = z.infer<typeof CardAttachmentSchema>;

export const VisualAnnotationSchema = z.object({
  id: z.string().min(1),
  version: z.number().int().positive().optional(),
  source: z.enum(["canvas", "openui", "card"]),
  targetLabel: z.string().min(1),
  selector: z.string().optional(),
  quote: z.string().optional(),
  comment: z.string().min(1),
});
export type VisualAnnotation = z.infer<typeof VisualAnnotationSchema>;

export const INBOX_ROW_ICONS = ["approve", "reply", "view", "task"] as const;
export type InboxRowIcon = (typeof INBOX_ROW_ICONS)[number];

export const CardPlanSnapshotSchema = z.object({
  openui: z.string().optional(),
  pending: z.boolean().optional(),
  uiState: z.record(z.string(), z.unknown()).default({}),
  approvedAt: z.number().int(),
});
export type CardPlanSnapshot = z.infer<typeof CardPlanSnapshotSchema>;

export const CardQaSchema = z.object({
  id: z.string().min(1),
  question: z.string().optional(),
  questionEntryId: z.string().optional(),
  answer: z.string().min(1),
  createdAt: z.number().int(),
});
export type CardQa = z.infer<typeof CardQaSchema>;

export const CardUiPayloadSchema = z.object({
  promptId: z.string().optional(), summary: z.string().optional(),
  openui: z.string().optional(), secretSaved: z.boolean().optional(),
  rowIcon: z.enum(INBOX_ROW_ICONS).optional(),
  browserHandoff: z.enum(["requested", "returned"]).or(z.boolean().transform(active => active ? "requested" as const : undefined)).optional(),
  browserWorkerId: z.string().nullable().optional(),
  qa: z.array(CardQaSchema).optional(),
  uiState: z.record(z.string(), z.unknown()).default({}),
});
export type CardUiPayload = z.infer<typeof CardUiPayloadSchema>;

export interface WakeLogRecord { readonly id: number; readonly mate: string; readonly batchId: number; readonly notes: readonly string[]; readonly deliveredAt: number; }
export interface Initiative { readonly id: string; readonly mate: string; readonly title: string; readonly summary: string; readonly createdAt: number; readonly updatedAt: number; }

export interface DeployWatch {
  config: import("../config/schema.ts").DeployConfig;
  commit: string; timeoutAt: number; endsAt: number | null; live: string | null;
  reason: "pending" | "landed" | "ended" | "unhealthy" | "timeout"; evidence: string;
}
export type SessionForkStatus = "active" | "archived";
export interface CardForkMeta {
  readonly parentConvId: string;
  readonly forkAt: number;
  readonly forkedAt: number;
}
export interface SessionFork {
  readonly id: string;
  readonly title: string;
  readonly parentConvId: string;
  readonly forkAt: number;
  readonly conversationId: string;
  readonly optchatScope: string;
  readonly project: string | null;
  readonly host: string | null;
  readonly worktreePath: string | null;
  readonly branchName: string | null;
  readonly cardId: string | null;
  readonly status: SessionForkStatus;
  readonly handbackSummary: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}
export interface Card {
  readonly sharedBrowser?: boolean;
  readonly watch?: DeployWatch | null;
  readonly forkMeta?: CardForkMeta | null;
  readonly id: string; readonly initiativeId: string | null; readonly initiativeSource: "auto" | "manual";
  readonly branchFrom: string | null; readonly mate: string; readonly title: string; readonly searchDescription: string; readonly body: string;
  readonly state: CardState; readonly holder: string; readonly project: string | null; readonly host: string | null; readonly needs: readonly string[];
  readonly conversationId: string | null; readonly worktreePath: string | null; readonly branchName: string | null; readonly branchRenameAvailable?: boolean; readonly prUrl: string | null;
  readonly cardUi: CardUiPayload | null; readonly plan?: CardPlanSnapshot | null; readonly attachments: readonly CardAttachment[];
  readonly workerStatus: WorkerStatus; readonly captainMsgId: number | null;
  readonly snoozeUntil: number | null; readonly epoch: number; readonly attempts: number;
  readonly leaseUntil: number | null; readonly runningSince: number | null; readonly result: string; readonly createdBy: string;
  readonly kindSource: "mate:emit" | null; readonly createdAt: number; readonly updatedAt: number; readonly entryCount: number;
}
export interface Entry { readonly id: string; readonly cardId: string; readonly by: string; readonly kind: EntryKind; readonly text: string; readonly internal: boolean; readonly meta: Record<string, unknown> | null; readonly createdAt: number; }
export interface BoardEvent { readonly seq: number; readonly type: string; readonly cardId: string | null; readonly payload: Record<string, unknown>; readonly createdAt: number; }
export interface FleetPulse { readonly working: number; readonly needsYou: number; readonly snoozed: number; readonly queued: number; readonly waiting: number; readonly done: number; }

export const REPORT_STATUSES = ["working", "note", "in-review", "ready-to-merge", "watching", "regressed", "done", "merged", "blocked", "needs-decision", "failed", "stopped"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];
export const WorkerReportSchema = z.object({
  status: z.enum(REPORT_STATUSES),
  summary: z.string().trim().min(1),
  evidence: z.string().trim().min(1).optional(),
  commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i, "Use the full commit SHA from git rev-parse HEAD").transform((s) => s.toLowerCase()).optional(),
  needs: z.string().trim().min(1).optional(),
  pr: z.string().regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[0-9]+$/, "Use a full GitHub pull request URL").optional(),
  replyTo: z.string().trim().min(1).optional(),
});
export type WorkerReport = z.infer<typeof WorkerReportSchema>;
const recordedReportSchema = WorkerReportSchema.omit({ summary: true }).extend({ status: z.enum(REPORT_STATUSES), epoch: z.number().int(), stateAfter: z.enum(CARD_STATES) });
export type RecordedReport = z.infer<typeof recordedReportSchema>;

export const REPORT_EFFECTS = {
  working: "continue", note: "continue", "in-review": "continue",
  merged: "done", watching: "park", regressed: "hold",
  "ready-to-merge": "hold", done: "hold", blocked: "hold", "needs-decision": "hold", failed: "hold", stopped: "hold",
} as const satisfies Record<ReportStatus, "continue" | "hold" | "done" | "park">;

const terminalStatuses: ReadonlySet<RecordedReport["status"]> = new Set(["regressed", "ready-to-merge", "done", "blocked", "needs-decision", "failed", "stopped"]);
export const reportIsTerminal = (status: RecordedReport["status"]) => terminalStatuses.has(status);
export function readReport(entry: Entry): RecordedReport | undefined { if (entry.kind !== "report") return undefined; const p = recordedReportSchema.safeParse(entry.meta?.report); return p.success ? p.data : undefined; }
export function latestWorkerReport(entries: readonly Entry[], epoch: number) { for (let i = entries.length - 1; i >= 0; i--) { const entry = entries[i]!, report = readReport(entry); if (report?.epoch === epoch) return { entry, report }; } return undefined; }
const compact = (text: string, limit: number) => { const line = text.replaceAll(/\s+/gu, " ").trim(); return line.length > limit ? `${line.slice(0, limit - 1)}…` : line; };
export const displayReport = (report: RecordedReport): RecordedReport => ({
  ...report,
  ...(report.evidence ? { evidence: displayCardRefs(report.evidence) } : {}),
  ...(report.needs ? { needs: displayCardRefs(report.needs) } : {}),
  ...(report.replyTo ? { replyTo: displayCardRefs(report.replyTo) } : {}),
});
export function formatReportLine(cardId: string, summary: string, report: RecordedReport) {
  const r = displayReport(report);
  return `[fleet] ${cardLabel(cardId)} ${r.status}: ${compact(displayCardRefs(summary), 240)}${r.commit ? ` (${r.commit.slice(0, 12)})` : ""}${r.pr ? ` (${compact(r.pr, 180)})` : ""} (card now ${r.stateAfter})${r.needs ? ` (needs ${compact(r.needs, 160)})` : ""}${r.replyTo ? ` (replies ${compact(r.replyTo, 80)})` : ""}`;
}
export const reportAdvice = (status: ReportStatus, state: CardState) =>
  state === "running"
    ? (status === "in-review" ? "Card marked in-review; continue validation and finish with ready-to-merge, merged, or done." : "Keep working; end the turn with a report.")
    : state === "watching" ? "Parked until the next deployment wake. Stop work." : state === "done"
      ? "Card marked done and dependents unblocked."
      : status === "ready-to-merge"
        ? "Marked ready to merge and handed to your mate for merge approval. Stop work until resumed or closed."
        : "Handed back to your mate. Stop work until resumed.";
