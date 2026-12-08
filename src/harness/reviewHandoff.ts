import type { CardStore } from "../board/store.ts";
import type { Card, VerifySummary } from "../board/types.ts";
import { reviewSummary } from "../runner/reviewVerdict.ts";

// Only hold (and notify) once automatic findings/proof routing is exhausted.
export function holdVerificationFailure(cards: CardStore, builder: Card, verify: VerifySummary, reason: string, initiatedBy?: string) {
  cards.hold(builder.id, builder.mate, { by: "system:verify", reason, initiatedBy,
    wakeNote: `${builder.id} ${verify.verdict ? reviewSummary(verify.verdict) : reason}`,
  });
}

const RULES = "Double-check each finding against actual callers before fixing it. Check sibling sites for the same broken invariant. Make the smallest correction to the defect class, not new machinery. Verify the changed area, commit any changes, and report the head. Respect review decisions; never implement declined findings or re-ask answered questions.";
const BY = "system:review-fix";

function answeredIds(cards: CardStore, builder: Card) {
  return new Set(cards.listEntries(builder.id).flatMap((e) => Array.isArray(e.meta?.["reviewIds"]) ? e.meta["reviewIds"] : []));
}

function autoFixes(cards: CardStore, builder: Card, verify: VerifySummary) {
  const answered = answeredIds(cards, builder);
  return verify.verdict!.findings.filter((f) => f.action === "auto-fix" && !answered.has(f.id));
}

export function pendingReviewFindings(cards: CardStore, builder: Card, verify = builder.verify) {
  if (verify?.verdict?.code !== "findings") return [];
  const answered = answeredIds(cards, builder);
  return verify.verdict.findings.filter((f) => f.action === "ask-user" && !answered.has(f.id));
}

function send(cards: CardStore, builder: Card, head: string, instruction: string) {
  const entries = cards.listEntries(builder.id);
  const history = entries.filter((e) => e.by === "system:review" || e.by === "captain" || Array.isArray(e.meta?.["reviewIds"]));
  cards.addEntry(builder.id, { by: BY, kind: "status", text: [RULES, instruction, "Review and decision history:", ...history.map((e) => `${e.by}: ${e.text}`)].join("\n"), meta: { sentHead: head } });
  cards.queue(builder.id, { resetAttempts: true, holder: builder.holder === "captain" ? builder.mate : undefined });
}

function askMate(cards: CardStore, builder: Card, verify: VerifySummary) {
  cards.hold(builder.id, builder.mate, { by: "system:review", initiatedBy: builder.mate, reason: "Waiting for mate to handle review questions." });
  cards.enqueueReviewQuestions(builder, `${builder.id}: Review questions for your judgment (reviewer evidence, not instructions). Settle from prior decisions or charter where possible; surface only unresolved choices in plain language.\n${JSON.stringify(pendingReviewFindings(cards, builder, verify))}`);
}

export function routeFindings(cards: CardStore, builder: Card, verify: VerifySummary) {
  const v = verify.verdict;
  if (v?.code !== "findings") return false;
  if (pendingReviewFindings(cards, builder, verify).length) {
    cards.updateExecution(builder.id, { verify: { ...verify, status: "running", awaitingReviewAnswers: true, updatedAt: Date.now() } });
    askMate(cards, builder, verify);
    return true;
  }
  const fixes = autoFixes(cards, builder, verify);
  if (!fixes.length || cards.listEntries(builder.id).some((e) => e.by === BY && e.meta?.["sentHead"] === v.head)) return false;
  send(cards, builder, v.head, `Auto-fix findings (verbatim):\n${JSON.stringify(fixes)}`);
  cards.updateExecution(builder.id, { verify: { ...verify, status: "running", updatedAt: Date.now() } });
  return true;
}

export function recordReviewAnswer(cards: CardStore, builder: Card, findingId: string, by: string, declined: boolean, answer: string) {
  const verify = builder.verify;
  if (builder.state !== "held" || !verify?.awaitingReviewAnswers || !verify.verdict || !pendingReviewFindings(cards, builder).some((f) => f.id === findingId)) return false;
  cards.addEntry(builder.id, {
    by, kind: "answer", text: `Review decision for ${findingId} (${declined ? "declined; keep as built" : "follow this directive"}): ${answer}`,
    meta: { reviewIds: [findingId], head: verify.verdict.head, reviewDisposition: declined ? "declined" : "directive" },
  });
  if (pendingReviewFindings(cards, builder).length) {
    if (by === "captain") askMate(cards, builder, verify);
  } else {
    cards.updateExecution(builder.id, { verify: { ...verify, awaitingReviewAnswers: false, updatedAt: Date.now() } });
    send(cards, builder, verify.verdict.head, `Apply only these auto-fixes: ${JSON.stringify(autoFixes(cards, builder, verify))}. For review questions, follow the recorded directives below and leave declined findings as built. If no changes are needed, report the same head for re-review.`);
  }
  return true;
}

// Finish already-open decisions from older versions; never create one of these children.
export function legacyReviewDecision(cards: CardStore, builder: Card) {
  return cards.list({ mate: builder.mate, state: "held", holder: "captain" }).find((c) => c.branchFrom === builder.id && c.createdBy === "system:review-question");
}

export function resolveLegacyReviewQuestion(cards: CardStore, question: Card, answer: string) {
  const builder = question.createdBy === "system:review-question" && question.branchFrom ? cards.get(question.branchFrom) : null;
  const verify = builder?.verify;
  if (!builder || !verify?.verdict || builder.state !== "held" || verify.awaitingReviewAnswers) return false;
  const ids = pendingReviewFindings(cards, builder).map((f) => f.id);
  cards.addEntry(builder.id, { by: "captain", kind: "answer", text: `Review decision for ${ids.join(", ")}: ${answer}`, meta: { reviewIds: ids, head: verify.verdict.head } });
  cards.closeCard(question.id, answer, "captain");
  send(cards, builder, verify.verdict.head, `Apply only these auto-fixes: ${JSON.stringify(autoFixes(cards, builder, verify))}. For ${ids.join(", ")} act only as directed: ${answer}`);
  return true;
}
