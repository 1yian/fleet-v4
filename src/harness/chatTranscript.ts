import { isOpenUiProgram, openUiEmbedsCard, openUiText } from "../ui/openIntelligentUi.tsx";
import type { ChatMessage } from "./runtime.ts";

const scopedState = (state: Record<string, unknown> | undefined, key: string | number) =>
  Object.fromEntries(Object.entries(state ?? {}).filter(([k]) => k.startsWith(`${key}/`)).map(([k, v]) => [k.slice(`${key}/`.length), v]));

export function chatCopyText(m: ChatMessage, withState = true): string {
  const state = withState ? m.ui?.uiState : undefined;
  const parts = m.turnContent
    ? m.turnContent.flatMap((block, i) => block.type === "text" ? [{ text: block.text, state: scopedState(state, block.partId ?? i) }] : block.type === "visual" ? [{ text: block.payload.openui ?? block.fallbackText, state: scopedState(state, block.partId) }] : [])
    : [{ text: m.text, state: state ?? {} }];
  return parts.map(({ text, state: partState }) => m.role === "assistant" && isOpenUiProgram(text) ? openUiText(text, partState) || text : text).join("\n\n");
}

export function chatEmbedsCard(m: ChatMessage, cardId: string): boolean {
  if (m.role !== "assistant") return false;
  const state = m.ui?.uiState;
  if (m.ui?.openui && openUiEmbedsCard(m.ui.openui, cardId, state, true)) return true;
  return m.turnContent ? m.turnContent.some((block, i) => {
    if (block.type === "text") return openUiEmbedsCard(block.text, cardId, scopedState(state, block.partId ?? i));
    return block.type === "visual" && !!block.payload.openui && openUiEmbedsCard(block.payload.openui, cardId, scopedState(state, block.partId), true);
  }) : openUiEmbedsCard(m.text, cardId, state);
}

export const isBackgroundMessage = (m: ChatMessage) => !!m.fleetWake || (m.role === "assistant" && !chatCopyText(m).trim() && !m.ui?.openui && !m.turnContent?.some((b) => b.type === "visual"));
