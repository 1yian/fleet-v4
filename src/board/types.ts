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
  "system",
] as const;
export type EntryKind = (typeof ENTRY_KINDS)[number];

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
    mergePolicy: z.enum(["auto", "ask_on_breaking", "ask_always"]).optional(),
    sandbox: z.boolean().optional(),
    verifyCommands: z.array(z.string()).optional(),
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
  readonly status: "idle" | "running" | "passed" | "failed" | "landing" | "merged";
  readonly checks: ReadonlyArray<{
    readonly command: string;
    readonly ok: boolean;
    readonly durationMs: number;
    readonly outputTail: string;
  }>;
  readonly reviewRounds: number;
  readonly reviewerModel?: string;
  readonly reviewVerdict?: "approved" | "changes_requested" | "skipped";
  readonly reviewNotes?: string;
  readonly breakingVerdict?: "breaking" | "non_breaking" | "unclear";
  readonly landingMessage?: string;
  readonly updatedAt: number;
}

export interface ChildRollup {
  readonly total: number;
  readonly done: number;
  readonly running: number;
  readonly heldCaptain: number;
  readonly snoozed: number;
  readonly open: number;
}

export interface Card {
  readonly id: string;
  readonly parentId: string | null;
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
  readonly snoozeUntil: number | null;
  readonly epoch: number;
  readonly attempts: number;
  readonly claimBy: string | null;
  readonly leaseUntil: number | null;
  readonly result: string;
  readonly createdBy: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly entryCount: number;
  readonly children?: ChildRollup;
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
