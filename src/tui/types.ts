export type { CardSnapshot, DecisionCard } from "../board/snapshot.ts";
export type { ChatMessage, LiveStreamState } from "../harness/runtime.ts";

export type TuiView = "chat" | "inbox" | "board";

export type MainPage =
  | { readonly kind: "chat" }
  | { readonly kind: "inbox"; readonly cardId: string; readonly annotate?: boolean }
  | { readonly kind: "worker"; readonly cardId: string };

export interface TuiLaunchOptions {
  readonly apiUrl: string;
  readonly webUrl?: string;
  readonly preview: boolean;
  readonly initialView?: TuiView;
  readonly initialCardId?: string;
}
