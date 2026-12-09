import { decode } from "@toon-format/toon";

const dynamic = "\u0000";
function shellCommands(source: string) {
  const commands: { words: string[]; followsAnd: boolean }[] = [];
  const scan = (start: number, depth = 0): number => {
    let words: string[] = [], word = "", started = false, quote = "", followsAnd = false, redirect: "file" | "here" | "tabs" | undefined;
    let heredocs: { end: string; tabs: boolean }[] = [];
    const flush = () => { if (!started) return; if (redirect === "here" || redirect === "tabs") heredocs.push({ end: word, tabs: redirect === "tabs" }); else if (!redirect) words.push(word); redirect = undefined; word = ""; started = false; };
    const finish = () => { flush(); if (!depth && words.length) commands.push({ words, followsAnd }); if (words.length) followsAnd = false; words = []; redirect = undefined; };
    for (let i = start; i < source.length;) {
      const c = source[i++]!, next = source[i];
      if (c === "'" && quote !== '"') { quote = quote ? "" : c; started = true; continue; }
      if (quote === "'") { word += c; continue; }
      if (c === '"') { quote = quote ? "" : c; started = true; continue; }
      if (c === "\\" && next !== undefined && (!quote || /[\\"$`\n]/u.test(next))) { i++; if (next !== "\n") { word += next; started = true; } continue; }
      if (c === "$" && next === "(") { if (depth >= 32) return source.length; i = scan(i + 1, depth + 1); word += dynamic; started = true; continue; }
      if (c === "`") { while (i < source.length && source[i] !== "`") i += source[i] === "\\" ? 2 : 1; i++; word += dynamic; started = true; continue; }
      if (quote) { word += c; continue; }
      if (c === "#" && !started) { while (i < source.length && source[i] !== "\n") i++; }
      else if (c === "\n") {
        finish();
        for (const { end, tabs } of heredocs) while (i < source.length) { const eol = source.indexOf("\n", i), ln = source.slice(i, eol < 0 ? undefined : eol); i = eol < 0 ? source.length : eol + 1; if ((tabs ? ln.replace(/^\t+/u, "") : ln) === end) break; }
        heredocs = [];
      } else if (c === ")" && depth) return i;
      else if (/[;&|()]/u.test(c)) { if (c !== "&" || !redirect) { finish(); followsAnd = c === "&" && next === "&"; if (followsAnd || (c === "|" && next === "|")) i++; } }
      else if (c === "<" || c === ">") {
        if (started && /^\d+$/u.test(word)) { started = false; word = ""; }
        flush(); redirect = "file";
        if (next === c) { i++; if (c === "<" && source[i] !== "<") { redirect = source[i] === "-" ? "tabs" : "here"; if (redirect === "tabs") i++; } else if (source[i] === "<") i++; }
      } else if (/\s/u.test(c)) flush();
      else { word += c; started = true; }
    }
    if (!quote) finish();
    return source.length;
  };
  scan(0);
  return commands;
}

const setup = {
  "add-repo": ["Added project", "projects"], "update-repo": ["Updated project", "projects"], "remove-repo": ["Removed project", "projects"],
  "add-machine": ["Added machine", "machines"], "remove-machine": ["Removed machine", "machines"],
  "add-lane": ["Saved lane", "lanes"], "remove-lane": ["Removed lane", "lanes"], "update-charter": ["Updated charter for", "lanes"],
} as const;
const aliases: Record<string, string> = { decide: "emit", view: "card" };
const effects = new Set(["dispatch", "close", "cancel", "merge", "emit", "needs", "escalate", "return", "handoff", "report", "ui", "initiative", "alert"]);
const booleanFlags = new Set(["all", "full", "probe", "probe-machines", "force-ask", "cancel-exclusive-needs", "sandbox", "guide"]);
const str = (v: unknown) => (typeof v === "string" && !v.includes(dynamic) ? v : undefined);
const cardId = (v: unknown) => (typeof v === "string" && /^c-\d+$/u.test(v) ? v : undefined);
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const line = (v: string | undefined, max = 95) => { const chars = Array.from(v?.replace(/\s+/gu, " ").trim() ?? ""); return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join(""); };

type Invocation = { command: string; sub: string; help: boolean; card?: string; flag: (n: string) => string | undefined; has: (n: string) => boolean; list: (n: string) => string[] };
function invocation(words: string[]): Invocation | undefined {
  let i = 0;
  while (/^[A-Za-z_][\w]*=/u.test(words[i] ?? "")) i++;
  if (words[i] === "command") i++;
  const bin = words[i++]?.split("/").at(-1) ?? "";
  if (bin !== "fleet" && bin !== "fleet-worker" && bin !== "fleet-dreamer") return;
  const raw = words[i++] ?? (bin === "fleet-worker" ? "card" : "cards"), cmd = Object.hasOwn(aliases, raw) ? aliases[raw]! : raw;
  const sub = cmd === "setup" ? (words[i++] ?? "").replaceAll("_", "-") : "";
  const flags = new Map<string, string[]>(), args: string[] = [];
  let help = raw.startsWith("-") || raw === "help" || sub === "--help" || sub === "-h", positional = false;
  for (; i < words.length; i++) {
    const word = words[i]!;
    if (!positional && word === "--") { positional = true; continue; }
    if (!positional && (word === "--help" || word === "-h")) { help = true; break; }
    if (!positional && word.startsWith("--")) {
      const eq = word.indexOf("="), key = word.slice(2, eq < 0 ? undefined : eq).replaceAll("_", "-");
      flags.set(key, [...(flags.get(key) ?? []), eq >= 0 ? word.slice(eq + 1) : booleanFlags.has(key) ? "true" : words[++i] ?? ""]);
    } else args.push(word);
  }
  const flag = (n: string) => str(flags.get(n)?.at(-1));
  return { command: cmd, sub, help: help || (cmd === "ui" && flag("guide")?.toLowerCase() === "true"), card: cardId(flag("card") ?? args[0]), flag, has: (n) => flags.has(n), list: (n) => flags.get(n)?.flatMap((v) => v.split(",").map((s) => s.trim()).filter((s) => cardId(s))) ?? [] };
}

export const hasFleetInvocation = (input: string) => shellCommands(input).some(({ words }) => invocation(words) !== undefined);
const updatesConfig = (c: Invocation) => !c.help && c.command === "setup" && Object.hasOwn(setup, c.sub);
const hasEffect = (c: Invocation) => !c.help && (c.command === "setup" ? updatesConfig(c) : c.command === "review" ? c.has("fix") || c.has("decline") : effects.has(c.command));
const createdCard = (msg: string | undefined) => /^Created card (c-\d+) \([^\n]*?, title="(.*)"(?:, machine=([^\s)]+))?\)\.$/u.exec(msg ?? "");
const isCompleteReply = (r: Record<string, unknown>) => ["status", "error", "cards", "server", "initiative", "queue", "reviews", "op"].some((k) => Object.hasOwn(r, k)) || Boolean(cardId(rec(r.card).id));

function replies(output: string) {
  const records: Record<string, unknown>[] = [];
  let reply: Record<string, unknown> = {};
  const flush = () => { if (Object.keys(reply).length) records.push(reply); reply = {}; };
  const fields = output.trimStart().replaceAll("\r\n", "\n").split(/\n(?=\S)/u);
  for (const [index, field] of fields.entries()) {
    if (field.startsWith("{")) { try { const error = str(rec(JSON.parse(field)).error); if (error) { flush(); records.push({ error }); } } catch {} continue; }
    const key = /^([a-z_]\w*)(?:\[\d+[^\n]*?\](?:\{[^\n]*\})?)?:/iu.exec(field)?.[1];
    if (!key) continue;
    if (["error", "count", "bin", "queue", "reviews"].includes(key) || field.startsWith("card:\n") || (key === "cards" && (reply.status !== undefined || reply.card !== undefined)) || (key === "id" && fields[index + 1]?.startsWith("op:")) || Object.hasOwn(reply, key) || (key === "status" && isCompleteReply(reply))) flush();
    try {
      const decoded = rec(decode(field.trimEnd(), { strict: false }));
      if (createdCard(str(decoded.message)) && reply.status !== "dispatched" && reply.status !== "ok" && isCompleteReply(reply)) flush();
      Object.assign(reply, decoded);
    } catch {}
  }
  flush();
  return records.filter(isCompleteReply);
}

function matches(call: Invocation, r: Record<string, unknown>) {
  if (call.help) return false;
  if (r.action !== undefined) return call.command === "setup" && r.action === call.sub.replaceAll("-", "_");
  if (str(r.error)) return true;
  const id = cardId(r.card) ?? cardId(rec(r.card).id);
  if ((hasEffect(call) && (r.server !== undefined || r.cards !== undefined || cardId(rec(r.card).id))) || (call.card && id && call.card !== id)) return false;
  const s = r.status;
  const checks: Record<string, () => boolean> = {
    dispatch: () => s === "dispatched" || (s === "ok" && Boolean(createdCard(str(r.message)))),
    close: () => s === "done" || s === "already_done", cancel: () => s === "canceled" || s === "already_canceled",
    merge: () => Boolean((id ?? call.card) && (s === "ok" || s === "merged" || s === "pending" || s === "failed")),
    needs: () => s === "updated" && (r.needs !== undefined || !str(r.message)?.startsWith("Recorded decision for")),
    review: () => (hasEffect(call) ? s === "updated" : r.reviews !== undefined),
    escalate: () => s === "escalated", return: () => s === "returned", initiative: () => Boolean(id && r.initiative !== undefined),
    queue: () => r.queue !== undefined, alert: () => s === "ok", emit: () => s === "surfaced" || s === "ok" || (s === "failed" && r.card === undefined),
    setup: () => s === "ok" || s === "pending" || Array.isArray(s), card: () => Boolean(cardId(rec(r.card).id)), cards: () => r.cards !== undefined,
    status: () => r.server !== undefined, handoff: () => s === "handed_off", report: () => s === "reported", ui: () => s === "attached",
  };
  return checks[call.command]?.() ?? false;
}

export type FleetAction = { text: string; cardId?: string; settings?: "projects" | "machines" | "lanes"; targetId?: string; tone: "normal" | "quiet" | "running" | "error" };

function describe(call: Invocation, r: Record<string, unknown>, state: "running" | "done" | "error" | "unknown", output: string): FleetAction {
  const { command, flag, sub } = call, msg = str(r.message), created = createdCard(msg), surfaced = /^Card (c-\d+) surfaced to captain/u.exec(msg ?? "");
  const id = cardId(r.card) ?? cardId(rec(r.card).id) ?? cardId(created?.[1]) ?? cardId(surfaced?.[1]) ?? call.card;
  const config = Object.hasOwn(setup, sub) && command === "setup" ? setup[sub as keyof typeof setup] : undefined;
  const targetId = str(r.id) ?? flag("id") ?? /^(?:Project|Added machine|Connected and bootstrapped machine) '([^']+)'/u.exec(msg ?? "")?.[1] ?? /^Lane '.*' \(([^)]+)\) is ready/u.exec(msg ?? "")?.[1] ?? flag("name");
  const base = { cardId: id, settings: config?.[1], targetId };
  const outputError = output.replace(/<harness>[\s\S]*?<\/harness>/gu, "").trim() || /\[error\]\s*(.*)/u.exec(output)?.[1];
  const failure = str(r.error) || (r.status === "failed" ? msg || "Fleet reported a failure" : undefined) || (state === "error" ? outputError || "Shell command failed" : undefined);
  if (failure) return { ...base, text: `Fleet ${command}${id ? ` ${id}` : ""} failed: ${line(failure, 140)}`, tone: "error" };
  const label = `Fleet ${command}${sub ? ` ${sub}` : ""}${id ? ` ${id}` : ""}`;
  if (state === "unknown") return { ...base, text: label, tone: "quiet" };
  if (state === "running") {
    const verb: Record<string, string> = { merge: "Merging", close: "Closing", cancel: "Canceling", dispatch: "Dispatching", emit: "Preparing captain request", needs: "Updating dependencies for" };
    return { ...base, text: `${verb[command] ? verb[command] + (id ? ` ${id}` : "") : `Running ${label}`}…`, tone: "running" };
  }
  const item = (verb: string, detail?: string, limit?: number) => `${verb}${id ? ` ${id}` : ""}${detail ? `: ${line(detail, limit)}` : ""}`;
  let text = "Ran Fleet CLI", tone: FleetAction["tone"] = "normal";
  if (command === "dispatch") { const host = line(str(r.host) ?? created?.[3]), rigor = str(r.rigor) ?? flag("rigor"); text = `${item("Dispatched", str(r.title) ?? flag("title") ?? created?.[2])}${host ? ` on ${host}` : ""}${rigor === "quick" || rigor === "careful" ? ` (${rigor})` : ""}`; }
  else if (command === "close") text = r.status === "already_done" ? item("Already closed") : item("Closed", str(r.result) ?? flag("result"), 60);
  else if (command === "cancel") text = r.status === "already_canceled" ? item("Already canceled") : item("Canceled", str(r.reason) ?? flag("reason"), 60);
  else if (command === "merge") {
    const branch = str(r.branch) ?? /^Landed verified \w+ onto (.+)\.$/u.exec(msg ?? "")?.[1];
    if (r.status === "merged" || branch) text = `${item("Merged")}${branch ? ` into ${line(branch)}` : ""}`;
    else { tone = r.status === "pending" || /waiting on captain|pending merge choice|in progress|review findings routed/iu.test(msg ?? "") ? "quiet" : "error"; text = item(tone === "error" ? "Merge held for" : "Merge pending for", msg); }
  } else if (command === "emit") { tone = msg && !surfaced && r.status !== "surfaced" ? "error" : "normal"; text = tone === "error" ? item("Decision request held for", msg) : `Asked ${line(str(r.holder) ?? "captain")}: ${line(str(r.title) ?? flag("title") ?? id ?? "Decision requested")}`; }
  else if (command === "return") text = item("Returned", str(r.holder));
  else if (command === "escalate") text = item("Escalated", str(r.holder));
  else if (command === "review") { text = item("Recorded review decision for"); tone = "quiet"; }
  else if (command === "needs") { const deps = Array.isArray(r.needs) ? r.needs.filter(cardId) : call.list("add"); text = deps.length && id ? `${id} now waits on ${deps.join(", ")}` : item("Updated dependencies for"); }
  else if (command === "setup") {
    if (r.status === "pending") text = `Prepared confirmation for project${targetId ? ` ${line(targetId)}` : ""}`;
    else if (/^(?:Provide |Could not |Invalid |review_reviewer_per_round)|not found\.|SSH probe failed:/u.test(msg ?? "")) { text = line(msg, 140); tone = "error"; }
    else text = config ? `${config[0]}${targetId ? ` ${line(targetId)}` : ""}${sub === "update-repo" && call.has("startup-script") ? " (startup script)" : ""}` : "Ran Fleet setup";
  } else if (command === "initiative") text = item("Updated initiative for", str(r.initiative));
  else if (command === "handoff") text = item("Handed off", flag("summary"), 60);
  else if (command === "report") text = item(`Reported ${str(r.report) ?? flag("status") ?? "update"} on`, flag("summary"), 60);
  else if (command === "ui") { text = item("Attached visual evidence to").replace(/ to$/u, ""); tone = "quiet"; }
  else tone = "quiet";
  return { ...base, text, tone };
}

export function fleetToolActions(tool: { name: string; input: string; output: string; status: "running" | "done" | "error" }, surface: "worker" | "mate" = "worker") {
  const parsed = tool.name === "bash" ? shellCommands(tool.input).map(({ words, followsAnd }) => ({ call: invocation(words), followsAnd })) : [];
  const showChip = surface === "mate" ? updatesConfig : hasEffect;
  const hasOtherCommands = parsed.some(({ call }) => !call), hasHiddenFleetCalls = parsed.some(({ call }) => call && !showChip(call));
  if (!parsed.some(({ call }) => call && showChip(call))) return { actions: [], hasOtherCommands, hasHiddenFleetCalls };
  const results = replies(tool.output);
  let next = 0, failed = -1;
  const annotated = parsed.map(({ call, followsAnd }) => { const reply = results[next]; return { call, followsAnd, matched: call && reply && matches(call, reply) ? results[next++] : undefined }; });
  if (tool.status === "error" && !results.some((r) => r.error !== undefined)) {
    let start = annotated.length - 1;
    while (start > 0 && annotated[start]?.followsAnd) start--;
    const unresolved = annotated.findIndex((s, i) => i >= start && !s.matched);
    if (unresolved >= 0 && annotated[unresolved]?.call) failed = unresolved;
  }
  return {
    actions: annotated.flatMap(({ call, matched }, i) => (!call || !showChip(call) ? [] : [describe(call, matched ?? {}, matched ? "done" : i === failed ? "error" : tool.status === "running" ? "running" : "unknown", i === failed ? tool.output : "")])),
    hasOtherCommands, hasHiddenFleetCalls,
  };
}
