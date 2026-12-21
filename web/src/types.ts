export type {
  VisualAnnotation, Card, CardQa, CardState, CardUiPayload, Entry as EntryRecord, FleetPulse, InboxRowIcon, Initiative, LiveBusEvent, SessionFork,
} from "../../src/board/types.ts";
export type { FleetConfig, HostConfig, RepoConfig, SourceConfig } from "../../src/config/schema.ts";
export type { DecisionStats } from "../../src/decisions/decide.ts";
export type { ChatMessage, ChatToolTrace, ForkHandbackMeta, LiveStreamState } from "../../src/harness/runtime.ts";
export type { ChatTurnBlock } from "../../src/harness/turnState.ts";
export type { DreamerCheckpoint, MemorySnapshot as MemoryScope } from "../../src/memory/dreaming.ts";
export type { AccountStatus, ModelRouter } from "../../src/router/modelRouter.ts";
export type { DiscoveredPeer, DiscoveredRepo, HostProbeResult } from "../../src/runner/hosts.ts";
export type { SecretMeta } from "../../src/security/secretStore.ts";
export type DiagnosticsCheck = "checking" | "failed" | "current";
export type { DiagnosticsReport } from "../../src/system/diagnostics.ts";

import type { Card, VisualAnnotation, FleetPulse, Initiative, SessionFork } from "../../src/board/types.ts";
import type { CardSnapshot as BoardSnapshot, DecisionCard as BoardDecisionCard } from "../../src/board/snapshot.ts";
export type DecisionCard = BoardDecisionCard | Card;
export type CardSnapshot = BoardSnapshot | Card;
import type { FleetConfig } from "../../src/config/schema.ts";
import type { DecisionStats } from "../../src/decisions/decide.ts";
import type { SecretMeta } from "../../src/security/secretStore.ts";

import type { TriggerSummary } from "../../src/server/http.ts";
export type { TriggerSummary };
export interface BootstrapPayload {
  presence: import("../../src/board/presence.ts").Presence;
  triggers: TriggerSummary[];
  config: FleetConfig; pulse: FleetPulse; cards: CardSnapshot[]; forks: SessionFork[]; initiatives: Initiative[]; inboxNow: number;
  jev: DecisionStats; scrubber: { registeredSecrets: number; totalRedactions: number }; secrets: SecretMeta[]; sourceSecrets: SecretMeta[]; voiceRevision: number;
}

export interface CaptainAnswer { promptId?: string; clientId?: string; context?: unknown; reply?: string; attachments?: string[]; uiState?: Record<string, unknown>; annotations?: VisualAnnotation[]; mode?: "iterate" | "resolve"; }
