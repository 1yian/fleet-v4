import { describe, expect, test } from "bun:test";
import { encode } from "@toon-format/toon";
import { fleetToolActions } from "./chatActions.ts";
import { runAxi, type AxiBackend } from "./engine.ts";

const run = (input: string, output = "", status: "running" | "done" | "error" = "done", surface: "worker" | "mate" = "worker") => fleetToolActions({ name: "bash", input, output, status }, surface);
const reply = (...results: Record<string, unknown>[]) => results.map((r) => encode(r)).join("\n");

describe("Fleet shell chips", () => {
  test("uses structured dispatch data and supports legacy dispatch replies", () => {
    const input = `fleet dispatch --project my-app --title 'Fix; retry && resume' --body "Line one\nLine two" --rigor careful`;
    expect(run(input, reply({ status: "dispatched", card: "c-12", title: "Fix; retry && resume", host: "laptop", rigor: "careful" })).actions[0]).toMatchObject({ text: "Dispatched c-12: Fix; retry && resume on laptop (careful)", cardId: "c-12" });
    const legacy = { status: "dispatched", message: 'Created card c-12 (running, holder=worker, title="Generated title", machine=laptop).' };
    expect(run(`fleet dispatch --body='a task'`, reply(legacy)).actions[0]?.text).toBe("Dispatched c-12: Generated title on laptop");
  });

  test("close and cancel support quoted multiline flags, escaped quotes and equals", () => {
    const input = `fleet close c-15 --result="Tests passed; \\"ready\\"\n${"x".repeat(80)}"; fleet cancel c-13 --reason 'Replaced\nby c-14'`;
    const { actions } = run(input, reply({ status: "done", card: "c-15" }, { status: "canceled", card: "c-13" }));
    expect(actions[0]?.text.startsWith('Closed c-15: Tests passed; "ready" ')).toBe(true);
    expect(actions[0]?.text.endsWith("…")).toBe(true);
    expect(actions[0]?.text.length).toBe("Closed c-15: ".length + 60);
    expect(actions[1]?.text).toBe("Canceled c-13: Replaced by c-14");
    expect(run("fleet close c-15 --result 'no change'", reply({ status: "already_done", card: "c-15" })).actions[0]?.text).toBe("Already closed c-15");
  });

  test("skips heredoc bodies, including heredocs inside command substitutions", () => {
    const script = `cat >task.md <<'TASK'\nfleet close c-999 --result bad\nTASK\nfleet dispatch --body "$(cat task.md)" --title "New task" && fleet emit --title 'Choose' --summary="$(cat <<'SUMMARY'\nPlease choose (before Wednesday).\nfleet cancel c-999 --reason nope\nSUMMARY\n)"`;
    const { actions, hasOtherCommands } = run(script, reply({ status: "dispatched", card: "c-1" }, { status: "surfaced", card: "c-2" }));
    expect(hasOtherCommands).toBe(true);
    expect(actions.map((a) => [a.text, a.cardId])).toEqual([["Dispatched c-1: New task", "c-1"], ["Asked captain: Choose", "c-2"]]);
    expect(run(`fleet close c-15 --result="$(cat task.md)"`, reply({ status: "done", card: "c-15", result: "Resolved\nfrom file" })).actions[0]?.text).toBe("Closed c-15: Resolved from file");
  });

  test("merge shows live, merged, pending, and failed states", () => {
    const input = "fleet merge c-4";
    expect(run(input, "", "running").actions[0]).toMatchObject({ text: "Merging c-4…", tone: "running" });
    expect(run(input, reply({ status: "merged", card: "c-4", branch: "main" })).actions[0]?.text).toBe("Merged c-4 into main");
    expect(run(input, reply({ status: "ok", card: "c-4", message: "Landed verified abc123 onto main." })).actions[0]?.text).toBe("Merged c-4 into main");
    expect(run(input, reply({ status: "pending", card: "c-4", message: "Waiting on captain." })).actions[0]?.tone).toBe("quiet");
    expect(run(input, reply({ status: "failed", card: "c-4", message: "Verification failed" })).actions[0]).toMatchObject({ text: "Fleet merge c-4 failed: Verification failed", tone: "error" });
  });

  test("needs supports repeatable CSV flags and uses the updated dependency list", () => {
    const input = "fleet needs --add=c-3,c-4 c-9 --add c-5";
    expect(run(input, reply({ status: "updated", card: "c-9" })).actions[0]?.text).toBe("c-9 now waits on c-3, c-4, c-5");
    expect(run(input, reply({ status: "updated", card: "c-9", needs: ["c-2", "c-3", "c-4", "c-5"] })).actions[0]?.text).toBe("c-9 now waits on c-2, c-3, c-4, c-5");
  });

  test.each([
    ["add-repo --source '~/code/my-app'", "my-app", "Added project my-app", "projects"],
    ["update-repo --id my-app --startup_script=\"$(cat script.sh)\"", "my-app", "Updated project my-app (startup script)", "projects"],
    ["remove-repo --id my-app", "my-app", "Removed project my-app", "projects"],
    ["add-machine --ssh-target user@host", "host", "Added machine host", "machines"],
    ["remove-machine --id host", "host", "Removed machine host", "machines"],
    ["add_lane --name Infrastructure", "infra", "Saved lane infra", "lanes"],
    ["remove-lane --id infra", "infra", "Removed lane infra", "lanes"],
    ["update-charter --id infra --charter 'New charter'", "infra", "Updated charter for infra", "lanes"],
  ])("formats and links setup %s", (input, id, text, settings) => {
    const output = reply({ status: "ok", id, action: input.split(" ")[0]?.replaceAll("-", "_") });
    for (const surface of ["worker", "mate"] as const) {
      expect(run(`fleet setup ${input}`, output, "done", surface).actions[0]).toMatchObject({ text, targetId: id, settings });
    }
  });

  test.each([
    "fleet", "fleet cards", "fleet card c-15", "fleet view c-15", "fleet status --probe", "fleet queue",
    "fleet skill", "fleet skill code-review", "fleet ui --guide", "fleet-worker ui --guide=TRUE",
    "fleet --help", "fleet emit --help", "fleet setup add-repo -h", "fleet trigger add --repeat --help",
    "fleet review", "fleet review c-15", "fleet trigger", "fleet trigger ls", "fleet trigger show t-1",
    "fleet wait", "fleet wait ls", "fleet wait c-15", "fleet setup scan-repos", "fleet setup scan-machines",
    "fleet-worker", "fleet-worker card --full", "fleet-dreamer status",
  ])("keeps %s out of the transcript, including while running or on error", (input) => {
    for (const surface of ["worker", "mate"] as const) {
      expect(run(input, "", "running", surface).actions).toEqual([]);
      expect(run(input, "status: ok", "done", surface).actions).toEqual([]);
      expect(run(input, "error: unavailable", "error", surface).actions).toEqual([]);
    }
  });

  test.each([
    ["fleet dispatch --title Task", { status: "dispatched", card: "c-1" }],
    ["fleet close c-1", { status: "done", card: "c-1" }],
    ["fleet cancel c-1", { status: "canceled", card: "c-1" }],
    ["fleet merge c-1", { status: "merged", card: "c-1" }],
    ["fleet decide --title Choose", { status: "surfaced", card: "c-1" }],
    ["fleet needs c-1 --add c-2", { status: "updated", card: "c-1", needs: ["c-2"] }],
    ["fleet wait c-1 --on Later", { card: "c-1", wait: { reason: "Later" } }],
    ["fleet escalate c-1", { status: "escalated", card: "c-1" }],
    ["fleet return c-1", { status: "returned", card: "c-1" }],
    ["fleet review c-1 --finding f-1 --fix", { status: "updated", card: "c-1" }],
    ["fleet ui c-1 --html '<p>Evidence</p>'", { status: "attached", card: "c-1" }],
    ["fleet trigger pause t-1", { id: "t-1", op: "pause" }],
    ["fleet initiative c-1 --name Example", { card: "c-1", initiative: "Example" }],
    ["fleet-worker handoff --summary Blocked", { status: "handed_off", card: "c-1" }],
    ["fleet-dreamer alert --summary Notice", { status: "ok" }],
  ] as const)("keeps %s out of mate chips but preserves worker actions", (input, output) => {
    expect(run(input, "", "running", "mate")).toMatchObject({ actions: [], hasHiddenFleetCalls: true });
    expect(run(input, reply(output), "done", "mate").actions).toEqual([]);
    expect(run(input, "error: unavailable", "error", "mate").actions).toEqual([]);
    expect(run(input, reply(output)).actions).toHaveLength(1);
  });

  test("pairs setup with its own reply after suppressed commands in mate chat", () => {
    const result = run("fleet cards; fleet close c-1; fleet setup update-repo --id cleo", reply(
      { cards: "0 open cards" }, { error: "No such card" }, { status: "ok", action: "update_repo", id: "cleo" },
    ), "done", "mate");
    expect(result).toMatchObject({ actions: [{ text: "Updated project cleo", settings: "projects", targetId: "cleo" }], hasHiddenFleetCalls: true });
  });

  test("consumes read-only results without hiding subsequent actions in a shell chain", () => {
    const input = `fleet status && fleet card c-15; fleet cards\nfleet-worker card --full\nfleet queue; fleet trigger show t-1; fleet wait ls; fleet review\nfleet-worker handoff --summary 'Needs review'`;
    const output = reply({ status: "healthy", server: "http://localhost" }, { card: { id: "c-15" }, body: "Body" }, { cards: "0 open cards" }, { card: { id: "c-20" } }, { queue: [] }, { trigger: { id: "t-1" }, log: [] }, { waits: [] }, { reviews: [] }, { status: "handed_off", card: "c-20" });
    expect(run(input, output).actions.map((a) => a.text)).toEqual(["Handed off c-20: Needs review"]);
    expect(run("fleet card c-99; fleet close c-1 --result ok", "error: No such card\nstatus: done\ncard: c-1").actions.map((a) => a.text)).toEqual(["Closed c-1: ok"]);
    expect(run("fleet card c-99 && fleet close c-1 --result ok", "error: No such card", "error").actions).toMatchObject([{ text: "Fleet close c-1", tone: "quiet" }]);
  });

  test("parses literal TOON with a message before status and quoted punctuation", () => {
    const output = 'cards: 0 open cards\nmessage: "Created card c-86 (running, holder=worker, title=\\"Fix: parsing\\", machine=laptop)."\nstatus: ok\n';
    expect(run("fleet cards; fleet dispatch --body task", output).actions).toMatchObject([
      { text: "Dispatched c-86: Fix: parsing on laptop", cardId: "c-86", tone: "normal" },
    ]);
    expect(run("fleet merge c-86", 'message: "Landed verified abc123 onto main."\r\nstatus: ok\r\n').actions[0]?.text).toBe("Merged c-86 into main");
  });

  test.each([
    ["wait c-1 --on 'Check later'", "card: c-1\nwait:\n  reason: Check later", "Set wait for c-1: Check later"],
    ["wait --clear c-1", "card: c-1\nwait: cleared", "Cleared wait for c-1"],
    ["escalate c-1", "status: escalated\ncard: c-1\nholder: captain", "Escalated c-1: captain"],
    ["return c-1 --summary 'Go ahead'", "status: returned\ncard: c-1\nholder: firstmate", "Returned c-1: firstmate"],
    ["review c-1 --finding f-1 --decline 'By design'", "status: updated\ncard: c-1\nmessage: Recorded decision for f-1.", "Recorded review decision for c-1"],
    ["trigger add --when 9am", "trigger:\n  id: t-1\n  state: active", "Added trigger t-1"],
    ["trigger pause t-1", "id: t-1\nop: pause", "Paused trigger t-1"],
    ["trigger rm t-1", "id: t-1\nop: rm", "Removed trigger t-1"],
  ])("keeps the outcome for %s", (input, output, text) => {
    expect(run(`fleet ${input}`, "", "running").actions[0]?.tone).toBe("running");
    expect(run(`fleet ${input}`, output).actions[0]?.text).toBe(text);
  });

  test("uses a neutral action label when successful shell output cannot be parsed", () => {
    expect(run("fleet dispatch --body task", "unexpected stdout").actions).toMatchObject([{ text: "Fleet dispatch", tone: "quiet" }]);
  });

  test("pairs individual chain results without claiming that skipped steps succeeded", () => {
    const input = "fleet close c-1 --result ok; fleet cancel c-2 --reason obsolete && fleet merge c-3";
    const output = reply({ status: "done", card: "c-1" }, { error: "Card c-2 was not found." });
    expect(run(input, output, "error").actions.map((a) => [a.text, a.tone])).toEqual([
      ["Closed c-1: ok", "normal"], ["Fleet cancel c-2 failed: Card c-2 was not found.", "error"], ["Fleet merge c-3", "quiet"],
    ]);
    expect(run("fleet close c-9 --result ok", "<harness>\n[error] Command exited with code 127\n</harness>", "error").actions[0]?.text).toBe("Fleet close c-9 failed: Command exited with code 127");
    const conditional = run("fleet close c-1 --result ok &&\n fleet merge c-3", "bash: fleet: command not found", "error");
    expect(conditional.actions.map((a) => a.tone)).toEqual(["error", "quiet"]);
    expect(run("fleet setup remove-repo --id missing; echo continued", reply({ status: "failed", action: "remove_repo", message: "Could not remove 'missing'." })).actions[0]?.tone).toBe("error");
  });

  test("emit and worker handoff reject invalid native specs before changing a card", async () => {
    const spec = JSON.stringify({blocks:[{type:"code",filename:"legacy.ts",code:"x"}]});
    const backend = {} as AxiBackend;
    const emit = await runAxi({role:"mate",mateId:"firstmate"},backend,["emit","--title","Proof","--summary","Ready","--spec",spec]);
    const handoff = await runAxi({role:"worker",mateId:"firstmate",cardId:"c-1",convId:"1",epoch:1},backend,["handoff","--summary","Blocked","--spec",spec]);
    for (const r of [emit,handoff]) {
      expect(r.exitCode).not.toBe(0); expect(r.stdout).toContain("blocks.0"); expect(r.stdout).toContain("ui --guide");
    }
  });

  test("round-trips real AXI stdout, including a usage error followed by a successful command", async () => {
    const unused = () => { throw new Error("Unexpected AXI backend call"); };
    const backend: AxiBackend = {
      getPulse: unused, listQueue: unused, manageQueue: unused, listCards: unused, getCardDetail: unused, getAccounts: unused, getStatus: unused, dispatchCard: unused,
      routeHold: unused, setWait: unused, assignInitiative: unused, addNeeds: unused, emitCard: unused, settleReview: unused, cancelCard: unused, recordEvidence: unused, runSetup: unused, attachUi: unused,
      workerReport: unused, dreamerAlert: unused, trigger: unused,
      closeCard: (_principal, _id, result) => ({ status: "done", message: "Card marked done", result }),
      requestMerge: async () => ({ status: "merged", message: "Landed", branch: "main" }),
    };
    const principal = { role: "mate", mateId: "firstmate" } as const;
    const results = await Promise.all([
      ["close", "c-5"], ["close", "c-6", "--result", "Verified\nwith fixtures"], ["merge", "c-4"],
    ].map((args) => runAxi(principal, backend, args)));
    const { actions } = run('fleet close c-5; fleet close c-6 --result "$(cat result.txt)" && fleet merge c-4', results.map((r) => r.stdout).join(""));
    expect(actions.map((a) => a.text)).toEqual([
      "Fleet close c-5 failed: --result is required", "Closed c-6: Verified with fixtures", "Merged c-4 into main",
    ]);
  });

  test("leaves non-Fleet shell and codemode source (not executed calls) alone", () => {
    expect(run(`echo 'fleet close c-1'; # fleet status\ncat <<- 'DOC'\n\tfleet status\n\tDOC`).actions).toEqual([]);
    expect(fleetToolActions({ name: "codemode", input: `await tools.bash({command: 'fleet cards'})`, output: "", status: "running" }).actions).toEqual([]);
  });
});
