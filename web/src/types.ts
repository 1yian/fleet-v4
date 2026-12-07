export type MergePolicy = "auto" | "ask_on_breaking" | "ask_always";
export type CardState = "waiting" | "queued" | "running" | "held" | "done" | "canceled";

export interface RepoConfig {
  id: string;
  name: string;
  path: string;
  baseBranch: string;
  mergePolicy: MergePolicy;
  sandbox: boolean;
  cowPaths: string[];
  startupScript: string;
  verifyCommands: string[];
  maxReviewRounds: number;
}

export interface LaneConfig {
  id: string;
  name: string;
  description: string;
  allowedRepos: string[];
  tier: string;
}

export interface HostConfig {
  id: string;
  label: string;
  sshTarget: string | null;
  maxConcurrentWorkers: number;
  heavyCommandSlots: number;
}

export interface FleetConfig {
  host: string;
  port: number;
  dataDir: string;
  hosts: HostConfig[];
  lanes: LaneConfig[];
  repos: RepoConfig[];
}

export interface CardAction {
  id: string;
  label: string;
  style: "primary" | "secondary" | "danger";
  isDefault: boolean;
  declines: boolean;
  effect: "reply" | "merge" | "approve" | "decline" | "cancel";
}

export interface CardAttachment {
  id: string;
  name: string;
  mimeType: string;
  url: string;
  size: number;
  createdAt: number;
}

export interface GenerativeUiSpec {
  title?: string;
  subtitle?: string;
  layout?: "stack" | "grid";
  blocks: Array<Record<string, unknown>>;
}

export interface CardUiPayload {
  summary?: string;
  recommendation?: string;
  consequences?: string;
  spec?: GenerativeUiSpec;
  html?: string;
  actions: CardAction[];
  uiState: Record<string, unknown>;
}

export interface VerifySummary {
  status: "idle" | "running" | "passed" | "failed" | "landing" | "merged";
  checks: Array<{
    command: string;
    ok: boolean;
    durationMs: number;
    outputTail: string;
  }>;
  reviewRounds: number;
  reviewerModel?: string;
  reviewVerdict?: "approved" | "changes_requested" | "skipped";
  reviewNotes?: string;
  breakingVerdict?: "breaking" | "non_breaking" | "unclear";
  landingMessage?: string;
  updatedAt: number;
}

export interface ChildRollup {
  total: number;
  done: number;
  running: number;
  heldCaptain: number;
  snoozed: number;
  open: number;
}

export interface Card {
  id: string;
  parentId: string | null;
  branchFrom: string | null;
  mate: string;
  title: string;
  searchDescription: string;
  body: string;
  state: CardState;
  holder: string;
  project: string | null;
  host: string | null;
  needs: string[];
  conversationId: string | null;
  worktreePath: string | null;
  branchName: string | null;
  prUrl: string | null;
  directResume: boolean;
  cardUi: CardUiPayload | null;
  attachments: CardAttachment[];
  verify: VerifySummary | null;
  snoozeUntil: number | null;
  epoch: number;
  attempts: number;
  result: string;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  entryCount: number;
  children?: ChildRollup;
}

export interface Entry {
  id: string;
  cardId: string;
  by: string;
  kind: string;
  text: string;
  internal: boolean;
  meta: Record<string, unknown> | null;
  createdAt: number;
}

export interface ChatToolTrace {
  id: string;
  name: string;
  status: "running" | "done" | "error";
  inputPreview: string;
  outputPreview: string;
}

export interface ChatMessage {
  id: string;
  mateId: string;
  role: "user" | "assistant" | "system";
  text: string;
  ts: number;
  model?: string;
  tools?: ChatToolTrace[];
  ui?: { spec?: GenerativeUiSpec; html?: string; uiState?: Record<string, unknown> };
  cardId?: string;
}

export interface LiveStreamState {
  mateId: string;
  busy: boolean;
  partialText: string;
  activeTools: ChatToolTrace[];
  model?: string;
}

export interface SecretMeta {
  scope: string;
  name: string;
  masked: string;
  updatedAt: number;
}

export interface AccountStatus {
  id: string;
  family: string;
  authType: string;
  healthy: boolean;
  cooldownUntil: number | null;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
}

export interface FleetPulse {
  working: number;
  needsYou: number;
  snoozed: number;
  queued: number;
  waiting: number;
  done: number;
}

export interface DecisionStats {
  jevStatus: "ready" | "key-rejected" | "degraded" | "unconfigured";
  answered: number;
  abstained: number;
  failed: number;
  fallbackCalls: number;
  lastReason: string | null;
}

export interface LiveBusEvent {
  type: string;
  ts: number;
  data: Record<string, unknown>;
}

export interface BootstrapPayload {
  config: FleetConfig;
  pulse: FleetPulse;
  cards: Card[];
  inbox: Card[];
  snoozed: Card[];
  secrets: SecretMeta[];
  accounts: AccountStatus[];
  tiers: Array<{ name: string; chain: string[] }>;
  jev: DecisionStats;
  scrubber: { totalRedactions: number; registeredSecrets: number };
  semaphore: { active: number; maxSlots: number; queued: number };
  sandbox: { platform: string; tool: string; available: boolean };
  recentEvents: LiveBusEvent[];
}

export interface MemoryScope {
  scope: string;
  summary: string;
  handbook: string;
  charter: string;
  updatedAt: number;
}

export interface DreamerCheckpoint {
  id: string;
  kind: "heartbeat" | "daily";
  path: string;
  createdAt: number;
  content: string;
}
