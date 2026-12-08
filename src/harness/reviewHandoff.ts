import type { CardStore } from "../board/store.ts";
import type { Card, VerifySummary } from "../board/types.ts";

import { reviewSummary } from "../runner/reviewVerdict.ts";

// Only hold (and notify) once automatic findings/proof routing is exhausted.
export function holdVerificationFailure(cards: CardStore, builder: Card, verify: VerifySummary, reason: string, initiatedBy?: string) {
  cards.hold(builder.id, builder.mate, { by: "system:verify", reason, initiatedBy,
    wakeNote: `${builder.id} ${verify.verdict ? reviewSummary(verify.verdict) : reason}`,
  });
}

const RULES = "Double-check each finding against actual callers before fixing it. Check sibling sites for the same broken invariant. Make the smallest correction to the defect class, not new machinery. Verify the changed area, commit, and report the new head. Respect captain decisions; never implement declined findings or re-ask answered questions.";
const BY = "system:review-fix";

function send(cards: CardStore, builder: Card, head: string, instruction: string) {
  const entries = cards.listEntries(builder.id);
  if (entries.some((e) => e.by === BY && e.meta?.["sentHead"] === head)) return false;
  cards.addEntry(builder.id, { by: BY, kind: "status", text: [RULES, instruction, "Review and decision history:", ...entries.filter((e) => e.by === "system:review" || e.by === "captain").map((e) => `${e.by}: ${e.text}`)].join("\n"), meta: { sentHead: head } });
  cards.queue(builder.id, { resetAttempts: true });
  return true;
}

export function reviewDecision(cards: CardStore, builder: Card) {
  return cards.list({ mate: builder.mate }).find((c) => c.branchFrom === builder.id && c.createdBy === "system:review-question");
}
export function routeFindings(cards: CardStore, builder: Card, verify: VerifySummary) {
  const v = verify.verdict;
  if (v?.code !== "findings") return false;
  const answered = new Set(cards.listEntries(builder.id).filter((e) => e.by === "captain").flatMap((e) => Array.isArray(e.meta?.["reviewIds"]) ? e.meta["reviewIds"] : []));
  const asks = v.findings.filter((f) => f.action === "ask-user" && !answered.has(f.id));
  if (asks.length) {
    const question = reviewDecision(cards, builder) ?? cards.create({ mate: builder.mate, initiativeId: builder.initiativeId, initiativeSource: "auto", branchFrom: builder.id, title: `Review questions: ${builder.title}`, body: `Captain decisions for ${builder.id}`, state: "held", createdBy: "system:review-question" });
    cards.hold(builder.id, builder.mate, { by: "system:review", initiatedBy: builder.mate, reason: `Waiting for captain decision on ${question.id}.` });
    cards.hold(question.id, "captain", { by: "system:review", reason: "Review needs a captain decision.", cardUi: { summary: `Review at ${v.head}:\n${asks.map((f) => `${f.id} (${f.file}:${f.line}): ${f.text}`).join("\n")}`, actions: [{ id: "review-accept", label: "Apply findings", style: "primary", effect: "reply", isDefault: true, declines: false }, { id: "review-decline", label: "Decline findings", style: "secondary", effect: "reply", isDefault: false, declines: false }], uiState: {} } });
    cards.enqueueSystemWake(builder.mate, "review.question", `${builder.id}: Captain decision pending for ${asks.map((f) => f.id).join(", ")}.`, { cardId: builder.id });
    return true;
  }
  const fixes = v.findings.filter((f) => f.action === "auto-fix" && !answered.has(f.id));
  return fixes.length > 0 && send(cards, builder, v.head, `Auto-fix findings (verbatim):\n${JSON.stringify(fixes)}`);
}

export function resolveReviewQuestion(cards: CardStore, question: Card, answer: string) {
  const builder = question.createdBy === "system:review-question" && question.branchFrom ? cards.get(question.branchFrom) : null;
  const v = builder?.verify?.verdict;
  if (!builder || !v || !question.cardUi?.actions.some((a) => a.id === "review-accept")) return false;
  const already = new Set(cards.listEntries(builder.id).flatMap((e) => Array.isArray(e.meta?.["reviewIds"]) ? e.meta["reviewIds"] : []));
  const ids = v.findings.filter((f) => f.action === "ask-user" && !already.has(f.id)).map((f) => f.id);
  cards.addEntry(builder.id, { by: "captain", kind: "answer", text: `Review decision for ${ids.join(", ")}: ${answer}`, meta: { reviewIds: ids, head: v.head } });
  cards.closeCard(question.id, answer, "captain");
  if (builder.state !== "done" && builder.state !== "canceled") send(cards, builder, v.head, `Apply only these auto-fixes: ${JSON.stringify(v.findings.filter((f) => f.action === "auto-fix" && !already.has(f.id)))}. For ${ids.join(", ")} act only as directed: ${answer}`);
  return true;
}
