export type MergePolicy = "auto" | "ask_on_breaking" | "ask_always";

export interface RepoConfig {
  id: string;
  name: string;
  source: string;
  path: string;
  hostId: string;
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
  parentMateId?: string;
  allowedRepos: string[];
  tier: string;
}

export interface HostConfig {
  id: string;
  label: string;
  sshTarget: string | null;
  fleetHome: string;
  enabled: boolean;
  tags: string[];
  maxConcurrentWorkers: number;
  heavyCommandSlots: number;
}

export interface HostProbeResult {
  hostId: string;
  label: string;
  sshTarget: string | null;
  reachable: boolean;
  latencyMs: number;
  hostname: string;
  platform: string;
  arch: string;
  cpus: number;
  memoryGb: number;
  diskFree: string;
  tools: {
    git: string | null;
    bun: string | null;
    node: string | null;
    gh: string | null;
    sandboxTool: string | null;
  };
  fleetHomeExists: boolean;
  shimsInstalled: boolean;
  error?: string;
  probedAt: number;
}

export interface DiscoveredPeer {
  id: string;
  label: string;
  sshTarget: string;
  source: "tailscale" | "ssh_config";
  os: string;
  online: boolean;
  ip: string | null;
  alreadyConfigured: boolean;
}

export interface DiscoveredRepo {
  id: string;
  name: string;
  path: string;
  hostId: string;
  baseBranch: string;
  suggestedVerifyCommands: string[];
  suggestedCowPaths: string[];
  remoteUrl: string | null;
  dirty: boolean;
}

export interface DiagnosticIssue {
  id: string;
  severity: "error" | "warn" | "info";
  category: "auth" | "host" | "repo" | "lane" | "jev" | "sandbox";
  title: string;
  detail: string;
  fixHint: string;
}

export interface SetupStep {
  id: string;
  label: string;
  done: boolean;
  detail: string;
}

export interface RepoHealth {
  id: string;
  name: string;
  hostId: string;
  managedClone: boolean;
  cloneExists: boolean;
  hasVerifyCommands: boolean;
  hasStartupScript: boolean;
  secretCount: number;
  mergePolicy: string;
  sandbox: boolean;
  baseBranch: string;
}

export interface DiagnosticsReport {
  overallStatus: "healthy" | "needs_setup" | "degraded";
  server: {
    running: boolean;
    url: string;
    tailscaleUrl: string | null;
    localHostId: string;
  };
  setupProgress: {
    completed: number;
    total: number;
    steps: SetupStep[];
  };
  issues: DiagnosticIssue[];
  hosts: HostProbeResult[];
  discoveredPeers: DiscoveredPeer[];
  repos: RepoHealth[];
  checkedAt: number;
}

export interface FleetConfig {
  host: string;
  port: number;
  dataDir: string;
  piAuthPath: string;
  piTiersPath: string;
  jevModel: string;
  jevThreshold: number;
  hosts: HostConfig[];
  lanes: LaneConfig[];
  repos: RepoConfig[];
}

export type CardState = "waiting" | "queued" | "running" | "held" | "done" | "canceled";

export interface CardAction {
  id: string;
  label: string;
  style?: "primary" | "secondary" | "danger";
  isDefault?: boolean;
  declines?: boolean;
  effect?: "reply" | "merge" | "approve" | "decline" | "cancel";
}

export interface GenerativeUiSpec {
  title?: string;
  subtitle?: string;
  layout?: "stack" | "grid";
  blocks: Array<Record<string, unknown>>;
}

export interface CaptainAnswer {
  promptId?: string;
  actionId?: string;
  reply?: string;
  uiState?: Record<string, unknown>;
}

export interface CardUiPayload {
  promptId?: string;
  summary: string;
  recommendation?: string;
  consequences?: string;
  spec?: GenerativeUiSpec;
  html?: string;
  actions: CardAction[];
  uiState: Record<string, unknown>;
}

export interface CardAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  url: string;
  createdAt: number;
}

export interface VerifySummary {
  status: "pending" | "passed" | "failed" | "merged";
  checks: Array<{ command: string; ok: boolean; durationMs: number; outputTail: string }>;
  reviewRounds: number;
  reviewerModel?: string;
  reviewVerdict?: "approved" | "changes_requested" | "skipped";
  reviewNotes?: string;
  breakingVerdict?: "breaking" | "non_breaking" | "unclear";
  landingMessage?: string;
  updatedAt: number;
}

export interface Initiative {
  id: string;
  mate: string;
  title: string;
  summary: string;
  createdAt: number;
  updatedAt: number;
}

export interface Card {
  id: string;
  mate: string;
  title: string;
  searchDescription: string;
  body: string;
  state: CardState;
  holder: string;
  project: string | null;
  host: string | null;
  initiativeId: string | null;
  branchFrom: string | null;
  worktreePath: string | null;
  branchName: string | null;
  conversationId: string | null;
  needs: string[];
  snoozeUntil: number | null;
  directResume: boolean;
  result: string | null;
  cardUi: CardUiPayload | null;
  attachments: CardAttachment[];
  verify: VerifySummary | null;
  createdAt: number;
  updatedAt: number;
}

export interface CardEntry {
  id: number;
  cardId: string;
  by: string;
  kind: "comment" | "reply" | "status" | "decision" | "escalation" | "artifact";
  text: string;
  internal: boolean;
  createdAt: number;
}

export interface ChatToolTrace {
  id: string;
  name: string;
  summary: string;
  status: "running" | "done" | "error";
  input: string;
  output: string;
  startedAt: number;
  durationMs?: number;
}

export type ChatTurnBlock =
  | { type: "text"; text: string }
  | { type: "card"; text: string; cardId: string };

export interface ChatMessage {
  id: string;
  mateId: string;
  role: "user" | "assistant" | "system";
  text: string;
  ts: number;
  model?: string;
  thinking?: string;
  durationMs?: number;
  tools?: ChatToolTrace[];
  ui?: { spec?: GenerativeUiSpec; html?: string; uiState?: Record<string, unknown> };
  cardId?: string;
  turnContent?: ChatTurnBlock[];
}

export interface LiveStreamState {
  mateId: string;
  busy: boolean;
  partialText: string;
  partialThinking: string;
  thinkingActive?: boolean;
  activeTools: ChatToolTrace[];
  turnContent?: ChatTurnBlock[];
  model?: string;
  startedAt?: number;
}

export interface SecretMeta {
  scope: string;
  name: string;
  masked: string;
  updatedAt: number;
}

export interface AccountStatus {
  id: string;
  provider: string;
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
  totalCalls: number;
  answered: number;
  abstained: number;
  failed: number;
  fallbackCalls: number;
  jevStatus: string;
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
  initiatives: Initiative[];
  inbox: Card[];
  snoozed: Card[];
  accounts: AccountStatus[];
  jev: DecisionStats;
  sandbox: { platform: string; tool: string; available: boolean };
  scrubber: { totalRedactions: number; registeredSecrets: number };
  semaphore: { active: number; maxSlots: number; queued: number };
  secrets: SecretMeta[];
  diagnostics: DiagnosticsReport;
  recentEvents: LiveBusEvent[];
}

export interface MemoryScope {
  scope: string;
  summary: string;
  handbook: string;
  updatedAt: number;
}

export interface DreamerCheckpoint {
  id: string;
  kind: "heartbeat" | "daily";
  createdAt: number;
  content: string;
  wakeFirstMate: boolean;
  wakeSummary: string;
}
