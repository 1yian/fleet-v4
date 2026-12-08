import type { ReviewProgress } from "../../src/board/reviewPresentation.ts";
import type { Card, FleetPulse, Initiative } from "../../src/board/types.ts";
import type { LiveBusEvent } from "../../src/board/bus.ts";
import type { FleetConfig } from "../../src/config/schema.ts";
import type { DecisionStats } from "../../src/decisions/decide.ts";
import type { AccountStatus } from "../../src/router/modelRouter.ts";
import type { SecretMeta } from "../../src/security/secretStore.ts";
import type { DiagnosticsReport } from "../../src/system/diagnostics.ts";

export type {
  Card,
  CardAction,
  CardAttachment,
  CardState,
  CardUiPayload,
  Entry as CardEntry,
  FleetPulse,
  GenerativeUiSpec,
  Initiative,
  Rigor,
  VerifySummary,
} from "../../src/board/types.ts";
export type { LiveBusEvent } from "../../src/board/bus.ts";
export type { FleetConfig, HostConfig, LaneConfig, MergePolicy, RepoConfig } from "../../src/config/schema.ts";
export type { DecisionStats } from "../../src/decisions/decide.ts";
export type { ChatTurnBlock } from "../../src/harness/turnState.ts";
export type { ChatMessage, ChatToolTrace, LiveStreamState } from "../../src/harness/runtime.ts";
export type { DreamerCheckpoint, MemorySnapshot as MemoryScope } from "../../src/memory/dreaming.ts";
export type { AccountStatus } from "../../src/router/modelRouter.ts";
export type { DiscoveredPeer, DiscoveredRepo, HostProbeResult } from "../../src/runner/hosts.ts";
export type { SecretMeta } from "../../src/security/secretStore.ts";
export type { DiagnosticIssue, DiagnosticsReport, RepoHealth, SetupStep } from "../../src/system/diagnostics.ts";

export interface CaptainAnswer {
  promptId?: string;
  actionId?: string;
  reply?: string;
  attachments?: string[];
  uiState?: Record<string, unknown>;
}

export type { Trigger,TriggerSpec } from "../../src/board/triggers.ts";
export interface BootstrapPayload {
  mergeQueue?: import("../../src/board/mergeQueue.ts").MergeItem[];
  triggers:import("../../src/board/triggers.ts").Trigger[];
  config: FleetConfig;
  pulse: FleetPulse;
  cards: Card[];
  reviewProgress?: Readonly<Record<string, ReviewProgress>>;
  initiatives: Initiative[];
  inbox: Card[];
  snoozed: Card[];
  accounts: AccountStatus[];
  jev: DecisionStats;
  sandbox: { platform: string; tool: string; available: boolean };
  scrubber: { totalRedactions: number; registeredSecrets: number };
  secrets: SecretMeta[];
  diagnostics: DiagnosticsReport;
  recentEvents: LiveBusEvent[];
}
