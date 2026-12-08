import { decode } from "@toon-format/toon";

// Presentation only: never evaluate shell syntax or read files. AXI's reply can supply
// the resolved values for arguments such as "$(cat task.md)" and heredoc bodies.
const dynamic = "\u0000";

function shellCommands(source: string) {
  const commands: { words: string[]; followsAnd: boolean }[] = [];
  const scan = (start: number, depth = 0): number => {
    let words: string[] = [], word = "", started = false, quote = "", followsAnd = false;
    let redirect: "file" | "here" | "tabs" | undefined;
    let heredocs: { end: string; tabs: boolean }[] = [];
    const flush = () => {
      if (!started) return;
      if (redirect === "here" || redirect === "tabs") heredocs.push({ end: word, tabs: redirect === "tabs" });
      else if (!redirect) words.push(word);
      redirect = undefined; word = ""; started = false;
    };
    const finish = () => {
      flush();
      if (!depth && words.length) commands.push({ words, followsAnd });
      if (words.length) followsAnd = false;
      words = []; redirect = undefined;
    };
    let i = start;
    while (i < source.length) {
      const c = source[i++]!, next = source[i];
      if (c === "'" && quote !== '"') { quote = quote ? "" : c; started = true; continue; }
      if (quote === "'") { word += c; continue; }
      if (c === '"') { quote = quote ? "" : c; started = true; continue; }
      if (c === "\\" && next !== undefined && (!quote || /[\\"$`\n]/u.test(next))) {
        i++;
        if (next !== "\n") { word += next; started = true; }
        continue;
      }
      if (c === "$" && next === "(") {
        if (depth >= 32) return source.length;
        i = scan(i + 1, depth + 1); word += dynamic; started = true; continue;
      }
      if (c === "`") {
        while (i < source.length && source[i] !== "`") i += source[i] === "\\" ? 2 : 1;
        i++; word += dynamic; started = true; continue;
      }
      if (quote) { word += c; continue; }
      if (c === "#" && !started) {
        while (i < source.length && source[i] !== "\n") i++;
      } else if (c === "\n") {
        finish();
        for (const { end, tabs } of heredocs) {
          while (i < source.length) {
            const eol = source.indexOf("\n", i);
            const line = source.slice(i, eol < 0 ? undefined : eol);
            i = eol < 0 ? source.length : eol + 1;
            if ((tabs ? line.replace(/^\t+/u, "") : line) === end) break;
          }
        }
        heredocs = [];
      } else if (c === ")" && depth) {
        return i;
      } else if (/[;&|()]/u.test(c)) {
        // >&2 and <&0 are redirections, not command separators.
        if (c !== "&" || !redirect) {
          finish();
          followsAnd = c === "&" && next === "&";
          if (followsAnd || (c === "|" && next === "|")) i++;
        }
      } else if (c === "<" || c === ">") {
        if (started && /^\d+$/u.test(word)) { started = false; word = ""; }
        flush(); redirect = "file";
        if (next === c) {
          i++;
          if (c === "<" && source[i] !== "<") {
            redirect = source[i] === "-" ? "tabs" : "here";
            if (redirect === "tabs") i++;
          } else if (source[i] === "<") i++;
        }
      } else if (/\s/u.test(c)) flush();
      else { word += c; started = true; }
    }
    if (!quote) finish();
    return i;
  };
  scan(0);
  return commands;
}

const setup = {
  "add-repo": ["Added project", "projects"], "update-repo": ["Updated project", "projects"], "remove-repo": ["Removed project", "projects"],
  "add-machine": ["Added machine", "machines"], "remove-machine": ["Removed machine", "machines"],
  "add-lane": ["Saved lane", "lanes"], "remove-lane": ["Removed lane", "lanes"], "update-charter": ["Updated charter for", "lanes"],
} as const;
type SetupAction = keyof typeof setup;
const aliases: Record<string, string> = { decide: "emit", view: "card" };
const effects = new Set(["dispatch", "close", "cancel", "merge", "emit", "needs", "escalate", "return", "handoff", "report", "ui", "initiative", "alert"]);
const triggerChanges = new Set(["add", "pause", "resume", "rm"]);
const booleanFlags = new Set(["all", "full", "probe", "probe-machines", "force-ask", "cancel-exclusive-needs", "sandbox", "guide", "clear", "repeat"]);
const string = (value: unknown) => typeof value === "string" && !value.includes(dynamic) ? value : undefined;
const cardId = (value: unknown) => typeof value === "string" && /^c-\d+$/u.test(value) ? value : undefined;
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const line = (value: string | undefined, max = 95) => {
  const text = value?.replace(/\s+/gu, " ").trim() ?? "";
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
};

type Invocation = { command: string; sub: string; help: boolean; card?: string; flag: (name: string) => string | undefined; has: (name: string) => boolean; list: (name: string) => string[] };
function invocation(words: string[]): Invocation | undefined {
  let i = 0;
  while (/^[A-Za-z_][\w]*=/u.test(words[i] ?? "")) i++;
  if (words[i] === "command") i++;
  const bin = words[i++]?.split("/").at(-1) ?? "";
  if (bin !== "fleet" && bin !== "fleet-worker" && bin !== "fleet-dreamer") return;
  const raw = words[i++] ?? (bin === "fleet-worker" ? "card" : "cards");
  const cmd = Object.hasOwn(aliases, raw) ? aliases[raw]! : raw;
  const sub = cmd === "setup" || cmd === "trigger" ? (words[i++] ?? "").replaceAll("_", "-") : "";
  const flags = new Map<string, string[]>(), args: string[] = [];
  let help = raw.startsWith("-") || raw === "help" || sub === "--help" || sub === "-h";
  let positional = false;
  for (; i < words.length; i++) {
    const word = words[i]!;
    if (!positional && word === "--") { positional = true; continue; }
    if (!positional && (word === "--help" || word === "-h")) { help = true; break; }
    if (!positional && word.startsWith("--")) {
      const eq = word.indexOf("=");
      const key = word.slice(2, eq < 0 ? undefined : eq).replaceAll("_", "-");
      const value = eq >= 0 ? word.slice(eq + 1) : booleanFlags.has(key) ? "true" : words[++i] ?? "";
      flags.set(key, [...(flags.get(key) ?? []), value]);
    } else args.push(word);
  }
  const flag = (name: string) => string(flags.get(name)?.at(-1));
  return { command: cmd, sub, help: help || (cmd === "ui" && flag("guide")?.toLowerCase() === "true"), card: cardId(flag("card") ?? args[0]), flag, has: (name) => flags.has(name), list: (name) => flags.get(name)?.flatMap((v) => v.split(",").map((s) => s.trim()).filter((s) => cardId(s))) ?? [] };
}

export const hasFleetInvocation = (input: string) => shellCommands(input).some(({ words }) => invocation(words) !== undefined);

const updatesConfig = (call: Invocation) => !call.help && call.command === "setup" && Object.hasOwn(setup, call.sub);

function hasEffect(call: Invocation) {
  if (call.help) return false;
  switch (call.command) {
    case "setup": return updatesConfig(call);
    case "trigger": return triggerChanges.has(call.sub);
    case "review": return call.has("fix") || call.has("decline");
    case "wait": return call.has("on") || call.flag("clear")?.toLowerCase() === "true";
    default: return effects.has(call.command);
  }
}

const createdCard = (msg: string | undefined) => /^Created card (c-\d+) \([^\n]*?, title="(.*)"(?:, machine=([^\s)]+))?\)\.$/u.exec(msg ?? "");
// Each AXI reply is TOON. Decode its top-level fields individually: a shell can
// concatenate documents, and usage diagnostics and arbitrary shell output may follow.
function replies(output: string) {
  const records: Record<string, unknown>[] = [];
  let reply: Record<string, unknown> = {};
  const flush = () => { if (Object.keys(reply).length) records.push(reply); reply = {}; };
  const fields = output.trimStart().replaceAll("\r\n", "\n").split(/\n(?=\S)/u);
  for (const [index, field] of fields.entries()) {
    // The HTTP layer can return a JSON error before AXI produces TOON.
    if (field.startsWith("{")) {
      try {
        const error = string(record(JSON.parse(field)).error);
        if (error) { flush(); records.push({ error }); }
      } catch { /* not a JSON error */ }
      continue;
    }
    const key = /^([a-z_]\w*)(?:\[\d+[^\n]*?\](?:\{[^\n]*\})?)?:/iu.exec(field)?.[1];
    if (!key) continue;
    // Most replies start with status, but older replies can put message first.
    // Only split at status if the earlier fields are already a complete reply.
    const startsReply = ["error", "count", "bin", "queue", "triggers", "trigger", "reviews", "waits"].includes(key)
      || field.startsWith("card:\n")
      || (key === "cards" && (reply.status !== undefined || reply.card !== undefined))
      || (key === "id" && fields[index + 1]?.startsWith("op:"));
    if (startsReply || Object.hasOwn(reply, key) || (key === "status" && isCompleteReply(reply))) flush();
    try {
      const decoded = record(decode(field.trimEnd(), { strict: false }));
      // A legacy dispatch may start with its message after a separate reply.
      if (createdCard(string(decoded.message)) && reply.status !== "dispatched" && reply.status !== "ok" && isCompleteReply(reply)) flush();
      Object.assign(reply, decoded);
    } catch { /* truncated or not TOON */ }
  }
  flush();
  return records.filter(isCompleteReply);
}

function isCompleteReply(r: Record<string, unknown>) {
  return ["status", "error", "cards", "server", "wait", "initiative", "trigger", "triggers", "queue", "reviews", "waits", "op"].some((key) => Object.hasOwn(r, key)) || Boolean(cardId(record(r.card).id));
}

function matches(call: Invocation, r: Record<string, unknown>) {
  if (call.help) return false;
  if (r.action !== undefined) return call.command === "setup" && r.action === call.sub.replaceAll("-", "_");
  if (string(r.error)) return true;
  const id = cardId(r.card) ?? cardId(record(r.card).id);
  if (hasEffect(call) && (r.server !== undefined || r.cards !== undefined || cardId(record(r.card).id))) return false;
  if (call.card && id && call.card !== id) return false;
  switch (call.command) {
    case "dispatch": return r.status === "dispatched" || (r.status === "ok" && Boolean(createdCard(string(r.message))));
    case "close": return r.status === "done" || r.status === "already_done";
    case "cancel": return r.status === "canceled" || r.status === "already_canceled";
    case "merge": return Boolean((id ?? call.card) && (r.status === "ok" || r.status === "merged" || r.status === "pending" || r.status === "failed"));
    case "needs": return r.status === "updated" && (r.needs !== undefined || !string(r.message)?.startsWith("Recorded decision for"));
    case "review": return hasEffect(call) ? r.status === "updated" : r.reviews !== undefined;
    case "wait": return hasEffect(call) ? Boolean(id && r.wait !== undefined) : r.waits !== undefined;
    case "escalate": return r.status === "escalated";
    case "return": return r.status === "returned";
    case "initiative": return Boolean(id && r.initiative !== undefined);
    case "trigger":
      if (call.sub === "add") return r.trigger !== undefined && r.log === undefined;
      if (triggerChanges.has(call.sub)) return r.op === call.sub;
      return call.sub === "show" ? r.trigger !== undefined && r.log !== undefined : r.triggers !== undefined;
    case "queue": return r.queue !== undefined;
    case "alert": return r.status === "ok";
    case "emit": return r.status === "surfaced" || r.status === "ok" || (r.status === "failed" && r.card === undefined);
    case "setup": return r.status === "ok" || r.status === "pending" || Array.isArray(r.status);
    case "card": return Boolean(cardId(record(r.card).id));
    case "cards": return r.cards !== undefined;
    case "status": return r.server !== undefined;
    case "handoff": return r.status === "handed_off";
    case "report": return r.status === "reported";
    case "ui": return r.status === "attached";
    default: return false;
  }
}

export type FleetAction = {
  text: string;
  cardId?: string;
  settings?: "projects" | "machines" | "lanes";
  targetId?: string;
  tone: "normal" | "quiet" | "running" | "error";
};

function describe(call: Invocation, r: Record<string, unknown>, state: "running" | "done" | "error" | "unknown", output: string): FleetAction {
  const { command, flag, sub } = call;
  const msg = string(r.message);
  // Older AXI replies only reported these IDs/fields in their message.
  const created = createdCard(msg);
  const surfaced = /^Card (c-\d+) surfaced to captain/u.exec(msg ?? "");
  const id = cardId(r.card) ?? cardId(record(r.card).id) ?? cardId(created?.[1]) ?? cardId(surfaced?.[1]) ?? call.card;
  const config = Object.hasOwn(setup, sub) && command === "setup" ? setup[sub as SetupAction] : undefined;
  const targetId = string(r.id) ?? flag("id") ?? /^(?:Project|Added machine|Connected and bootstrapped machine) '([^']+)'/u.exec(msg ?? "")?.[1] ?? /^Lane '.*' \(([^)]+)\) is ready/u.exec(msg ?? "")?.[1] ?? flag("name");
  const base = { cardId: id, settings: config?.[1], targetId };
  const outputError = output.replace(/<harness>[\s\S]*?<\/harness>/gu, "").trim() || /\[error\]\s*(.*)/u.exec(output)?.[1];
  const failure = string(r.error) || (r.status === "failed" ? msg || "Fleet reported a failure" : undefined) || (state === "error" ? outputError || "Shell command failed" : undefined);
  if (failure) return { ...base, text: `Fleet ${command}${id ? ` ${id}` : ""} failed: ${line(failure, 140)}`, tone: "error" };
  const label = `Fleet ${command}${sub ? ` ${sub}` : ""}${id ? ` ${id}` : ""}`;
  if (state === "unknown") return { ...base, text: label, tone: "quiet" };
  if (state === "running") {
    const verb: Record<string, string> = { merge: "Merging", close: "Closing", cancel: "Canceling", dispatch: "Dispatching", emit: "Preparing captain request", needs: "Updating dependencies for" };
    return { ...base, text: `${verb[command] ? verb[command] + (id ? ` ${id}` : "") : `Running ${label}`}…`, tone: "running" };
  }
  const item = (verb: string, detail?: string, limit?: number) => `${verb}${id ? ` ${id}` : ""}${detail ? `: ${line(detail, limit)}` : ""}`;
  let text: string;
  let tone: FleetAction["tone"] = "normal";
  switch (command) {
    case "dispatch": {
      const host = line(string(r.host) ?? created?.[3]);
      const rigor = string(r.rigor) ?? flag("rigor");
      text = `${item("Dispatched", string(r.title) ?? flag("title") ?? created?.[2])}${host ? ` on ${host}` : ""}${rigor === "quick" || rigor === "careful" ? ` (${rigor})` : ""}`;
      break;
    }
    case "close": text = r.status === "already_done" ? item("Already closed") : item("Closed", string(r.result) ?? flag("result"), 60); break;
    case "cancel": text = r.status === "already_canceled" ? item("Already canceled") : item("Canceled", string(r.reason) ?? flag("reason"), 60); break;
    case "merge": {
      const branch = string(r.branch) ?? /^Landed verified \w+ onto (.+)\.$/u.exec(msg ?? "")?.[1];
      if (r.status === "merged" || branch) text = `${item("Merged")}${branch ? ` into ${line(branch)}` : ""}`;
      else {
        tone = r.status === "pending" || /waiting on captain|pending merge choice|in progress|review findings routed/iu.test(msg ?? "") ? "quiet" : "error";
        text = item(tone === "error" ? "Merge held for" : "Merge pending for", msg);
      }
      break;
    }
    case "emit":
      tone = msg && !surfaced && r.status !== "surfaced" ? "error" : "normal";
      text = tone === "error" ? item("Decision request held for", msg) : `Asked ${line(string(r.holder) ?? "captain")}: ${line(string(r.title) ?? flag("title") ?? id ?? "Decision requested")}`;
      break;
    case "return": text = item("Returned", string(r.holder)); break;
    case "escalate": text = item("Escalated", string(r.holder)); break;
    case "review": text = item("Recorded review decision for"); tone = "quiet"; break;
    case "needs": {
      const deps = Array.isArray(r.needs) ? r.needs.filter(cardId) : call.list("add");
      text = deps.length && id ? `${id} now waits on ${deps.join(", ")}` : item("Updated dependencies for");
      break;
    }
    case "setup": {
      if (r.status === "pending") text = `Prepared confirmation for project${targetId ? ` ${line(targetId)}` : ""}`;
      else if (/^(?:Provide |Could not |Invalid |review_reviewer_per_round)|not found\.|SSH probe failed:/u.test(msg ?? "")) { text = line(msg, 140); tone = "error"; }
      else text = config ? `${config[0]}${targetId ? ` ${line(targetId)}` : ""}${sub === "update-repo" && call.has("startup-script") ? " (startup script)" : ""}` : "Ran Fleet setup";
      break;
    }
    case "wait": text = r.wait === "cleared" ? item("Cleared wait for") : item("Set wait for", string(record(r.wait).reason) ?? flag("on")); break;
    case "initiative": text = item("Updated initiative for", string(r.initiative)); break;
    case "trigger": {
      const triggerId = string(r.id) ?? string(record(r.trigger).id);
      const verb = sub === "add" ? "Added" : sub === "rm" ? "Removed" : sub === "pause" ? "Paused" : "Resumed";
      text = `${verb} trigger${triggerId ? ` ${line(triggerId)}` : ""}`;
      break;
    }
    case "handoff": text = item("Handed off", flag("summary"), 60); break;
    case "report": text = item(`Reported ${string(r.report) ?? flag("status") ?? "update"} on`, flag("summary"), 60); break;
    case "ui": text = item("Attached visual evidence to").replace(/ to$/u, ""); tone = "quiet"; break;
    default: text = "Ran Fleet CLI"; tone = "quiet";
  }
  return { ...base, text, tone };
}

export function fleetToolActions(tool: { name: string; input: string; output: string; status: "running" | "done" | "error" }, surface: "worker" | "mate" = "worker") {
  const parsed = tool.name === "bash" ? shellCommands(tool.input).map(({ words, followsAnd }) => ({ call: invocation(words), followsAnd })) : [];
  const showChip = surface === "mate" ? updatesConfig : hasEffect;
  const hasOtherCommands = parsed.some(({ call }) => !call);
  const hasHiddenFleetCalls = parsed.some(({ call }) => call && !showChip(call));
  if (!parsed.some(({ call }) => call && showChip(call))) return { actions: [], hasOtherCommands, hasHiddenFleetCalls };
  const results = replies(tool.output);
  let next = 0;
  const annotated = parsed.map(({ call, followsAnd }) => {
    // Don't consume a later command's known success if an earlier one didn't
    // produce output. A bare AXI error has no identity in the legacy protocol.
    const reply = results[next];
    return { call, followsAnd, matched: call && reply && matches(call, reply) ? results[next++] : undefined };
  });
  let failed = -1;
  if (tool.status === "error" && !results.some((r) => r.error !== undefined)) {
    // A nonzero shell exit ends the final && chain at its first failure.
    let start = annotated.length - 1;
    while (start > 0 && annotated[start]?.followsAnd) start--;
    const unresolved = annotated.findIndex((step, index) => index >= start && !step.matched);
    if (unresolved >= 0 && annotated[unresolved]?.call) failed = unresolved;
  }
  const actions = annotated.flatMap(({ call, matched }, index) => {
    if (!call || !showChip(call)) return [];
    const state = matched ? "done" : index === failed ? "error" : tool.status === "running" ? "running" : "unknown";
    return [describe(call, matched ?? {}, state, index === failed ? tool.output : "")];
  });
  return { actions, hasOtherCommands, hasHiddenFleetCalls };
}
