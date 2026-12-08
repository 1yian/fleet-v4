import { expect, test } from "bun:test";
import { workerSettlement as decide } from "./workerSettlement.ts";

test("25 tool turns are progress, not a failed attempt", () => {
  const turn = { status: "unanswered", reason: "turn_limit", detail: "25 turns" };
  expect(decide(turn, "", 0)).toEqual({ action: "continue", delayMs: 0, message: "Worker turn ended unanswered (turn_limit: 25 turns)" });
  expect(decide(turn, "", 1000).action).toBe("continue");
});

test("only an explicit final completion requests landing", () => {
  const turn = { status: "done" };
  expect(decide(turn, "Tests next", 0).action).toBe("continue");
  expect(decide(turn, "Tests next", 1000).action).toBe("continue");
  expect(decide(turn, "Tests passed\nFLEET_DONE\n", 3).action).toBe("finish");
});

test("transient provider failures back off within a bounded budget", () => {
  for (const reason of ["model_error", "run_failed"]) {
    const turn = { status: "unanswered", reason, detail: "HTTP 503" };
    for (const step of [0, 1, 2]) expect(decide(turn, "", step)).toMatchObject({ action: "continue", delayMs: 1000 * 2 ** step });
    expect(decide(turn, "", 3).action).toBe("fail");
  }
});

test("other unanswered reasons surface rather than nudge or land", () => {
  for (const reason of ["aborted", "model_error", "no_model", "restart_limit", "reset"]) {
    expect(decide({ status: "unanswered", reason }, "FLEET_DONE", 0)).toEqual({ action: "fail", message: `Worker turn ended unanswered (${reason})` });
  }
});
