// A pi input can span many tool turns. Reaching maxTurns ends that input, not the card.
export const workerNudge = "End this turn with a fleet-worker report: done with the commit, local results, and host-only checks; blocked/needs-decision if implementation cannot proceed; or paused with --until for an outside wait. Otherwise keep working in this conversation.";
const continuationBudget = 3;

type Settlement = { status: string; reason?: string; detail?: unknown };
type Decision = { action: "stop" | "fail"; message: string } | { action: "continue"; message: string; delayMs: number };

export function workerSettlement(turn: Settlement, continuations: number, transientRetries = 0): Decision {
  const detail = typeof turn.detail === "string" ? turn.detail : JSON.stringify(turn.detail);
  const message = turn.status === "done" ? "Worker replied without a handoff or tracked wait" : `Worker turn ended ${turn.status} (${turn.reason ?? "unknown reason"}${detail ? `: ${detail}` : ""})`;
  const progress = turn.status === "done" || (turn.status === "unanswered" && turn.reason === "turn_limit");
  const transient = turn.status === "unanswered" && (turn.reason === "model_error" || turn.reason === "run_failed") && /\b(?:408|429|5\d\d|overloaded|unavailable|econnreset|etimedout|timeout)\b|rate.?limit|timed out|connection reset|fetch failed|temporar(?:y|ily)/i.test(detail ?? "");
  if ((!progress && !transient) || (transient && transientRetries >= continuationBudget)) return { action: "fail", message };
  if (turn.status === "done" && continuations >= continuationBudget) return { action: "stop", message: `${message}; continuation budget exhausted. Review the worker's progress.` };
  return { action: "continue", message, delayMs: transient ? 1000 * 2 ** transientRetries : 0 };
}
