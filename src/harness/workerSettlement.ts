// A pi input can span many tool turns. Reaching maxTurns ends that input, not the card.
export const workerNudge = "Continue the task from your current progress. If verified and done, end your report with FLEET_DONE on its own line; if blocked, use fleet-worker handoff.";
const continuationBudget = 3;

type Settlement = { status: string; reason?: string; detail?: unknown };
type Decision = { action: "finish" | "hold" | "fail"; message: string } | { action: "continue"; message: string; delayMs: number };

export function workerSettlement(turn: Settlement, reply: string, continuations: number): Decision {
  if (turn.status === "done" && /(?:^|\n)FLEET_DONE$/.test(reply.trimEnd())) return { action: "finish", message: "" };
  const detail = typeof turn.detail === "string" ? turn.detail : JSON.stringify(turn.detail);
  const message = turn.status === "done" ? "Worker replied without signaling completion" : `Worker turn ended ${turn.status} (${turn.reason ?? "unknown reason"}${detail ? `: ${detail}` : ""})`;
  const progress = turn.status === "done" || (turn.status === "unanswered" && turn.reason === "turn_limit");
  const transient = turn.status === "unanswered" && (turn.reason === "model_error" || turn.reason === "run_failed") && /\b(?:408|429|5\d\d|overloaded|unavailable|econnreset|etimedout|timeout)\b|rate.?limit|timed out|connection reset|fetch failed|temporar(?:y|ily)/i.test(detail ?? "");
  if ((!progress && !transient) || (transient && continuations >= continuationBudget)) return { action: "fail", message };
  if (continuations >= continuationBudget) return { action: "hold", message: `${message}; continuation budget exhausted. Review the worker's progress.` };
  return { action: "continue", message, delayMs: transient ? 1000 * 2 ** continuations : 0 };
}
