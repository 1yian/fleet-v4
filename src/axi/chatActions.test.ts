import { describe, expect, test } from "bun:test";
import { encode } from "@toon-format/toon";
import { fleetToolActions } from "./chatActions.ts";
import { runAxi, type AxiBackend } from "./engine.ts";

const run = (input: string, output = "", status: "running" | "done" | "error" = "done") => fleetToolActions({ name: "bash", input, output, status });
const reply = (...results: Record<string, unknown>[]) => results.map((r) => encode(r)).join("\n");

describe("Fleet shell chips", () => {
  test("uses structured dispatch data and supports legacy dispatch replies", () => {
    const input = `fleet dispatch --project cleo --title 'Fix; retry && resume' --body "Line one\nLine two" --rigor careful`;
    expect(run(input, reply({ status: "dispatched", card: "c-12", title: "Fix; retry && resume", host: "maverick", rigor: "careful" })).actions[0]).toMatchObject({ text: "Dispatched c-12: Fix; retry && resume on maverick (careful)", cardId: "c-12" });
    const legacy = { status: "dispatched", message: 'Created card c-12 (running, holder=worker, title="Generated title", machine=maverick).' };
    expect(run(`fleet dispatch --body='a task'`, reply(legacy)).actions[0]?.text).toBe("Dispatched c-12: Generated title on maverick");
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
    expect(run(input).actions[0]?.text).toBe("c-9 now waits on c-3, c-4, c-5");
    expect(run(input, reply({ status: "updated", card: "c-9", needs: ["c-2", "c-3", "c-4", "c-5"] })).actions[0]?.text).toBe("c-9 now waits on c-2, c-3, c-4, c-5");
  });

  test.each([
    ["add-repo --source '~/Projects/cleo'", "cleo", "Added project cleo", "projects"],
    ["update-repo --id cleo --startup_script=\"$(cat script.sh)\"", "cleo", "Updated project cleo (startup script)", "projects"],
    ["remove-repo --id cleo", "cleo", "Removed project cleo", "projects"],
    ["add-machine --ssh-target user@host", "host", "Added machine host", "machines"],
    ["remove-machine --id host", "host", "Removed machine host", "machines"],
    ["add_lane --name Infrastructure", "infra", "Saved lane infra", "lanes"],
    ["remove-lane --id infra", "infra", "Removed lane infra", "lanes"],
    ["update-charter --id infra --charter 'New charter'", "infra", "Updated charter for infra", "lanes"],
    ["scan-machines", undefined, "Scanned machines", "machines"],
    ["scan-repos", undefined, "Scanned for projects", "projects"],
  ])("formats and links setup %s", (input, id, text, settings) => {
    expect(run(`fleet setup ${input}`, reply({ status: "ok", ...(id ? { id } : {}), action: input.split(" ")[0]?.replaceAll("-", "_") })).actions[0]).toMatchObject({ text, targetId: id, settings });
  });

  test("read-only commands and worker shim actions", () => {
    const input = `fleet status && fleet card c-15; fleet cards\nfleet-worker card --full\nfleet-worker handoff --summary 'Needs review'`;
    const output = reply({ status: "healthy", server: "http://localhost" }, { card: { id: "c-15" }, body: "Body" }, { cards: "0 open cards" }, { card: { id: "c-20" } }, { status: "handed_off", card: "c-20" });
    expect(run(input, output).actions.map((a) => [a.text, a.tone])).toEqual([
      ["Checked Fleet status", "quiet"], ["Viewed c-15", "quiet"], ["Listed Fleet cards", "quiet"], ["Viewed c-20", "quiet"], ["Handed off c-20: Needs review", "normal"],
    ]);
    expect(run("fleet emit --help", "usage: fleet emit").actions[0]?.text).toBe("Fleet CLI help");
  });

  test("pairs individual chain results without claiming that skipped steps succeeded", () => {
    const input = "fleet close c-1 --result ok; fleet cancel c-2 --reason obsolete && fleet merge c-3";
    const output = reply({ status: "done", card: "c-1" }, { error: "Card c-2 was not found." });
    expect(run(input, output, "error").actions.map((a) => [a.text, a.tone])).toEqual([
      ["Closed c-1: ok", "normal"], ["Fleet cancel c-2 failed: Card c-2 was not found.", "error"], ["Fleet merge c-3 · no result", "quiet"],
    ]);
    expect(run("fleet close c-9 --result ok", "<harness>\n[error] Command exited with code 127\n</harness>", "error").actions[0]?.text).toBe("Fleet close c-9 failed: Command exited with code 127");
    const conditional = run("fleet close c-1 --result ok &&\n fleet merge c-3", "bash: fleet: command not found", "error");
    expect(conditional.actions.map((a) => a.tone)).toEqual(["error", "quiet"]);
    expect(run("fleet setup remove-repo --id missing; echo continued", reply({ status: "failed", action: "remove_repo", message: "Could not remove 'missing'." })).actions[0]?.tone).toBe("error");
  });

  test("round-trips real AXI stdout, including a usage error followed by a successful command", async () => {
    const unused = () => { throw new Error("Unexpected AXI backend call"); };
    const backend: AxiBackend = {
      getPulse: unused, listCards: unused, getCardDetail: unused, getStatus: unused, dispatchCard: unused,
      routeHold: unused, setWait: unused, assignInitiative: unused, addNeeds: unused, emitCard: unused, settleReview: unused, cancelCard: unused, runSetup: unused, attachUi: unused,
      workerHandoff: unused, dreamerAlert: unused, trigger: unused,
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
