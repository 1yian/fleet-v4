import type { CardAttachment, CardState, CardUiPayload, WorkerStatus } from "../board/types.ts";

export type TuiView = "chat" | "inbox" | "board";

export type MainPage =
  | { readonly kind: "chat" }
  | { readonly kind: "inbox"; readonly cardId: string }
  | { readonly kind: "worker"; readonly cardId: string };

export interface CardSnapshot {
  readonly id: string;
  readonly title: string;
  readonly state: CardState;
  readonly project: string | null;
  readonly host: string | null;
  readonly holder: string;
  readonly needs: readonly string[];
  readonly workerStatus: WorkerStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly snoozeUntil: number | null;
  readonly prUrl: string | null;
  readonly preview?: string;
  readonly body?: string;
  readonly cardUi?: CardUiPayload | null;
  readonly attachments?: readonly CardAttachment[];
}

export interface DecisionCard extends CardSnapshot {
  readonly body: string;
  readonly cardUi: CardUiPayload | null;
  readonly attachments: readonly CardAttachment[];
}

export interface TuiLaunchOptions {
  readonly apiUrl: string;
  readonly webUrl?: string;
  readonly preview: boolean;
  readonly initialView?: TuiView;
  readonly initialCardId?: string;
}

export interface ChatToolTrace {
  readonly id?: string;
  readonly name: string;
  readonly input?: unknown;
  readonly output?: string;
  readonly status?: string;
}

export interface ChatMessage {
  readonly id: string;
  readonly mateId: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly ts: number;
  readonly model?: string;
  readonly thinking?: string;
  readonly durationMs?: number;
  readonly tools?: readonly ChatToolTrace[];
  readonly cardId?: string;
}

export interface LiveStreamState {
  readonly mateId: string;
  readonly busy: boolean;
  readonly partialText: string;
  readonly thinkingActive?: boolean;
  readonly activeTools: readonly ChatToolTrace[];
  readonly model?: string;
  readonly startedAt?: number;
}
