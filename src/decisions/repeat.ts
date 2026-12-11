import type { VisualInput } from "../axi/engine.ts";
import type { CardAction } from "../board/types.ts";
import { openUiText } from "../ui/openuiSpec.ts";

const approvalLabel = /^(approve|decline|reject|merge|ship|sign[ -]off)\b/iu;
const approvalQuestion = /\b(?:approv(?:e|al)|sign[ -]off|green[ -]?light|ready to merge|plan review)\b|\b(?:merge|ship)\b.{0,80}(?:\bPR\b|\bpull request\b|\?)/iu;
const visualApprovalQuestion = /\b(?:approve|sign[ -]off on)\s+(?:(?:this|the|proposed)\s+)?(?:merge|plan|PR\b|pull request)|\b(?:approve|merge)\s+PR\s*#?\d+/iu;

export function isCardApproval(title: string, summary: string, actions: readonly CardAction[] = [], visualText = ""): boolean {
  return approvalQuestion.test(`${title}\n${summary}`) || visualApprovalQuestion.test(visualText)
    || actions.some((action) => action.effect === "approve" || action.effect === "decline" || approvalLabel.test(action.label.trim()));
}

export function decisionVisualText(openui?: string, canvas?: VisualInput["canvas"]): string {
  const canvasText = canvas?.source
    .replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1>/giu, "")
    .matchAll(canvas.kind === "html" ? />\s*([^<]+)\s*</gu : />\s*([^<{]+)\s*<|(["'`])((?:\\[\s\S]|(?!\2)[^\\])*)\2/gu);
  const parts = [openui ? openUiText(openui) : "", canvas?.title ?? "", canvas?.summary ?? ""];
  let remaining = 4000;
  for (const match of canvasText ?? []) {
    const text = (match[1] ?? match[3] ?? "").replace(/\s+/gu, " ").trim();
    if (!text || !/[\p{L}\p{N}]/u.test(text)) continue;
    parts.push(text.slice(0, remaining));
    remaining -= text.length + 1;
    if (remaining <= 0) break;
  }
  return parts.filter(Boolean).join("\n").slice(0, 4000);
}
