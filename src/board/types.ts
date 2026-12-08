import { z } from "zod";

export const CARD_STATES = ["waiting", "queued", "running", "held", "done", "canceled"] as const;
export type CardState = (typeof CARD_STATES)[number];

export const ENTRY_KINDS = [
  "reply",
  "status",
  "decision",
  "escalation",
  "answer",
  "verify",
  "evidence",
  "report",
  "system",
] as const;
export type EntryKind = (typeof ENTRY_KINDS)[number];

export const EVIDENCE_KINDS = ["live-proof", "checks", "screenshots"] as const;
export const EvidenceSchema = z.object({
  kind: z.enum(EVIDENCE_KINDS),
  head: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u),
  host: z.string(),
  startedAt: z.number().optional(),
  durationMs: z.number().optional(),
  exitCode: z.number().int().optional(),
  command: z.string().trim().optional(),
  result: z.enum(["pass", "fail"]).optional(),
  files: z.array(z.object({
    id: z.string().uuid(),
    name: z.string(),
    mime: z.enum(["text/plain", "image/png", "image/jpeg"]),
  })),
}).refine((evidence) => evidence.result === undefined || !!evidence.command, { message: "A host check result requires a command" });
export type Evidence = z.infer<typeof EvidenceSchema>;

export function readEvidence(entry: Entry): Evidence | undefined {
  if (entry.kind !== "evidence" || !(entry.by === "captain" || entry.by === "system:host-check" || entry.by.startsWith("mate:"))) return undefined;
  const parsed = EvidenceSchema.safeParse(entry.meta);
  return parsed.success ? parsed.data : undefined;
}

export const CardActionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  style: z.enum(["primary", "secondary", "danger"]).default("secondary"),
  isDefault: z.boolean().default(false),
  declines: z.boolean().default(false),
  effect: z.enum(["reply", "merge", "approve", "decline", "cancel"]).default("reply"),
});
export type CardAction = z.infer<typeof CardActionSchema>;

export const CardAttachmentSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  mimeType: z.string().min(1),
  url: z.string().min(1),
  size: z.number().int().nonnegative().default(0),
  createdAt: z.number().int(),
});
export type CardAttachment = z.infer<typeof CardAttachmentSchema>;

export const UiBlockSchema: z.ZodType<Record<string, unknown>> = z.record(z.string(), z.unknown());

export const GenerativeUiSpecSchema = z.object({
  title: z.string().optional(),
  subtitle: z.string().optional(),
  layout: z.enum(["stack", "grid"]).optional(),
  blocks: z.array(UiBlockSchema).default([]),
});
export type GenerativeUiSpec = z.infer<typeof GenerativeUiSpecSchema>;

export const PendingRepoChangeSchema = z.object({
  kind: z.literal("update_repo"),
  repoId: z.string().min(1),
  patch: z.object({
    name: z.string().optional(),
    hostId: z.string().optional(),
    baseBranch: z.string().optional(),
    delivery: z.enum(["direct", "pr"]).optional(),
    mergeMethod: z.enum(["squash", "merge", "rebase"]).optional(),
    mergePolicy: z.enum(["auto", "ask_on_breaking", "ask_always"]).optional(),
    rigor: z.enum(["quick", "standard", "careful"]).optional(),
    maxReviewRounds: z.number().int().nonnegative().optional(),
    review_reviewer_per_round: z.enum(["same", "fresh"]).optional(),
    sandbox: z.boolean().optional(),
    cowPaths: z.array(z.string()).optional(),
    startupScript: z.string().optional(),
  }),
});
export type PendingRepoChange = z.infer<typeof PendingRepoChangeSchema>;

export const CardUiPayloadSchema = z.object({
  promptId: z.string().optional(),
  summary: z.string().optional(),
  recommendation: z.string().optional(),
  consequences: z.string().optional(),
  spec: GenerativeUiSpecSchema.optional(),
  html: z.string().optional(),
  actions: z.array(CardActionSchema).default([]),
  uiState: z.record(z.string(), z.unknown()).default({}),
  pendingChange: PendingRepoChangeSchema.optional(),
  reviewQuestion: z.object({ head: z.string(), findingId: z.string() }).optional(),
  mergeApprovalHead: z.string().optional(),
});
export type CardUiPayload = z.infer<typeof CardUiPayloadSchema>;

export interface WakeLogRecord {
  readonly id: number;
  readonly mate: string;
  readonly batchId: number;
  readonly notes: readonly string[];
  readonly deliveredAt: number;
}

export interface VerifySummary {
  readonly pull?: {
    url: string;
    head: string;
    publishedAt: number;
    state: "open" | "merged" | "closed";
    ci: "pending" | "failed" | "passed";
    pendingSince?: number;
    hold?: { kind: "approval" | "blocked" | "pending"; key: string; approval: string | null };
  };
  readonly verifiedHead?: string;
  readonly fingerprint?: string;
  readonly pendingRebase?: { before: { head: string; base: string; fingerprint: string }; candidate: string; target: string };
  readonly proofAccepted?: boolean;
  readonly status: "idle" | "running" | "passed" | "failed" | "landing" | "merged";
  readonly reviewRounds: number;
  readonly awaitingReviewAnswers?: boolean;
  readonly reviewerModel?: string;
  readonly verdict?: import("../runner/reviewVerdict.ts").ReviewVerdict;
  readonly reviewVerdict?: "approved" | "changes_requested" | "skipped";
  readonly reviewNotes?: string;
  readonly breakingVerdict?: "breaking" | "non_breaking" | "unclear";
  readonly landingMessage?: string;
  readonly updatedAt: number;
}

export interface Initiative {
  readonly id: string;
  readonly mate: string;
  readonly title: string;
  readonly summary: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type Rigor = "quick" | "standard" | "careful";
export interface Card {
  readonly rigor?: Rigor;
  readonly id: string;
  readonly initiativeId: string | null;
  readonly initiativeSource: "auto" | "manual";
  readonly branchFrom: string | null;
  readonly mate: string;
  readonly title: string;
  readonly searchDescription: string;
  readonly body: string;
  readonly state: CardState;
  readonly holder: string;
  readonly project: string | null;
  readonly host: string | null;
  readonly needs: readonly string[];
  readonly conversationId: string | null;
  readonly worktreePath: string | null;
  readonly branchName: string | null;
  readonly prUrl: string | null;
  readonly directResume: boolean;
  readonly cardUi: CardUiPayload | null;
  readonly attachments: readonly CardAttachment[];
  readonly verify: VerifySummary | null;
  readonly wait: { readonly reason: string; readonly until: number; readonly trigger?: string; readonly workerReportId?: string; readonly declaredBy: string; readonly at: number } | null;
  readonly snoozeUntil: number | null;
  readonly epoch: number;
  readonly attempts: number;
  readonly leaseUntil: number | null;
  readonly runningSince: number | null;
  readonly result: string;
  readonly createdBy: string;
  readonly kindSource: "host:review" | "mate:emit" | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly entryCount: number;
}

export interface Entry {
  readonly id: string;
  readonly cardId: string;
  readonly by: string;
  readonly kind: EntryKind;
  readonly text: string;
  readonly internal: boolean;
  readonly meta: Record<string, unknown> | null;
  readonly createdAt: number;
}

export interface BoardEvent {
  readonly seq: number;
  readonly type: string;
  readonly cardId: string | null;
  readonly payload: Record<string, unknown>;
  readonly createdAt: number;
}

export interface FleetPulse {
  readonly working: number;
  readonly needsYou: number;
  readonly snoozed: number;
  readonly queued: number;
  readonly waiting: number;
  readonly done: number;
}
