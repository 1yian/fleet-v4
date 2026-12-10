export type {
  CanvasAnnotation, CanvasMeta, CanvasRevision, CaptainDecision, Card, CardAction, CardState, CardUiPayload, Entry as EntryRecord, FleetPulse, Initiative, LiveBusEvent, StructuredAction, VisualPayload,
} from "../../src/board/types.ts";
export type { FleetConfig, HostConfig, LaneConfig, RepoConfig } from "../../src/config/schema.ts";
export type { DecisionStats } from "../../src/decisions/decide.ts";
export type { ChatMessage, ChatToolTrace, LiveStreamState } from "../../src/harness/runtime.ts";
export type { ChatTurnBlock } from "../../src/harness/turnState.ts";
export type { DreamerCheckpoint, MemorySnapshot as MemoryScope } from "../../src/memory/dreaming.ts";
export type { AccountStatus, ModelRouter } from "../../src/router/modelRouter.ts";
export type { DiscoveredPeer, DiscoveredRepo, HostProbeResult } from "../../src/runner/hosts.ts";
export type { SecretMeta } from "../../src/security/secretStore.ts";
export type { DiagnosticsReport } from "../../src/system/diagnostics.ts";

import type { CanvasAnnotation, CaptainDecision, Card, FleetPulse, Initiative, LiveBusEvent } from "../../src/board/types.ts";
import type { FleetConfig } from "../../src/config/schema.ts";
import type { DecisionStats } from "../../src/decisions/decide.ts";
import type { AccountStatus } from "../../src/router/modelRouter.ts";
import type { SecretMeta } from "../../src/security/secretStore.ts";
import type { DiagnosticsReport } from "../../src/system/diagnostics.ts";

import type { TriggerSummary } from "../../src/server/http.ts";
export type { TriggerSummary };
export interface BootstrapPayload {
  triggers: TriggerSummary[];
  config: FleetConfig; pulse: FleetPulse; cards: Card[]; initiatives: Initiative[]; inbox: Card[]; snoozed: Card[];
  captainDecisions: CaptainDecision[];
  accounts: AccountStatus[]; jev: DecisionStats;
  scrubber: { registeredSecrets: number; totalRedactions: number }; secrets: SecretMeta[]; diagnostics: DiagnosticsReport; recentEvents: LiveBusEvent[];
}

export interface CaptainAnswer { promptId?: string; actionId?: string; reply?: string; attachments?: string[]; uiState?: Record<string, unknown>; annotations?: CanvasAnnotation[]; mode?: "iterate" | "resolve"; }
export type RoutingStatus = Awaited<ReturnType<import("../../src/router/modelRouter.ts").ModelRouter["routingStatus"]>>;
