import { fleetToolActions } from "../../src/axi/chatActions.ts";
import type { ChatMessage, ChatToolTrace } from "./types.ts";

export const elapsed = (ms: number) => { const s = Math.max(0, Math.floor(ms / 1000)); return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`; };
type Kind = "read" | "search" | "list" | "edit" | "write" | "command" | "fleet" | "other";
export interface Step { tool: ChatToolTrace; kind: Kind; verb: string; target: string; note: string; fleet?: ReturnType<typeof fleetToolActions>; test?: string; commit?: string; }

function firstCommand(input: string) {
  const tokens = input.trim().match(/(?:[^\s'";&|\\]+|\\.|'(?:[^']*)'|"(?:\\.|[^"\\])*")+|&&|\|\||[;|&\n]/g) ?? [];
  const boundary = tokens.findIndex((t) => /^(?:&&|\|\||[;|&\n])$/.test(t));
  return { words: boundary < 0 ? tokens : tokens.slice(0, boundary), compound: boundary >= 0 };
}
const unquote = (word: string) => word.replace(/^(['"])(.*)\1$/, "$2");
const count = (n: number, s: string, p = s + "s") => `${n} ${n === 1 ? s : p}`;

export function summarize(tool: ChatToolTrace): Step {
  let args: Record<string, unknown> = {};
  if (tool.name !== "bash") try { args = JSON.parse(tool.input) ?? {}; } catch {}
  const path = String(args.path ?? args.file_path ?? "");
  const step: Step = { tool, kind: "other", verb: tool.name, target: path, note: "" };
  switch (tool.name) {
    case "read": return { ...step, kind: "read", verb: "Read", note: args.limit ? `L${Number(args.offset ?? 1)}–${Number(args.offset ?? 1) + Number(args.limit) - 1}` : args.offset ? `from L${args.offset}` : "" };
    case "edit": {
      const ch = tool.patch?.split("\n").slice(2);
      return { ...step, kind: "edit", verb: "Edited", note: ch ? `+${ch.filter((l) => l.startsWith("+")).length} −${ch.filter((l) => l.startsWith("-")).length}` : "" };
    }
    case "write": {
      const body = args.content, lines = typeof body === "string" ? body.replace(/\n$/, "").split("\n").length : undefined;
      return { ...step, kind: "write", verb: "Wrote", note: lines === undefined ? "" : count(body === "" ? 0 : lines, "line") };
    }
    case "web_fetch": return { ...step, verb: "Fetched", target: String(args.url ?? "") };
    case "ls": return { ...step, kind: "list", verb: "Listed", target: path || "." };
    case "search": case "grep": return { ...step, kind: "search", verb: "Searched", target: [args.pattern, path].filter(Boolean).join(" in ") };
    case "fleet_handoff": return { ...step, kind: "fleet", verb: "Fleet", target: "handoff" };
    case "bash": break;
    default: return step;
  }
  const { words, compound } = firstCommand(tool.input), [bin, ...params] = words;
  const code = tool.exitCode ?? (tool.status === "done" ? 0 : undefined);
  const status = code !== undefined ? `exit ${code}` : tool.status === "error" ? "failed" : "running";
  const short: string[] = [];
  for (const w of words) { if (short.length && [...short, w].join(" ").length > 78) break; short.push(w); }
  const shell: Step = { ...step, kind: "command", verb: "Ran", target: short.join(" ") + (short.length < words.length || compound ? " …" : ""), note: status };
  const fleet = fleetToolActions(tool);
  if (fleet.actions.length) return { ...shell, fleet, kind: "fleet", verb: "Fleet", target: fleet.hasOtherCommands ? shell.target : [bin, params[0]].join(" ") };
  if (bin === "rg" || bin === "grep") {
    const pos = params.filter((p) => !p.startsWith("-")), flagsOk = params.every((p) => !p.startsWith("-") || /^-[niFsSH]+$/.test(p));
    const plain = !compound && tool.status === "done" && flagsOk && !tool.output.includes("<harness>");
    if (pos.length && flagsOk) return { ...shell, kind: "search", verb: "Searched", target: `${pos[0]} in ${pos.slice(1).map(unquote).join(" ") || "."}${compound ? " …" : ""}`, note: plain ? `${count(tool.output.trimEnd().split("\n").filter(Boolean).length, "hit")} · ${status}` : status };
  }
  if (bin === "ls" && !compound) return { ...shell, kind: "list", verb: "Listed", target: params.filter((p) => !p.startsWith("-")).join(" ") || "." };
  if (/^(bun|npm|pnpm|yarn|cargo|go) (?:run )?test(?: |$)|^(pytest|vitest)(?: |$)/.test(words.join(" "))) {
    const passed = tool.output.match(/^\s*(\d+) pass(?:ed)?\b/m)?.[1];
    shell.note = passed && tool.status === "done" ? `${passed} passed · ${status}` : status;
    shell.test = compound ? words.join(" ") : `${words.slice(0, 3).join(" ")} — ${shell.note}`;
  }
  shell.commit = tool.output.match(/^\[[^\]\n]+\s([\da-f]{7,40})\]/m)?.[1];
  return shell;
}

export const liveLabel = (step: Step) => [{ read: "Reading", write: "Writing", edit: "Editing", search: "Searching", list: "Listing", command: "Running", fleet: "Running", other: step.tool.name }[step.kind], step.target].filter(Boolean).join(" ");

type Block = { type: "text" | "thinking"; id: string; ts: number; text: string; duration?: number; user: boolean } | { type: "tools"; id: string; group: "explore" | "edit" | "single"; steps: Step[] };
export function transcript(messages: ChatMessage[]): Block[] {
  const blocks: Block[] = [];
  for (const m of messages) {
    for (const type of ["thinking", "text"] as const) if (m[type]?.trim()) blocks.push({ id: `${m.id}:${type}`, type, text: m[type]!, ts: m.ts, duration: m.durationMs, user: m.role === "user" });
    for (const t of m.tools ?? []) {
      const step = summarize(t);
      const group = t.status !== "done" ? "single" : ["read", "search", "list"].includes(step.kind) ? "explore" : ["edit", "write"].includes(step.kind) ? "edit" : "single";
      const last = blocks.at(-1);
      if (group !== "single" && last?.type === "tools" && last.group === group) last.steps.push(step);
      else blocks.push({ type: "tools", group, id: t.id, steps: [step] });
    }
  }
  return blocks;
}

export function groupTitle(steps: Step[], edit: boolean) {
  const files = new Set(steps.filter((s) => ["read", "edit", "write"].includes(s.kind) && s.target).map((s) => s.target)).size;
  const searches = steps.filter((s) => s.kind === "search").length, lists = steps.filter((s) => s.kind === "list").length;
  return `${edit ? "Edited" : "Explored"} ${[files && count(files, "file"), searches && count(searches, "search", "searches"), lists && count(lists, "listing")].filter(Boolean).join(", ") || count(steps.length, "target")}`;
}
