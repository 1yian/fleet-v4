import type { Root } from "mdast";
import { chatReplyDecisionRefs } from "../../src/harness/chatTranscript.ts";
import { parseDecisionMarkers } from "../../src/harness/decisionMarkers.ts";
import type { CaptainDecision, Card, ChatMessage } from "./types.ts";

export interface ResolvedDecision extends CaptainDecision {
  readonly resolved: boolean;
  readonly pending: boolean;
}

export function placeDecisions(rawText: string, getDecision: (id: string) => ResolvedDecision | undefined) {
  const { text, markers } = parseDecisionMarkers(rawText);
  const placements = new Map<string, ResolvedDecision>();
  const replacements: Array<{ start: number; end: number; token: string }> = [];
  let prefix = "\uE000";
  while (text.includes(prefix)) prefix += "\uE000";
  for (const { cardId, start, end } of markers) {
    const decision = getDecision(cardId);
    if (!decision) continue;
    const token = `${prefix}${decision.seq}\uE001`;
    placements.set(token, decision);
    replacements.push({ start, end, token });
  }
  if (!replacements.length) return;

  const tokens = new RegExp(`(${prefix}\\d+\uE001)`, "u");
  const plugin = () => (tree: Root) => {
    tree.children = tree.children.flatMap<Root["children"][number]>((block) => {
      if (block.type !== "paragraph") return [block];
      const result: Root["children"] = [];
      let children: typeof block.children = [];
      const flush = () => {
        if (children.some((node) => node.type !== "text" || node.value.trim())) result.push({ ...block, children });
        children = [];
      };
      for (const node of block.children) {
        if (node.type !== "text") { children.push(node); continue; }
        for (const value of node.value.split(tokens)) {
          if (placements.has(value)) {
            flush();
            result.push({ type: "paragraph", children: [], data: { hName: "div", hProperties: { fleetDecision: value } } });
          } else if (value) children.push({ ...node, value });
        }
      }
      if (!result.length) return [block];
      flush();
      return result;
    });
  };
  let source = "", offset = 0;
  for (const { start, end, token } of replacements) {
    source += text.slice(offset, start) + token;
    offset = end;
  }
  return { text: source + text.slice(offset), placements, plugin };
}

export function bindInlineDecisions(params: {
  readonly mateId: string;
  readonly messages: readonly ChatMessage[];
  readonly cards: readonly Card[];
  readonly captainDecisions: readonly CaptainDecision[];
  readonly firstMessage?: ChatMessage;
  readonly previousReplyTs?: number;
}): {
  readonly inlineByMessage: Map<string, Map<string, ResolvedDecision>>;
  readonly floating: ResolvedDecision[];
} {
  const { mateId, messages, cards, captainDecisions, firstMessage, previousReplyTs } = params;
  const scoped = captainDecisions.filter(({ card }) => mateId === "firstmate" || card.mate === mateId);
  const latestSeq = new Map(scoped.map(({ card, seq }) => [card.id, seq]));
  const liveCards = new Map(cards.map((c) => [c.id, c]));
  const all: ResolvedDecision[] = scoped.map((decision) => {
    const { seq, card } = decision;
    const current = liveCards.get(card.id);
    const pending = latestSeq.get(card.id) === seq && current?.state === "held" && current.holder === "captain" && current.cardUi?.promptId === card.cardUi?.promptId;
    return { ...decision, card: pending ? current! : card, resolved: !pending, pending };
  });

  const claimed = new Set<number>();
  const inlineByMessage = new Map<string, Map<string, ResolvedDecision>>();
  if (mateId === "firstmate") for (const { msg, refs, after } of chatReplyDecisionRefs(messages, previousReplyTs)) {
    const bound = new Map<string, ResolvedDecision>();
    for (const cardId of refs) {
      const latest = all.findLast((d) => d.card.id === cardId && (after === undefined || d.ts > after) && d.ts <= msg.ts);
      if (latest?.emitted) {
        claimed.add(latest.seq);
        bound.set(cardId, latest);
      }
    }
    if (bound.size) inlineByMessage.set(msg.id, bound);
  }

  const since = firstMessage?.ts ?? Infinity;
  const floating = all.filter((d) => !claimed.has(d.seq) && (d.pending || d.ts >= since));
  return { inlineByMessage, floating };
}
