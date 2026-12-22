import { chatOpenUi, openUiText } from "../ui/openIntelligentUi.tsx";
import type { ChatMessage } from "./runtime.ts";

const scopedState = (state: Record<string, unknown> | undefined, key: string | number) =>
  Object.fromEntries(Object.entries(state ?? {}).filter(([k]) => k.startsWith(`${key}/`)).map(([k, v]) => [k.slice(`${key}/`.length), v]));

export function chatCopyText(m: ChatMessage, withState = true): string {
  const state = withState ? m.ui?.uiState : undefined;
  const parts = m.turnContent
    ? m.turnContent.flatMap((block, i) => block.type === "text" ? [{ text: block.text, state: scopedState(state, block.partId ?? i) }] : block.type === "visual" ? [{ text: block.payload.openui ?? block.fallbackText, state: scopedState(state, block.partId) }] : [])
    : [{ text: m.text, state: state ?? {} }];
  return parts.map(({ text, state: partState }) => {
    const code = m.role === "assistant" && chatOpenUi(text);
    return code ? openUiText(code, partState) || text : text;
  }).join("\n\n");
}

export const browserHandoffMessageId = (cardId: string) => `browser-${cardId}`;

export const isBackgroundMessage = (m: ChatMessage) => !!m.fleetWake || (m.role === "assistant" && !chatCopyText(m).trim() && !m.ui?.openui && !m.turnContent?.some((b) => b.type === "visual"));
