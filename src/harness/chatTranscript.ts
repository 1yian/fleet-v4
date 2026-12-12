import { parseDecisionMarkers } from "./decisionMarkers.ts";
import type { ChatMessage } from "./runtime.ts";

export const chatCopyText = (m: ChatMessage) => m.text?.trim() ? m.text : m.turnContent?.flatMap((b) => b.type === "text" ? [b.text] : []).join("\n\n") ?? "";

export const isBackgroundMessage = (m: ChatMessage) => !!m.fleetWake || (m.role === "assistant" && !chatCopyText(m).trim() && !m.ui?.openui && !m.ui?.canvas && !m.turnContent?.some((b) => b.type === "visual"));

const isChatReply = (m: ChatMessage) => m.role === "assistant" && !isBackgroundMessage(m) && !/-steer-\d+-a$/u.test(m.id);

export function previousChatReplyTs(history: readonly ChatMessage[], start: number): number | undefined {
  for (let i = start - 1; i >= 0; i--) {
    const row = history[i]!;
    if (isChatReply(row)) return row.ts;
  }
  return undefined;
}

export function* chatReplyDecisionRefs(messages: readonly ChatMessage[], after?: number) {
  for (const msg of messages) {
    if (!isChatReply(msg)) continue;
    const sources = msg.turnContent ? msg.turnContent.flatMap((b) => b.type === "text" ? [b.text] : []) : [msg.text];
    const refs = new Set(sources.flatMap((text) => parseDecisionMarkers(text).markers.map(({ cardId }) => cardId)));
    if (refs.size) yield { msg, refs, after };
    after = msg.ts;
  }
}
