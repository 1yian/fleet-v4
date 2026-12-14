import { isOpenUiProgram, openUiText } from "../ui/openIntelligentUi.tsx";
import type { ChatMessage } from "./runtime.ts";

export function chatCopyText(m: ChatMessage): string {
  const text = m.turnContent?.flatMap((block) => block.type === "text" ? [block.text] : block.type === "visual" ? [block.payload.openui ?? block.fallbackText] : []) ?? [m.text];
  return text.map((part) => m.role === "assistant" && isOpenUiProgram(part) ? openUiText(part) || part : part).join("\n\n");
}

export const isBackgroundMessage = (m: ChatMessage) => !!m.fleetWake || (m.role === "assistant" && !chatCopyText(m).trim() && !m.ui?.openui && !m.turnContent?.some((b) => b.type === "visual"));
