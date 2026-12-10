import { z } from "zod";

export interface LiveBusEvent { readonly type: string; readonly ts: number; readonly data: Record<string, unknown>; }
type BusListener = (event: LiveBusEvent) => void;
export class EventBus {
  private readonly listeners = new Set<BusListener>(); private readonly ring: LiveBusEvent[] = [];
  publish(type: string, data: Record<string, unknown>): LiveBusEvent {
    const event: LiveBusEvent = { type, ts: Date.now(), data }; this.ring.push(event);
    if (this.ring.length > 150) this.ring.splice(0, this.ring.length - 150);
    for (const listener of this.listeners) try { listener(event); } catch {}
    return event;
  }
  subscribe(listener: BusListener): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  recent = (limit = 50): readonly LiveBusEvent[] => this.ring.slice(-limit);
}

export interface StructuredAction {
  readonly kind: string; readonly text: string; readonly cardId?: string;
  readonly settings?: "general" | "projects" | "machines" | "lanes" | "models";
  readonly targetId?: string; readonly tone?: "neutral" | "error" | "quiet";
}

export const CARD_STATES = ["waiting", "queued", "running", "held", "watching", "done", "canceled"] as const;
export type CardState = (typeof CARD_STATES)[number];
export const ENTRY_KINDS = ["reply", "status", "decision", "escalation", "answer", "report", "system"] as const;
export type EntryKind = (typeof ENTRY_KINDS)[number];
export type WorkerStatus = "working" | "in-review" | "ready-to-merge" | null;

export const CardActionSchema = z.object({
  id: z.string().min(1), label: z.string().min(1),
  style: z.enum(["primary", "secondary", "danger"]).default("secondary"),
  isDefault: z.boolean().default(false), declines: z.boolean().default(false),
  effect: z.enum(["reply", "approve", "decline", "cancel"]).default("reply"),
});
export type CardAction = z.infer<typeof CardActionSchema>;

export const CardAttachmentSchema = z.object({
  id: z.string().min(1), name: z.string().min(1), mimeType: z.string().min(1),
  url: z.string().min(1), size: z.number().int().nonnegative().default(0), createdAt: z.number().int(),
});
export type CardAttachment = z.infer<typeof CardAttachmentSchema>;

export const UiBlockSchema: z.ZodType<Record<string, unknown>> = z.record(z.string(), z.unknown());
export const GenerativeUiSpecSchema = z.object({ title: z.string().optional(), subtitle: z.string().optional(), layout: z.enum(["stack", "grid"]).optional(), blocks: z.array(UiBlockSchema).default([]) });
export type GenerativeUiSpec = z.infer<typeof GenerativeUiSpecSchema>;

export const CardUiPayloadSchema = z.object({
  promptId: z.string().optional(), summary: z.string().optional(), recommendation: z.string().optional(), consequences: z.string().optional(),
  spec: GenerativeUiSpecSchema.optional(), html: z.string().optional(), actions: z.array(CardActionSchema).default([]),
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
export interface Card {
  readonly watch?: DeployWatch | null;
  readonly id: string; readonly initiativeId: string | null; readonly initiativeSource: "auto" | "manual";
  readonly branchFrom: string | null; readonly mate: string; readonly title: string; readonly searchDescription: string; readonly body: string;
  readonly state: CardState; readonly holder: string; readonly project: string | null; readonly host: string | null; readonly needs: readonly string[];
  readonly conversationId: string | null; readonly worktreePath: string | null; readonly branchName: string | null; readonly prUrl: string | null;
  readonly directResume: boolean; readonly cardUi: CardUiPayload | null; readonly attachments: readonly CardAttachment[];
  readonly workerStatus: WorkerStatus; readonly captainMsgId: number | null;
  readonly snoozeUntil: number | null; readonly epoch: number; readonly attempts: number;
  readonly leaseUntil: number | null; readonly runningSince: number | null; readonly result: string; readonly createdBy: string;
  readonly kindSource: "mate:emit" | null; readonly createdAt: number; readonly updatedAt: number; readonly entryCount: number;
}
export interface Entry { readonly id: string; readonly cardId: string; readonly by: string; readonly kind: EntryKind; readonly text: string; readonly internal: boolean; readonly meta: Record<string, unknown> | null; readonly createdAt: number; }
export interface BoardEvent { readonly seq: number; readonly type: string; readonly cardId: string | null; readonly payload: Record<string, unknown>; readonly createdAt: number; }
export interface FleetPulse { readonly working: number; readonly needsYou: number; readonly snoozed: number; readonly queued: number; readonly waiting: number; readonly done: number; }
export interface CaptainDecision { readonly seq: number; readonly ts: number; readonly card: Card; }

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
export const formatReportLine = (cardId: string, summary: string, r: RecordedReport) =>
  `[fleet] ${cardId} ${r.status}: ${compact(summary, 240)}${r.commit ? ` (${r.commit.slice(0, 12)})` : ""}${r.pr ? ` (${compact(r.pr, 180)})` : ""} (card now ${r.stateAfter})${r.needs ? ` (needs ${compact(r.needs, 160)})` : ""}${r.replyTo ? ` (replies ${compact(r.replyTo, 80)})` : ""}`;
export const reportAdvice = (status: ReportStatus, state: CardState) =>
  state === "running"
    ? (status === "in-review" ? "Card marked in-review; continue validation and finish with ready-to-merge, merged, or done." : "Keep working; end the turn with a report.")
    : state === "watching" ? "Parked until the next deployment wake. Stop work." : state === "done"
      ? "Card marked done and dependents unblocked."
      : status === "ready-to-merge"
        ? "Marked ready to merge and handed to your mate for merge approval. Stop work until resumed or closed."
        : "Handed back to your mate. Stop work until resumed.";

const s = z.string(), textValue = z.union([s, z.number()]), list = <T extends z.ZodType>(item: T) => z.array(item).min(1).max(128), tone = z.enum(["info", "good", "warn", "bad", "neutral"]).optional();
function catalog(stored: boolean) {
  const obj = stored ? z.object : z.strictObject;
  return z.discriminatedUnion("type", [
    obj({ type: z.literal("metrics"), items: list(obj({ label: s, value: textValue, delta: s.optional(), tone })) }),
    obj({ type: z.literal("table"), columns: list(s), rows: z.array(list(s)).max(128), searchable: z.boolean().optional() }),
    obj({ type: z.literal("chart"), title: s.optional(), items: list(obj({ label: s, value: z.number().nonnegative(), max: z.number().positive().optional(), display: s.optional() })) }),
    obj({ type: z.literal("code"), language: s.optional(), title: s.optional(), code: s }),
    obj({ type: z.literal("diff"), filename: s.optional(), hunks: s }),
    obj({ type: z.literal("options"), stateKey: s.optional(), prompt: s.optional(), options: list(obj({ id: s, label: s, description: s.optional(), recommended: z.boolean().optional() })) }),
  ]);
}
export const VisualBlock = catalog(false), StoredBlock = catalog(true), VisualSpec = z.strictObject({ title: s.optional(), subtitle: s.optional(), layout: z.enum(["stack", "grid"]).optional(), blocks: list(VisualBlock) });
export type Block = z.infer<typeof VisualBlock>;
export function visualError(input: unknown): string | undefined {
  let count = 0;
  const bounded = (v: unknown, depth: number): boolean => ++count <= 4096 && depth <= 16 && (!v || typeof v !== "object" || Object.values(v).every((c) => bounded(c, depth + 1)));
  if (!bounded(input, 0) || new TextEncoder().encode(JSON.stringify(input)).length > 65536) return "Visual exceeds size, depth or item limit";
  const result = VisualSpec.safeParse(input);
  if (result.success) return;
  const issue = result.error.issues[0]!; return `${issue.path.join(".") || "spec"}: ${issue.message}. See ui --guide for supported types and properties.`;
}

export const referencedCards = (text: string) => [...new Set(text.match(/(?<![\w-])c-\d+(?:-[a-z0-9]+)?(?![\w-])/giu)?.map((id) => id.toLowerCase()))];
