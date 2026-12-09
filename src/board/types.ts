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

export interface MergeItem { project: string; id: string; kind: "card" | "upstream"; phase: "ready" | "builder" | "pending" | "blocked"; head: string; approval: string | null; }
export const CARD_STATES = ["waiting", "queued", "running", "held", "done", "canceled"] as const;
export type CardState = (typeof CARD_STATES)[number];
export const ENTRY_KINDS = ["reply", "status", "decision", "escalation", "answer", "verify", "evidence", "report", "system"] as const;
export type EntryKind = (typeof ENTRY_KINDS)[number];
export const EVIDENCE_KINDS = ["live-proof", "checks", "screenshots"] as const;
export const EvidenceSchema = z.object({
  kind: z.enum(EVIDENCE_KINDS), head: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u), host: z.string(),
  startedAt: z.number().optional(), durationMs: z.number().optional(), exitCode: z.number().int().optional(),
  command: z.string().trim().optional(), result: z.enum(["pass", "fail"]).optional(),
  files: z.array(z.object({ id: z.string().uuid(), name: z.string(), mime: z.enum(["text/plain", "image/png", "image/jpeg"]) })),
}).refine((e) => e.result === undefined || !!e.command, { message: "A host check result requires a command" });
export type Evidence = z.infer<typeof EvidenceSchema>;
export function readEvidence(entry: Entry): Evidence | undefined {
  if (entry.kind !== "evidence" || !(entry.by === "captain" || entry.by === "system:host-check" || entry.by.startsWith("mate:"))) return undefined;
  const parsed = EvidenceSchema.safeParse(entry.meta); return parsed.success ? parsed.data : undefined;
}

export const CardActionSchema = z.object({ id: z.string().min(1), label: z.string().min(1), style: z.enum(["primary", "secondary", "danger"]).default("secondary"), isDefault: z.boolean().default(false), declines: z.boolean().default(false), effect: z.enum(["reply", "merge", "approve", "decline", "cancel"]).default("reply") });
export type CardAction = z.infer<typeof CardActionSchema>;
export const CardAttachmentSchema = z.object({ id: z.string().min(1), name: z.string().min(1), mimeType: z.string().min(1), url: z.string().min(1), size: z.number().int().nonnegative().default(0), createdAt: z.number().int() });
export type CardAttachment = z.infer<typeof CardAttachmentSchema>;
export const UiBlockSchema: z.ZodType<Record<string, unknown>> = z.record(z.string(), z.unknown());
export const GenerativeUiSpecSchema = z.object({ title: z.string().optional(), subtitle: z.string().optional(), layout: z.enum(["stack", "grid"]).optional(), blocks: z.array(UiBlockSchema).default([]) });
export type GenerativeUiSpec = z.infer<typeof GenerativeUiSpecSchema>;
export const PendingRepoChangeSchema = z.object({
  kind: z.literal("update_repo"), repoId: z.string().min(1),
  patch: z.object({ name: z.string().optional(), hostId: z.string().optional(), baseBranch: z.string().optional(), delivery: z.enum(["direct", "pr"]).optional(), mergeMethod: z.enum(["squash", "merge", "rebase"]).optional(), mergePolicy: z.enum(["auto", "ask_on_breaking", "ask_always"]).optional(), rigor: z.enum(["quick", "standard", "careful"]).optional(), maxReviewRounds: z.number().int().nonnegative().optional(), review_reviewer_per_round: z.enum(["same", "fresh"]).optional(), sandbox: z.boolean().optional(), cowPaths: z.array(z.string()).optional(), startupScript: z.string().optional() }),
});
export type PendingRepoChange = z.infer<typeof PendingRepoChangeSchema>;
export const CardUiPayloadSchema = z.object({
  promptId: z.string().optional(), summary: z.string().optional(), recommendation: z.string().optional(), consequences: z.string().optional(),
  spec: GenerativeUiSpecSchema.optional(), html: z.string().optional(), actions: z.array(CardActionSchema).default([]),
  uiState: z.record(z.string(), z.unknown()).default({}), pendingChange: PendingRepoChangeSchema.optional(),
  reviewQuestion: z.object({ head: z.string(), findingId: z.string() }).optional(), mergeApprovalHead: z.string().optional(),
});
export type CardUiPayload = z.infer<typeof CardUiPayloadSchema>;

export interface WakeLogRecord { readonly id: number; readonly mate: string; readonly batchId: number; readonly notes: readonly string[]; readonly deliveredAt: number; }
export interface VerifySummary {
  readonly pull?: { url: string; head: string; publishedAt: number; state: "open" | "merged" | "closed"; ci: "pending" | "failed" | "passed"; pendingSince?: number; hold?: { kind: "approval" | "blocked" | "pending"; key: string; approval: string | null } };
  readonly verifiedHead?: string; readonly fingerprint?: string; readonly pendingRebase?: { before: { head: string; base: string; fingerprint: string }; candidate: string; target: string };
  readonly proofAccepted?: boolean; readonly status: "idle" | "running" | "passed" | "failed" | "landing" | "merged";
  readonly reviewRounds: number; readonly awaitingReviewAnswers?: boolean; readonly reviewerModel?: string;
  readonly verdict?: import("../runner/verify.ts").ReviewVerdict; readonly reviewVerdict?: "approved" | "changes_requested" | "skipped";
  readonly reviewNotes?: string; readonly breakingVerdict?: "breaking" | "non_breaking" | "unclear"; readonly landingMessage?: string; readonly updatedAt: number;
}
export interface Initiative { readonly id: string; readonly mate: string; readonly title: string; readonly summary: string; readonly createdAt: number; readonly updatedAt: number; }
export type Rigor = "quick" | "standard" | "careful";
export interface Card {
  readonly rigor?: Rigor; readonly id: string; readonly initiativeId: string | null; readonly initiativeSource: "auto" | "manual";
  readonly branchFrom: string | null; readonly mate: string; readonly title: string; readonly searchDescription: string; readonly body: string;
  readonly state: CardState; readonly holder: string; readonly project: string | null; readonly host: string | null; readonly needs: readonly string[];
  readonly conversationId: string | null; readonly worktreePath: string | null; readonly branchName: string | null; readonly prUrl: string | null;
  readonly directResume: boolean; readonly cardUi: CardUiPayload | null; readonly attachments: readonly CardAttachment[];
  readonly verify: VerifySummary | null; readonly snoozeUntil: number | null; readonly epoch: number; readonly attempts: number;
  readonly leaseUntil: number | null; readonly runningSince: number | null; readonly result: string; readonly createdBy: string;
  readonly kindSource: "host:review" | "mate:emit" | null; readonly createdAt: number; readonly updatedAt: number; readonly entryCount: number;
}
export interface Entry { readonly id: string; readonly cardId: string; readonly by: string; readonly kind: EntryKind; readonly text: string; readonly internal: boolean; readonly meta: Record<string, unknown> | null; readonly createdAt: number; }
export interface BoardEvent { readonly seq: number; readonly type: string; readonly cardId: string | null; readonly payload: Record<string, unknown>; readonly createdAt: number; }
export interface FleetPulse { readonly working: number; readonly needsYou: number; readonly snoozed: number; readonly queued: number; readonly waiting: number; readonly done: number; }
export interface CaptainDecision { readonly seq: number; readonly ts: number; readonly card: Card; }

export const REPORT_STATUSES = ["working", "note", "blocked", "needs-decision", "resolved", "in-review", "done", "merged", "failed", "stopped"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];
export const CHECK_RESULTS = ["pass", "fail", "blocked", "not-run", "not-runnable-in-sandbox"] as const;
export const WorkerReportSchema = z.object({
  status: z.enum(REPORT_STATUSES), summary: z.string().trim().min(1), evidence: z.string().trim().min(1).optional(),
  commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i, "Use the full commit SHA from git rev-parse HEAD").transform((s) => s.toLowerCase()).optional(),
  checks: z.array(z.object({ command: z.string().trim().min(1), result: z.enum(CHECK_RESULTS) })).describe("List one exact command per check. Record commands that passed as pass and commands that need a host run as blocked or not-runnable-in-sandbox.").optional(),
  needs: z.string().trim().min(1).optional(), pr: z.string().regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[0-9]+$/, "Use a full GitHub pull request URL").optional(), replyTo: z.string().trim().min(1).optional(),
});
export type WorkerReport = z.infer<typeof WorkerReportSchema>;
const recordedReportSchema = WorkerReportSchema.omit({ summary: true }).extend({ status: z.enum(REPORT_STATUSES), epoch: z.number().int(), stateAfter: z.enum(CARD_STATES) });
export type RecordedReport = z.infer<typeof recordedReportSchema>;
export const REPORT_EFFECTS = { working: "continue", note: "continue", resolved: "continue", "in-review": "continue", blocked: "hold", "needs-decision": "hold", failed: "hold", stopped: "hold", done: "verify", merged: "verify" } as const satisfies Record<ReportStatus, "continue" | "hold" | "verify">;
const wakingStatuses: ReadonlySet<RecordedReport["status"]> = new Set(["blocked", "needs-decision", "failed", "stopped"]);
export const reportWakesMate = (status: RecordedReport["status"]) => wakingStatuses.has(status);
export const isUnrunCheck = (check: NonNullable<WorkerReport["checks"]>[number]) => check.result !== "pass" && check.result !== "fail";
export function readReport(entry: Entry): RecordedReport | undefined { if (entry.kind !== "report") return undefined; const p = recordedReportSchema.safeParse(entry.meta?.report); return p.success ? p.data : undefined; }
export function latestWorkerReport(entries: readonly Entry[], epoch: number) { for (let i = entries.length - 1; i >= 0; i--) { const entry = entries[i]!, report = readReport(entry); if (report?.epoch === epoch) return { entry, report }; } return undefined; }
const compact = (text: string, limit: number) => { const line = text.replaceAll(/\s+/gu, " ").trim(); return line.length > limit ? `${line.slice(0, limit - 1)}…` : line; };
export const formatReportLine = (cardId: string, summary: string, r: RecordedReport) => {
  const unrun = r.checks?.filter(isUnrunCheck).map((c) => c.command).join(", ");
  return `[fleet] ${cardId} ${r.status}: ${compact(summary, 240)}${r.commit ? ` (${r.commit.slice(0, 12)})` : ""}${r.pr ? ` (${compact(r.pr, 180)})` : ""} (card now ${r.stateAfter})${r.needs ? ` (needs ${compact(r.needs, 160)})` : ""}${unrun ? ` (host run needed: ${compact(unrun, 160)})` : ""}${r.replyTo ? ` (replies ${compact(r.replyTo, 80)})` : ""}`;
};
export const formatReportEvidence = (r: Pick<RecordedReport, "commit" | "checks" | "evidence">) => [r.commit && `Commit: ${r.commit}`, ...(r.checks ?? []).map((c) => `${c.command}: ${c.result}`), r.evidence].filter(Boolean).join("\n");
export const reportAdvice = (status: ReportStatus, state: CardState) => state === "running" ? "Keep working; end the turn with a handoff report." : REPORT_EFFECTS[status] === "verify" ? "Ready for Fleet verification. Do not merge the branch yourself." : "Handed back to your mate. Stop work until resumed.";

export type ReviewProgress = "reviewing" | "clear" | "findings" | "blocked";
export const reviewBuilderId = (card: Pick<Card, "createdBy" | "branchFrom">) => (card.createdBy === "system:review" ? card.branchFrom : null);
export function boardReviewProgress(cards: readonly Pick<Card, "id" | "createdBy" | "branchFrom" | "state">[], listEntries: (id: string) => readonly Entry[]): Record<string, ReviewProgress> {
  const progress: Record<string, ReviewProgress> = {};
  for (const card of cards) {
    const builderId = reviewBuilderId(card); if (!builderId || card.state === "done" || card.state === "canceled") continue;
    const latest = listEntries(card.id).findLast((e) => e.by === "system:review" && (e.kind === "escalation" || (e.kind === "status" && e.text.startsWith("Assigned "))));
    if (latest?.kind === "status") progress[card.id] = "reviewing";
    else if (latest?.text.startsWith("Review open:")) progress[card.id] = "blocked";
    else { const round = listEntries(builderId).findLast((e) => e.by === "system:review" && e.kind === "verify" && e.meta?.round)?.meta?.round as { verdict?: { code: ReviewProgress } } | undefined; if (round?.verdict) progress[card.id] = round.verdict.code; }
  }
  return progress;
}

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

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [], phrase = (text: string) => ` ${words(text).join(" ")} `;
const mentions = (text: string, name: string) => { const term = phrase(name); return term.length > 2 && text.includes(term); };
const unique = (values: readonly (string | null | undefined)[]) => { const d = [...new Set(values.filter((v): v is string => !!v))]; return d.length === 1 ? d[0]! : null; };
export const mentionsTaskTitle = (text: string, title: string) => words(title).filter((w) => w.length >= 4).length >= 2 && mentions(phrase(text), title);
export const referencedCards = (text: string) => [...new Set(text.match(/(?<![\w-])c-\d+(?:-[a-z0-9]+)?(?![\w-])/giu)?.map((id) => id.toLowerCase()))];
export const mentionedInitiative = (text: string, initiatives: readonly Initiative[]) => { const norm = phrase(text); return unique(initiatives.filter((i) => mentions(norm, i.id) || mentions(norm, i.title)).map((i) => i.id)); };
export function decisionProject(input: { readonly text: string; readonly projects: readonly { readonly id: string; readonly name: string }[]; readonly parent?: Card | null; readonly related?: readonly Card[]; readonly initiative?: Initiative | null; readonly initiativeCards?: readonly Card[]; readonly recent?: readonly Card[] }): string | null {
  if (input.parent?.project) return input.parent.project;
  const text = phrase(input.text), linked = (input.related ?? []).map((c) => c.project).filter(Boolean);
  const named = input.projects.filter(({ id, name }) => mentions(text, id) || mentions(text, name) || (name.replace(/\s+v\d+$/iu, "") !== name && mentions(text, `landed ${name.replace(/\s+v\d+$/iu, "")} changes`))).map((p) => p.id);
  if (linked.length || named.length) return unique([...linked, ...named]);
  if (input.initiative) {
    const scope = phrase(`${input.initiative.title}\n${input.initiative.summary}`), namedByInit = input.projects.filter(({ id, name }) => mentions(scope, id) || mentions(scope, name)).map((p) => p.id);
    const candidates = [...namedByInit, ...(input.initiativeCards ?? []).filter((c) => c.project).map((c) => c.project)];
    if (candidates.length) return unique(candidates) ?? input.recent?.find((c) => c.project && candidates.includes(c.project) && c.initiativeId === input.initiative!.id)?.project ?? null;
  }
  return input.recent?.find((c) => { if (!c.project) return false; const title = words(c.title); return title.some((w, i) => w.length >= 4 && (title[i + 1]?.length ?? 0) >= 4 && mentions(text, `${w} ${title[i + 1]}`)); })?.project ?? null;
}
