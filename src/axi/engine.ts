import { cardKey, cardLabel, displayCardRefs } from "../board/cardIds.ts";
import { readFileSync } from "node:fs";
import { encode as encodeToon } from "@toon-format/toon";
import {
  displayReport, formatReportLine, readReport, REPORT_STATUSES, WorkerReportSchema,
  type Card, type Entry, type FleetPulse, type SessionFork, type WorkerReport,
} from "../board/types.ts";
import { validateOpenUi } from "../ui/openIntelligentUi.tsx";
import { humanize } from "./humanize.ts";
import { FLEET_AXI_VERSION } from "./shims.ts";
import { readSkill, skillsFor } from "./skills.ts";

export type AxiPrincipal =
  | { readonly role: "mate"; readonly mateId: "firstmate"; readonly convId?: string; readonly captain?: true }
  | { readonly role: "fork"; readonly forkId: string; readonly convId: string }
  | { readonly role: "worker"; readonly cardId: string; readonly mateId: string; readonly convId: string; readonly epoch: number }
  | { readonly role: "dreamer"; readonly convId: string };

export interface AxiSetupInput {
  readonly action: string; readonly id?: string; readonly project?: string; readonly name?: string; readonly source?: string; readonly sshTarget?: string;
  readonly hostId?: string; readonly pinMachine?: boolean; readonly baseBranch?: string; readonly cowPaths?: readonly string[]; readonly startupScript?: string; readonly deploy?: string;
  readonly charter?: string;
  readonly searchPath?: string; readonly maxConcurrentWorkers?: number;
}
export type ActionReply = Record<string, unknown> & { readonly status: string; readonly message: string };
export interface AxiResult { readonly exitCode: 0 | 1 | 2; readonly stdout: string; }
export interface CreateCardAxiArgs {
  readonly title?: string; readonly body?: string; readonly project?: string;
  readonly branchFrom?: string; readonly needs?: readonly string[]; readonly blocks?: readonly string[]; readonly initiativeId?: string;
  readonly summary?: string; readonly openui?: string;
  readonly ask?: boolean; readonly dispatch?: boolean; readonly sharedBrowser?: boolean; readonly forceAsk?: boolean;
  readonly fork?: boolean;
}
export interface UpdateCardAxiArgs {
  readonly cardId: string; readonly title?: string; readonly body?: string; readonly project?: string;
  readonly summary?: string; readonly openui?: string; readonly reply?: string;
}
export interface DispatchCardAxiArgs {
  readonly sharedBrowser?: boolean; readonly fromChat?: boolean;
  readonly cardId: string; readonly title?: string; readonly body?: string; readonly project?: string;
  readonly branchFrom?: string; readonly needs?: readonly string[];
  readonly fork?: boolean;
}
export interface CreateForkAxiArgs {
  readonly title?: string; readonly project?: string; readonly prompt?: string;
}
export interface FinishForkAxiArgs {
  readonly forkId: string; readonly note?: string; readonly wake?: boolean;
}
export interface PromoteForkAxiArgs {
  readonly forkId: string; readonly dispatch?: boolean; readonly body?: string;
}
export interface AskCardAxiArgs {
  readonly cardId: string; readonly title?: string; readonly summary?: string; readonly openui?: string; readonly reply?: string; readonly forceAsk?: boolean;
}
export interface AttachCardAxiArgs {
  readonly cardId: string; readonly paths: readonly string[]; readonly name?: string; readonly mimeType?: string;
}
export interface AxiBackend {
  readonly trigger: (op: string, id: string, spec: Record<string, unknown>) => Record<string, unknown>;
  readonly getPulse: () => FleetPulse;
  readonly reclaimBrowser: () => Promise<ActionReply>;
  readonly restartDaemon?: () => Promise<ActionReply> | ActionReply;
  readonly listCards: (filter?: { readonly holder?: string }) => Card[];
  readonly getCardDetail: (cardId: string) => { readonly card: Card; readonly entries: readonly Entry[]; readonly initiative: { readonly id: string; readonly title: string } | null; readonly unblocks: readonly { readonly id: string; readonly title: string; readonly state: string }[] } | null;
  readonly getModels?: () => Promise<Record<string, unknown>>;
  readonly getAccounts: () => Promise<readonly unknown[]>;
  readonly getStatus: (probeMachines: boolean) => Promise<Record<string, unknown>>;
  readonly createCard: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, args: CreateCardAxiArgs) => Promise<ActionReply>;
  readonly updateCard: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, args: UpdateCardAxiArgs) => Promise<ActionReply>;
  readonly dispatchCard: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, args: DispatchCardAxiArgs) => Promise<ActionReply>;
  readonly askCard: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, args: AskCardAxiArgs) => Promise<ActionReply>;
  readonly attachCard: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, args: AttachCardAxiArgs) => Promise<ActionReply> | ActionReply;
  readonly assignInitiative: (cardId: string, initiativeId: string | null) => Card | null;
  readonly addNeeds: (cardId: string, needs: readonly string[]) => ActionReply;
  readonly returnWorker: (id: string, summary: string, opts?: { readonly approve?: boolean; readonly resumeWatch?: boolean; readonly buildPlan?: boolean; readonly sharedBrowser?: boolean; readonly fromChat?: boolean }) => Promise<Card> | Card;
  readonly closeCard: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, cardId: string, result: string) => { readonly status: "done" | "already_done" | "not_found"; readonly message: string; readonly result?: string };
  readonly cancelCard: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, cardId: string, reason: string, cancelExclusiveNeeds: boolean) => { readonly status: "canceled" | "already_canceled" | "not_found"; readonly message: string; readonly reason?: string };
  readonly runSetup: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, args: AxiSetupInput) => Promise<ActionReply>;
  readonly createFork?: (args: CreateForkAxiArgs) => Promise<ActionReply>;
  readonly listForks?: (all?: boolean) => readonly SessionFork[];
  readonly finishFork?: (args: FinishForkAxiArgs) => Promise<ActionReply>;
  readonly promoteFork?: (args: PromoteForkAxiArgs) => Promise<ActionReply>;
  readonly discord?: (args: readonly string[]) => Promise<{ readonly ok: boolean; readonly data?: Record<string, unknown>; readonly error?: string }>;
  readonly renameBranch: (principal: Extract<AxiPrincipal, { readonly role: "worker" }>, name: string) => Promise<void>;
  readonly workerReport: (principal: Extract<AxiPrincipal, { readonly role: "worker" }>, report: WorkerReport) => Promise<ActionReply> | ActionReply;
  readonly dreamerAlert: (principal: Extract<AxiPrincipal, { readonly role: "dreamer" }>, prompt: string) => Promise<string>;
}

type FlagType = "string" | "boolean" | "number" | "list" | "repeat" | "string!" | "list!";
type FlagMap = Record<string, readonly [FlagType, string]>;
type ParsedFlags = Record<string, string | boolean | number | string[]>;
type ParsedCmd = { readonly ok: true; readonly pos: string[]; readonly f: ParsedFlags; readonly help: string } | { readonly ok: false; readonly res: AxiResult };

const ok = (data: Record<string, unknown> | string): AxiResult => ({ exitCode: 0, stdout: `${typeof data === "string" ? data : encodeToon(data)}\n` });
const usageErr = (error: string, helpText: string): AxiResult => ({ exitCode: 2, stdout: `${encodeToon({ error })}\n${helpText.trimEnd()}\n` });
const cmdErr = (error: string, help?: string): AxiResult => ({ exitCode: 1, stdout: `${encodeToon(help ? { error, help } : { error })}\n` });

function parseCmd(raw: readonly string[], usage: string, desc: string, spec: FlagMap, renamed?: Readonly<Record<string, string>>): ParsedCmd {
  const help = [`usage: ${usage}`, `description: ${desc}`, ...(Object.keys(spec).length ? ["flags:", ...Object.entries(spec).map(([k, [t, d]]) => { const req = t.endsWith("!"), base = req ? t.slice(0, -1) : t; return `  --${k}${base === "boolean" ? "" : base === "list" ? " <val> (repeatable or csv)" : base === "repeat" ? " <val> (repeatable)" : ` <${base}>`}${req ? " (required)" : ""}  ${d}`; })] : [])].join("\n");
  const pos: string[] = [], f: ParsedFlags = {};
  let afterDD = false;
  for (let i = 0; i < raw.length; i++) {
    const tok = raw[i]!;
    if (!afterDD && tok === "--") { afterDD = true; continue; }
    if (!afterDD && (tok === "--help" || tok === "-h")) return { ok: false, res: ok(help) };
    if (!afterDD && tok.startsWith("--")) {
      const eq = tok.indexOf("="), name = (eq >= 0 ? tok.slice(2, eq) : tok.slice(2)).replaceAll("_", "-"), entry = spec[name];
      if (!entry) return { ok: false, res: usageErr(renamed?.[name] ? `unknown flag --${name}; use --${renamed[name]} instead` : `unknown flag --${name} (valid: ${Object.keys(spec).map((k) => `--${k}`).join(", ") || "none"}; --help always allowed)`, help) };
      const base = entry[0].replace("!", "");
      if (base === "boolean") {
        if (eq >= 0) { const v = tok.slice(eq + 1).toLowerCase(); if (v !== "true" && v !== "false") return { ok: false, res: usageErr(`--${name} expects true or false`, help) }; f[name] = v === "true"; }
        else f[name] = true;
        continue;
      }
      const val = eq >= 0 ? tok.slice(eq + 1) : raw[++i];
      if (val === undefined) return { ok: false, res: usageErr(`--${name} requires a value`, help) };
      if (base === "number") { const n = Number(val); if (!Number.isFinite(n)) return { ok: false, res: usageErr(`--${name} must be a number`, help) }; f[name] = n; }
      else if (base === "list" || base === "repeat") f[name] = [...((f[name] as string[] | undefined) ?? []), ...(base === "repeat" ? [val] : val.split(",").map((s) => s.trim()).filter(Boolean))];
      else f[name] = val;
      continue;
    }
    if (!afterDD && tok.startsWith("-") && tok.length > 1) return { ok: false, res: usageErr(`unknown flag ${tok}`, help) };
    pos.push(tok);
  }
  for (const [name, [t]] of Object.entries(spec)) if (t.endsWith("!") && f[name] === undefined) return { ok: false, res: usageErr(`--${name} is required`, help) };
  return { ok: true, pos, f, help };
}

function parseCardCmd(...args: Parameters<typeof parseCmd>): ParsedCmd {
  const p = parseCmd(...args);
  if (!p.ok) return p;
  if (p.pos[0]) p.pos[0] = cardKey(p.pos[0]);
  if (typeof p.f["branch-from"] === "string") p.f["branch-from"] = cardKey(p.f["branch-from"]);
  for (const key of ["needs", "blocks", "add"]) {
    const ids = p.f[key];
    if (Array.isArray(ids)) p.f[key] = ids.map(cardKey);
  }
  return p;
}

function cardResult(reply: ActionReply): AxiResult {
  const data: ActionReply = { ...reply, message: displayCardRefs(reply.message) };
  if (typeof reply.card === "string") data.card = cardLabel(reply.card);
  if (typeof reply.title === "string") data.title = displayCardRefs(reply.title);
  return ok(data);
}

function parseOpenUiFlag(f: ParsedFlags, help: string): { readonly ok: true; readonly value?: string } | { readonly ok: false; readonly res: AxiResult } {
  let openui = typeof f.openui === "string" ? f.openui : undefined;
  if (typeof f.file === "string") {
    if (openui !== undefined) return { ok: false, res: usageErr("Provide --openui or --file, not both.", help) };
    const path = f.file;
    try { openui = readFileSync(path, "utf8"); }
    catch { return { ok: false, res: cmdErr(`Could not read OpenUI file: ${path}`) }; }
  }
  if (openui !== undefined) {
    const error = validateOpenUi(openui);
    if (error) return { ok: false, res: usageErr(error, help) };
  }
  return { ok: true, value: openui };
}
const truncate = (text: string, limit: number, full: boolean) => (full || text.length <= limit ? { text, truncated: false } : { text: `${text.slice(0, limit)} ... (truncated, ${text.length} chars total)`, truncated: true });
const cardRow = (c: Card, fields: readonly string[]) => {
  const all: Record<string, unknown> = { id: cardLabel(c.id), state: c.state, ...(c.workerStatus ? { workerStatus: c.workerStatus } : {}), holder: c.holder, title: displayCardRefs(c.title), project: c.project ?? "", mate: c.mate, host: c.host ?? "", needs: c.needs.map(cardLabel).join(",") };
  return Object.fromEntries(fields.filter((f) => f in all).map((f) => [f, all[f]]));
};

function renderCardDetail(detail: NonNullable<ReturnType<AxiBackend["getCardDetail"]>>, full: boolean, fullCmd: string): Record<string, unknown> {
  const { card, entries, initiative, unblocks } = detail, body = truncate(displayCardRefs(card.body), 1200, full), shown = full ? entries : entries.slice(-10);
  let truncated = body.truncated || shown.length < entries.length;
  const formatted = shown.map((e) => {
    const t = truncate(displayCardRefs(e.text), 600, full), report = readReport(e);
    if (t.truncated) truncated = true;
    if (report) return { id: e.id, by: displayCardRefs(e.by), kind: e.kind, text: full ? t.text : formatReportLine(card.id, t.text, report), ...(full ? { report: displayReport(report) } : {}) };
    return { by: displayCardRefs(e.by), kind: e.kind, text: t.text };
  });
  return {
    card: {
      id: cardLabel(card.id), title: displayCardRefs(card.title), state: card.state, ...(card.workerStatus ? { worker_status: card.workerStatus } : {}), holder: card.holder, ...(card.sharedBrowser ? { browser: "shared" } : {}),
      project: card.project ?? "none", branch: card.branchName ?? "none", ...(card.prUrl ? { pr: card.prUrl } : {}),
      ...(card.captainMsgId !== null && card.captainMsgId >= 0 ? { captain_msg_id: card.captainMsgId } : {}),
      ...(card.watch ? { deployment: card.watch } : {}),
      ...(card.needs.length ? { needs: card.needs.map(cardLabel).join(", ") } : {}),
      ...(unblocks.length ? { unblocks: unblocks.map((u) => `${cardLabel(u.id)} (${u.state})`).join(", ") } : {}),
      ...(initiative ? { initiative: initiative.title } : {}),
      ...(card.snoozeUntil ? { snooze_until: new Date(card.snoozeUntil).toISOString() } : {}),
      ...(card.cardUi?.openui ? { visual: "openui" } : {}),
      ...(card.plan && (card.plan.openui || Object.keys(card.plan.uiState).length) ? {
        approved_plan: "openui",
        ...(Object.keys(card.plan.uiState).length ? { approved_plan_state: card.plan.uiState } : {}),
      } : {}),
      ...(card.result ? { result: displayCardRefs(card.result) } : {}),
      entries_count: entries.length,
    },
    body: body.text, ...(formatted.length ? { entries: formatted } : {}), ...(truncated ? { help: [`Run \`${fullCmd}\` to see complete body and all ${entries.length} entries`] } : {}),
  };
}

function handleCardsList(backend: AxiBackend, bin: string, args: readonly string[], allowCreateHint: boolean): AxiResult {
  const listCmd = allowCreateHint ? `${bin} card list` : `${bin} cards`;
  const p = parseCmd(args, `${listCmd} [flags]`, "List Fleet cards", { holder: ["string", "Filter by current holder"], all: ["boolean", "Include done and canceled cards"], limit: ["number", "Max cards to return (default 100)"], fields: ["string", "Comma-separated fields"] }, { status: "all", owner: "holder" });
  if (!p.ok) return p.res;
  const holder = p.f.holder as string | undefined, all = Boolean(p.f.all), limit = Math.max(1, Math.min(500, Number(p.f.limit ?? 100) || 100));
  const fields = (p.f.fields as string | undefined)?.split(",").map((s) => s.trim()).filter(Boolean) ?? ["id", "state", "holder", "title"];
  const matched = backend.listCards({ holder }).filter((c) => all || (c.state !== "done" && c.state !== "canceled"));
  if (!matched.length) {
    const scope = [holder && `holder=${holder}`, !all && "open"].filter(Boolean).join(", ");
    return ok({ cards: `0 ${scope ? `${scope} ` : ""}cards found`, ...(allowCreateHint ? { help: [`Run \`${bin} card create --title "..." --ask\` to create a card`, `Run \`${listCmd} --all\` to include closed cards`] } : !all ? { help: [`Run \`${listCmd} --all\` to include closed cards`] } : {}) });
  }
  const shown = matched.slice(0, limit);
  return ok({ count: shown.length < matched.length ? `${shown.length} of ${matched.length} total` : `${matched.length} total`, cards: shown.map((c) => cardRow(c, fields)), help: [`Run \`${bin} card <id>\` to inspect a card`, ...(shown.length < matched.length ? [`Run \`${listCmd} --limit ${matched.length}\` to list all ${matched.length} cards`] : [])] });
}

function handleCardView(backend: AxiBackend, bin: string, rest: readonly string[], fixedId?: string): AxiResult {
  const p = parseCardCmd(rest, `${bin} card${fixedId ? "" : " <id>"} [--full]`, "Read card details and entries", { full: ["boolean", "Show complete card body and all entries"] });
  if (!p.ok) return p.res;
  const id = fixedId ?? p.pos[0], detail = id ? backend.getCardDetail(id) : null;
  if (!id) return usageErr("card id is required", p.help);
  return detail ? ok(renderCardDetail(detail, Boolean(p.f.full), `${bin} card${fixedId ? "" : ` '${cardLabel(id)}'`} --full`)) : cmdErr(`Card ${cardLabel(id)} not found.`, fixedId ? undefined : `Run \`${bin} card list --all\` to list cards`);
}

const handleStatus = async (backend: AxiBackend, bin: string, rest: readonly string[]) => {
  const p = parseCmd(rest, `${bin} status [--probe]`, "Inspect live Fleet health, machines, projects, and issues", { probe: ["boolean", "Live-probe remote SSH machines"] }, { "probe-machines": "probe" });
  return p.ok ? ok(await backend.getStatus(Boolean(p.f.probe))) : p.res;
};
const handleOverview = (backend: AxiBackend, bin: string, roleDir: string, description: string, help: string[]) => {
  const open = backend.listCards().filter((c) => c.state !== "done" && c.state !== "canceled");
  return ok({ bin: `~/.fleet-v4/shims/${roleDir}/${bin}`, description, pulse: backend.getPulse(), count: `${Math.min(open.length, 20)} of ${open.length} open`, cards: open.length ? open.slice(0, 20).map((c) => cardRow(c, ["id", "state", "holder", "title"])) : "0 open cards", help });
};

const SETUP_SPECS: Record<string, readonly [string, FlagMap]> = {
  scan_machines: ["Discover SSH and Tailscale machines", {}],
  scan_repos: ["Scan a machine for git repositories", { "host-id": ["string", "Machine id"], "search-path": ["string", "Directory to scan"] }],
  add_machine: ["Add and bootstrap an SSH machine", { "ssh-target": ["string!", "SSH host or user@host"], id: ["string", "Machine id"], name: ["string", "Display label"], "max-concurrent-workers": ["number", "Concurrent worker cap"] }],
  remove_machine: ["Remove a machine", { id: ["string!", "Machine id"] }],
  add_repo: ["Clone and register a project", { source: ["string!", "Git URL or path"], id: ["string", "Project id"], name: ["string", "Project name"], "host-id": ["string", "Machine id"], "pin-machine": ["boolean", "Only run workers on the specified machine; use --pin-machine=false to restore automatic placement"], "base-branch": ["string", "Default base branch"], "cow-paths": ["list", "Copy-on-write paths"], "startup-script": ["string", "Worktree startup script"] }],
  update_repo: ["Update project settings", { deploy: ["string", "JSON: liveVersion, health, smoke, windowMinutes, timeoutMinutes, refreshOnMerge (opt in to fast-forward the managed checkout after approved merges). Use null to disable."], id: ["string!", "Project id"], name: ["string", "Project name"], "host-id": ["string", "Machine id"], "pin-machine": ["boolean", "Only run workers on the specified machine; use --pin-machine=false to restore automatic placement"], "base-branch": ["string", "Base branch"], "cow-paths": ["list", "Copy-on-write paths"], "startup-script": ["string", "Worktree startup script"] }],
  remove_repo: ["Remove a project", { id: ["string!", "Project id"] }],
  update_charter: ["Update the First Mate or Dreamer charter, or a project charter", { id: ["string", "firstmate (default) or dreamer"], project: ["string", "Project id whose charter to update instead"], charter: ["string!", "Charter markdown"] }],
};

async function runWorkerAxi(principal: Extract<AxiPrincipal, { readonly role: "worker" }>, backend: AxiBackend, args: readonly string[]): Promise<AxiResult> {
  const bin = "fleet-worker", [cmd, ...rest] = args, topHelp = `usage: ${bin} [command] [flags]\ndescription: Interact with your assigned task card\ncommands:\n  skill [name [file]] | card | rename-branch <name> | report | handoff`;
  if (!cmd) {
    const detail = backend.getCardDetail(principal.cardId);
    if (!detail) return cmdErr(`Assigned card ${cardLabel(principal.cardId)} not found.`);
    const view = renderCardDetail(detail, false, `${bin} card --full`);
    return ok({ bin: `~/.fleet-v4/shims/worker/${bin}`, description: "Interact with your assigned task card", ...view, help: [...(Array.isArray(view.help) ? (view.help as string[]) : []), `Use \`${bin} report --status in-review --summary "..."\` while running validation/no-mistakes, \`--status ready-to-merge\` when verified and ready for your mate to approve, \`--status merged\` once landed on approval, or \`--status done|blocked|needs-decision\` to hand back to your mate.`] });
  }
  if (cmd === "--help" || cmd === "-h" || cmd === "help") return ok(topHelp);
  if (cmd === "--version" || cmd === "-v" || cmd === "-V") return ok(FLEET_AXI_VERSION);
  if (cmd === "card" || cmd === "view") return handleCardView(backend, bin, rest, principal.cardId);
  if (cmd === "rename-branch") {
    const p = parseCmd(rest, `${bin} rename-branch <name>`, "Rename the unpublished card branch once", {});
    if (!p.ok) return p.res;
    if (p.pos.length !== 1) return usageErr("Expected one branch name.", p.help);
    try { await backend.renameBranch(principal, p.pos[0]!); return ok({ branch: p.pos[0]! }); }
    catch (err) { return cmdErr(err instanceof Error ? err.message : String(err)); }
  }
  if (cmd === "report" || cmd === "handoff") {
    const alias = cmd === "handoff";
    const p = parseCmd(rest, `${bin} ${cmd} ${alias ? "" : "--status <status> "}--summary "..." [flags]`, "Record a worker report.", { status: [alias ? "string" : "string!", alias ? "ready-to-merge, done, merged, or needs-decision" : REPORT_STATUSES.join(", ")], summary: ["string!", "Concise outcome or Markdown findings for a plan handoff"], evidence: ["string", "Observed verification or live proof"], commit: ["string", "Full SHA of the delivered commit"], needs: ["string", "What you need next"], recommendation: ["string", "Optional concise recommendation (alias for --needs)"], pr: ["string", "Full GitHub pull request URL"], "reply-to": ["string", "Entry ID you are responding to"] });
    if (!p.ok) return p.res;
    if (p.pos.length) return usageErr("Unexpected positional arguments.", p.help);
    const status = (p.f.status as string | undefined) ?? (p.f.recommendation || p.f.needs ? "needs-decision" : "done");
    if (alias && status !== "ready-to-merge" && status !== "done" && status !== "merged" && status !== "needs-decision") return usageErr("handoff accepts only ready-to-merge, done, merged, or needs-decision.", p.help);
    const parsed = WorkerReportSchema.safeParse({ status, summary: p.f.summary, evidence: p.f.evidence, commit: p.f.commit, needs: p.f.needs ?? p.f.recommendation, pr: p.f.pr, replyTo: p.f["reply-to"] });
    if (!parsed.success) return usageErr(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "), p.help);
    const res = await backend.workerReport(principal, parsed.data);
    return res.status === "failed" ? cmdErr(displayCardRefs(res.message)) : cardResult(alias ? { ...res, status: "handed_off" } : res);
  }
  return usageErr(`unknown command '${cmd}' (valid: card, rename-branch, report, handoff)`, topHelp);
}

async function runDreamerAxi(principal: Extract<AxiPrincipal, { readonly role: "dreamer" }>, backend: AxiBackend, args: readonly string[]): Promise<AxiResult> {
  const bin = "fleet-dreamer", [cmd, ...rest] = args, topHelp = `usage: ${bin} [command] [flags]\ndescription: Read-only Fleet inspection and First Mate alerting\ncommands: cards | card <id> | status | alert`;
  if (!cmd) return handleOverview(backend, bin, "dreamer", "Read-only Fleet inspection and First Mate alerting", [`Run \`${bin} card <id>\` to inspect a card`, `Run \`${bin} status\` to inspect machines, projects, and issues`, `Run \`${bin} alert --prompt "<findings>"\` only if genuinely worth waking First Mate`]);
  if (cmd === "--help" || cmd === "-h" || cmd === "help") return ok(topHelp);
  if (cmd === "--version" || cmd === "-v" || cmd === "-V") return ok(FLEET_AXI_VERSION);
  if (cmd === "cards") return handleCardsList(backend, bin, rest, false);
  if (cmd === "card" || cmd === "view") return handleCardView(backend, bin, rest);
  if (cmd === "status") return handleStatus(backend, bin, rest);
  if (cmd === "alert") { const p = parseCmd(rest, `${bin} alert --prompt "..."`, "Send at most one prioritized alert to First Mate", { prompt: ["string!", "Prioritized research findings starting with UTC timestamp"] }); return p.ok ? ok({ status: "ok", message: await backend.dreamerAlert(principal, p.f.prompt as string) }) : p.res; }
  return usageErr(`unknown command '${cmd}' (valid: cards, card, status, alert)`, topHelp);
}

const sharedBrowserFlag = ["boolean", "Let this dispatch lease Fleet's signed-in Chrome instead of isolated Chrome"] as const;
const fromChatFlag = ["boolean", "Reclaim a card held by the captain in Inbox when the captain answered in chat instead"] as const;
const CARD_VISUAL_FLAGS: FlagMap = {
  summary: ["string", "Plain text summary, wrapped in OpenUI if no program is given"],
  openui: ["string", "OpenUI Lang program for the card body"],
  file: ["string", "Path to an OpenUI program file (conventionally .oui)"],
};

async function runMateCardAxi(principal: Extract<AxiPrincipal, { readonly role: "mate" }>, backend: AxiBackend, bin: string, rest: readonly string[]): Promise<AxiResult> {
  const cardHelp = `usage: ${bin} card <subcommand> [flags]\ndescription: Manage Fleet cards through their full lifecycle (create, update, ask, dispatch, return, attach, close, cancel, list, get, needs, initiative)\nCard IDs: use 42 or '#42' (quote # in shells).\nsubcommands:\n  create | update <id> | dispatch <id> | ask <id> | return <id> | attach <id> <file...> | close <id> | cancel <id> | list | get <id> | <id> | needs <id> | initiative <id>`;
  const [sub, ...args] = rest;
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") return ok(cardHelp);
  if (sub === "list" || sub === "ls") return handleCardsList(backend, bin, args, true);
  if (sub === "get" || sub === "view") return handleCardView(backend, bin, args);
  if (/^c-[a-z0-9]/u.test(cardKey(sub))) return handleCardView(backend, bin, rest);

  if (sub === "create") {
    const p = parseCardCmd(args, `${bin} card create [--title "..."] [--body "..."] [--project <id>] [--openui '...' | --file <path>] [--ask | --dispatch] [flags]`, "Create a Fleet card. --ask also posts it inline in chat; run `fleet card dispatch <id>` to start a worker.", {
      title: ["string", "Short title (required unless --body is given)"],
      body: ["string", "Brief worker instructions (locked decisions and ## Out of scope) or background notes"],
      project: ["string", "Project id"],
      "branch-from": ["string", "Card id to branch from"],
      needs: ["list", "Prerequisite card ids"],
      blocks: ["list", "Open card IDs blocked on this card"],
      initiative: ["string", "Initiative id"],
      ask: ["boolean", "Put the card in the captain's Inbox (holder=captain)"],
      dispatch: ["boolean", "Immediately dispatch a worker on this card"],
      fork: ["boolean", "Fork First Mate's live session context into the dispatched worker (preserves prefix cache)"],
      "shared-browser": sharedBrowserFlag,
      "force-ask": ["boolean", "Bypass repeat-decision gate when --ask is used"],
      ...CARD_VISUAL_FLAGS,
    }, { repo: "project", need: "needs" });
    if (!p.ok) return p.res;
    if (p.f["shared-browser"] && !p.f.dispatch) return usageErr("--shared-browser requires --dispatch.", p.help);
    if (p.f.fork && !p.f.dispatch) return usageErr("--fork requires --dispatch.", p.help);
    if (p.f.ask && p.f.dispatch) return usageErr("Use either --ask or --dispatch, not both.", p.help);
    const blocks = p.f.blocks as string[] | undefined;
    if (blocks?.length && p.f.dispatch) return usageErr("Cannot combine --blocks with --dispatch.", p.help);
    const visualParsed = parseOpenUiFlag(p.f, p.help);
    if (!visualParsed.ok) return visualParsed.res;
    const title = typeof p.f.title === "string" ? p.f.title.trim() : "";
    const body = typeof p.f.body === "string" ? p.f.body : undefined;
    const rawSummary = typeof p.f.summary === "string" ? p.f.summary.trim() : "";
    if (!title && !body?.trim()) return usageErr("Provide --title or --body.", p.help);
    if (p.f.dispatch && !body?.trim()) return usageErr("--body is required when using --dispatch.", p.help);
    if (p.f.ask && !title) return usageErr("--title is required when using --ask.", p.help);
    if (p.f.ask && !visualParsed.value && !rawSummary && !body?.trim()) return usageErr("--ask needs --openui, --file, --summary, or --body alongside --title.", p.help);
    const summary = rawSummary || undefined;
    const reply = await backend.createCard(principal, {
      title: title || undefined,
      body,
      project: p.f.project as string | undefined,
      branchFrom: p.f["branch-from"] as string | undefined,
      needs: p.f.needs as string[] | undefined,
      blocks,
      initiativeId: p.f.initiative as string | undefined,
      summary,
      openui: visualParsed.value,
      ask: Boolean(p.f.ask),
      dispatch: Boolean(p.f.dispatch),
      fork: Boolean(p.f.fork),
      sharedBrowser: Boolean(p.f["shared-browser"]),
      forceAsk: Boolean(p.f["force-ask"]),
    });
    return reply.status === "failed" && !p.f.ask ? cmdErr(displayCardRefs(reply.message), `Run \`${bin} status\` to list configured projects`) : cardResult(reply);
  }

  if (sub === "update") {
    const p = parseCardCmd(args, `${bin} card update <card_id> [flags]`, "Update a card's OpenUI program, title or body in place while preserving captain UI selections.", {
      title: ["string", "Updated title"],
      body: ["string", "Updated brief or background notes"],
      project: ["string", "Assign project id"],
      reply: ["string", "Answer to the captain's question or note shown inside the card"],
      ...CARD_VISUAL_FLAGS,
    }, { repo: "project" });
    if (!p.ok) return p.res;
    if (!p.pos[0] || p.pos.length !== 1) return usageErr("Expected one card ID", p.help);
    const visualParsed = parseOpenUiFlag(p.f, p.help);
    if (!visualParsed.ok) return visualParsed.res;
    const rawReply = typeof p.f.reply === "string" ? p.f.reply.trim() : "";
    const hasChanges = p.f.title !== undefined || p.f.body !== undefined || p.f.project !== undefined || p.f.summary !== undefined || visualParsed.value !== undefined || Boolean(rawReply);
    if (!hasChanges) return usageErr("Provide at least one field to update (--openui, --file, --title, --body, --summary, --reply, or --project).", p.help);
    const reply = await backend.updateCard(principal, {
      cardId: p.pos[0],
      title: p.f.title as string | undefined,
      body: p.f.body as string | undefined,
      project: p.f.project as string | undefined,
      summary: p.f.summary as string | undefined,
      openui: visualParsed.value,
      reply: rawReply || undefined,
    });
    return reply.status === "failed" ? cmdErr(displayCardRefs(reply.message)) : cardResult(reply);
  }

  if (sub === "dispatch") {
    const p = parseCardCmd(args, `${bin} card dispatch <card_id> [--body "..."] [--project <id>] [--from-chat] [flags]`, "Dispatch a worker on an existing card (snapshots its approved visual plan and selections).", {
      body: ["string", "Short worker brief: locked decisions, review overrides and ## Out of scope"],
      fork: ["boolean", "Fork First Mate's live session context into the dispatched worker (preserves prefix cache)"],
      "shared-browser": sharedBrowserFlag,
      "from-chat": fromChatFlag,
      title: ["string", "Updated short title"],
      project: ["string", "Project id"],
      "branch-from": ["string", "Card id to branch from"],
      needs: ["list", "Prerequisite card ids"],
    }, { repo: "project", need: "needs" });
    if (!p.ok) return p.res;
    if (!p.pos[0] || p.pos.length !== 1) return usageErr("Expected one card ID", p.help);
    const reply = await backend.dispatchCard(principal, {
      sharedBrowser: Boolean(p.f["shared-browser"]),
      fromChat: Boolean(p.f["from-chat"]),
      cardId: p.pos[0],
      body: p.f.body as string | undefined,
      title: p.f.title as string | undefined,
      project: p.f.project as string | undefined,
      branchFrom: p.f["branch-from"] as string | undefined,
      needs: p.f.needs as string[] | undefined,
      fork: Boolean(p.f.fork),
    });
    return reply.status === "failed" ? cmdErr(displayCardRefs(reply.message), `Run \`${bin} status\` to list configured projects`) : cardResult(reply);
  }

  if (sub === "ask") {
    const p = parseCardCmd(args, `${bin} card ask <card_id> [flags]`, "Put an existing card in the captain's Inbox for review or decision. The card also appears inline in chat automatically.", {
      title: ["string", "Optional updated title"],
      reply: ["string", "Answer to the captain's question or note shown directly inside the Inbox card"],
      "force-ask": ["boolean", "Bypass repeat-decision gate"],
      ...CARD_VISUAL_FLAGS,
    });
    if (!p.ok) return p.res;
    if (!p.pos[0] || p.pos.length !== 1) return usageErr("Expected one card ID", p.help);
    const visualParsed = parseOpenUiFlag(p.f, p.help);
    if (!visualParsed.ok) return visualParsed.res;
    const rawSummary = typeof p.f.summary === "string" ? p.f.summary.trim() : "";
    const summary = rawSummary || undefined;
    const rawReply = typeof p.f.reply === "string" ? p.f.reply.trim() : "";
    const reply = await backend.askCard(principal, {
      cardId: p.pos[0],
      title: typeof p.f.title === "string" && p.f.title.trim() ? p.f.title.trim() : undefined,
      summary,
      openui: visualParsed.value,
      reply: rawReply || undefined,
      forceAsk: Boolean(p.f["force-ask"]),
    });
    return cardResult(reply);
  }

  if (sub === "return") {
    const p = parseCardCmd(args, `${bin} card return <card_id> --summary "..." [--approve | --resume-watch | --build-plan] [--from-chat]`, "Return a held card to its worker with guidance", {
      approve: ["boolean", "Approve this worker to merge the reviewed PR"],
      "shared-browser": sharedBrowserFlag,
      "from-chat": fromChatFlag,
      "resume-watch": ["boolean", "Re-park a timeout-blocked deployment watch with a fresh deploy timeout"],
      "build-plan": ["boolean", "Resume the investigating worker to build the plan the captain just approved on this card"],
      summary: ["string!", "Decision, answer, or guidance"],
    });
    if (!p.ok) return p.res;
    if (!p.pos[0] || p.pos.length !== 1) return usageErr("Expected one card ID", p.help);
    if (p.f["resume-watch"] && p.f["shared-browser"]) return usageErr("Cannot combine --resume-watch and --shared-browser.", p.help);
    try {
      const card = await backend.returnWorker(p.pos[0], p.f.summary as string, { sharedBrowser: Boolean(p.f["shared-browser"]), fromChat: Boolean(p.f["from-chat"]), approve: p.f.approve === true, resumeWatch: p.f["resume-watch"] === true, buildPlan: p.f["build-plan"] === true });
      return ok({ status: "returned", card: cardLabel(card.id), state: card.state, holder: card.holder });
    } catch (e) { return cmdErr(e instanceof Error ? e.message : String(e)); }
  }

  if (sub === "attach") {
    const p = parseCardCmd(args, `${bin} card attach <card_id> <file...> [--name "..."] [--mime "..."]`, "Attach one or more local files to a card and return their /api/attachments URLs", {
      name: ["string", "Override attachment filename (single file only)"],
      mime: ["string", "Override MIME type (auto-detected from extension by default)"],
    });
    if (!p.ok) return p.res;
    if (!p.pos[0] || p.pos.length < 2) return usageErr("Expected a card ID followed by at least one file path.", p.help);
    if (p.f.name !== undefined && p.pos.length > 2) return usageErr("--name can only be used when attaching a single file.", p.help);
    const reply = await backend.attachCard(principal, {
      cardId: p.pos[0],
      paths: p.pos.slice(1),
      name: typeof p.f.name === "string" && p.f.name.trim() ? p.f.name.trim() : undefined,
      mimeType: typeof p.f.mime === "string" && p.f.mime.trim() ? p.f.mime.trim() : undefined,
    });
    return reply.status === "failed" ? cmdErr(displayCardRefs(reply.message)) : cardResult(reply);
  }

  if (sub === "close" || sub === "cancel") {
    const closing = sub === "close";
    const p = parseCardCmd(args, `${bin} card ${sub} <card_id> --${closing ? "result" : "reason"} "..."`, closing ? "Mark a finished card done" : "Cancel an obsolete card", closing ? { result: ["string!", "Concise final result"] } : { reason: ["string!", "Why canceled"], "cancel-exclusive-needs": ["boolean", "Also cancel exclusive unmet needs"] });
    if (!p.ok) return p.res;
    if (!p.pos[0]) return usageErr("card id is required", p.help);
    try {
      const r = closing ? backend.closeCard(principal, p.pos[0], p.f.result as string) : backend.cancelCard(principal, p.pos[0], p.f.reason as string, Boolean(p.f["cancel-exclusive-needs"]));
      return r.status === "not_found" ? cmdErr(r.message, `Run \`${bin} card list --all\` to list cards`) : cardResult({ ...r, card: p.pos[0] });
    } catch (e) { return cmdErr(e instanceof Error ? e.message : String(e)); }
  }

  if (sub === "needs") {
    const p = parseCardCmd(args, `${bin} card needs <card_id> --add <id1,id2>`, "Attach prerequisite cards to an open card", { add: ["list!", "Prerequisite card ids"] });
    if (!p.ok) return p.res;
    if (!p.pos[0]) return usageErr("card id is required", p.help);
    const reply = backend.addNeeds(p.pos[0], p.f.add as string[]);
    return reply.status === "failed" ? cmdErr(displayCardRefs(reply.message)) : cardResult(reply);
  }

  if (sub === "initiative") {
    const p = parseCardCmd(args, `${bin} card initiative <card_id> <initiative_id|none>`, "Manually set or clear the initiative", {});
    if (!p.ok) return p.res;
    const [cardId, initiativeId] = p.pos;
    if (!cardId || !initiativeId) return usageErr("card and initiative are required", p.help);
    try { const card = backend.assignInitiative(cardId, initiativeId === "none" ? null : initiativeId); return card ? ok({ card: cardLabel(card.id), initiative: card.initiativeId ?? "none" }) : cmdErr("Card not found"); } catch (err) { return cmdErr(String(err)); }
  }

  return usageErr(`unknown card subcommand '${sub}' (valid: create, update, dispatch, ask, return, attach, close, cancel, list, get, needs, initiative)`, cardHelp);
}

async function runMateForkAxi(backend: AxiBackend, bin: string, rest: readonly string[]): Promise<AxiResult> {
  const forkHelp = `usage: ${bin} fork <create|list|finish|promote> [flags]\ndescription: Manage interactive session forks\nsubcommands:\n  create | list | finish <fork_id> | promote <fork_id>`;
  const [sub, ...args] = rest;
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") return ok(forkHelp);
  if (sub === "list" || sub === "ls") {
    const p = parseCmd(args, `${bin} fork list [--all]`, "List interactive session forks", { all: ["boolean", "Include archived forks"] });
    if (!p.ok) return p.res;
    const forks = backend.listForks?.(Boolean(p.f.all)) ?? [];
    return ok({
      count: `${forks.length} total`,
      forks: forks.map((f) => ({ id: f.id, status: f.status, title: f.title, project: f.project ?? "", branch: f.branchName ?? "", ...(f.cardId ? { card: cardLabel(f.cardId) } : {}) })),
    });
  }
  if (sub === "create") {
    const p = parseCmd(args, `${bin} fork create [--title "..."] [--project <id>] [--prompt "..."]`, "Create a live interactive session fork inheriting First Mate's conversation context", {
      title: ["string", "Optional title (auto-named from prompt or recent topic if omitted)"],
      project: ["string", "Optional project id to provision an isolated worktree"],
      prompt: ["string", "Optional initial message to send in the forked session"],
    }, { repo: "project" });
    if (!p.ok) return p.res;
    if (!backend.createFork) return cmdErr("Session forking is unavailable.");
    const reply = await backend.createFork({ title: p.f.title as string | undefined, project: p.f.project as string | undefined, prompt: p.f.prompt as string | undefined });
    return reply.status === "failed" ? cmdErr(displayCardRefs(reply.message)) : cardResult(reply);
  }
  if (sub === "finish") {
    const p = parseCmd(args, `${bin} fork finish <fork_id> [--note "..."] [--wake]`, "Archive an interactive fork and hand back a concise summary to First Mate", {
      note: ["string", "Optional closing note"],
      wake: ["boolean", "Wake First Mate to act on the handback summary"],
    });
    if (!p.ok) return p.res;
    if (!p.pos[0] || p.pos.length !== 1) return usageErr("Expected one fork ID", p.help);
    if (!backend.finishFork) return cmdErr("Session forking is unavailable.");
    const reply = await backend.finishFork({ forkId: p.pos[0], note: p.f.note as string | undefined, wake: Boolean(p.f.wake) });
    return reply.status === "failed" ? cmdErr(displayCardRefs(reply.message)) : cardResult(reply);
  }
  if (sub === "promote") {
    const p = parseCmd(args, `${bin} fork promote <fork_id> [--dispatch] [--body "..."]`, "Link or promote an interactive fork to a tracked Fleet card", {
      dispatch: ["boolean", "Hand off the promoted card to an autonomous worker"],
      body: ["string", "Optional card brief"],
    });
    if (!p.ok) return p.res;
    if (!p.pos[0] || p.pos.length !== 1) return usageErr("Expected one fork ID", p.help);
    if (!backend.promoteFork) return cmdErr("Session forking is unavailable.");
    const reply = await backend.promoteFork({ forkId: p.pos[0], dispatch: Boolean(p.f.dispatch), body: p.f.body as string | undefined });
    return reply.status === "failed" ? cmdErr(displayCardRefs(reply.message)) : cardResult(reply);
  }
  return usageErr(`unknown fork subcommand '${sub}' (valid: create, list, finish, promote)`, forkHelp);
}

async function runMateAxi(principal: Extract<AxiPrincipal, { readonly role: "mate" }>, backend: AxiBackend, args: readonly string[]): Promise<AxiResult> {
  const bin = "fleet", [cmd, ...rest] = args, topHelp = `usage: ${bin} [command] [flags]\ndescription: Operate Fleet cards, forks, projects and machines\ncommands:\n  card <create|update|dispatch|ask|return|attach|close|cancel|list|get|needs|initiative> | fork <create|list|finish|promote> | browser reclaim | daemon restart | trigger | discord <status|channels|history|react> | humanize [draft] | models | accounts | status | skill [name [file]] | setup <action>`;
  if (!cmd) return handleOverview(backend, bin, "mate", "Operate Fleet cards, projects and machines", [`Run \`${bin} card list\` or \`${bin} card <id>\` to inspect cards`, `Run \`${bin} fork create [--project <id>]\` to open an interactive session fork`, `Run \`${bin} card create --title "..." --ask\` to create a visual Plan Card`, `Run \`${bin} card dispatch <id> --project <id> --body "..."\` to start a worker`, `Run \`${bin} status\` to inspect machines, projects, and issues`]);
  if (cmd === "--help" || cmd === "-h" || cmd === "help") return ok(topHelp);
  if (cmd === "--version" || cmd === "-v" || cmd === "-V") return ok(FLEET_AXI_VERSION);
  if (cmd === "card") return runMateCardAxi(principal, backend, bin, rest);
  if (cmd === "fork") return runMateForkAxi(backend, bin, rest);
  if (cmd === "status") return handleStatus(backend, bin, rest);
  if (cmd === "browser") {
    const p = parseCmd(rest, `${bin} browser reclaim`, "End captain takeover and return shared Chrome to Fleet", {});
    if (!p.ok) return p.res;
    if (p.pos.length !== 1 || p.pos[0] !== "reclaim") return usageErr("Expected browser reclaim.", p.help);
    try { return ok(await backend.reclaimBrowser()); }
    catch (err) { return cmdErr(err instanceof Error ? err.message : String(err)); }
  }
  if (cmd === "daemon") {
    const p = parseCmd(rest, `${bin} daemon restart`, "Schedule a graceful Fleet restart after active turns and worker tools finish", {});
    if (!p.ok) return p.res;
    if (p.pos.length !== 1 || p.pos[0] !== "restart") return usageErr("Expected daemon restart.", p.help);
    if (!backend.restartDaemon) return cmdErr("Fleet daemon restart is unavailable in this process.");
    const reply = await backend.restartDaemon();
    return reply.status === "failed" ? cmdErr(reply.message) : ok(reply);
  }
  if (cmd === "trigger") {
    const p = parseCmd(rest, "fleet trigger add|ls|show|pause|resume|rm [id]", "Manage your watches and scheduled wakes", {
      when: ["string", "check:command, at:time, every:interval, cron:expression or event:type [filters]"], note: ["string", "Wake message"],
      every: ["string", "Check interval (s/m/h/d)"], until: ["string", "Expire after duration"], timezone: ["string", "Schedule timezone (default UTC)"],
      mode: ["string", "Check for success or changed stdout"], machine: ["string", "Host for shell checks"], "timeout-ms": ["number", "Check deadline"],
      repeat: ["boolean", "Keep firing"], "max-fires": ["number", "Limit repeat fires"], do: ["string", "wake or dispatch"], project: ["string", "Dispatch project"], body: ["string", "Dispatch brief"],
    });
    if (!p.ok) return p.res;
    const [op = "ls", id = ""] = p.pos;
    if (!["add","ls","show","pause","resume","rm"].includes(op) || (op === "add" || op === "ls" ? p.pos.length > 1 : p.pos.length !== 2) || (op !== "add" && Object.keys(p.f).length)) return usageErr("Invalid trigger command", p.help);
    const { ["max-fires"]: maxFires, ["timeout-ms"]: timeoutMs, ...spec } = p.f;
    try { return ok(backend.trigger(op, id, { ...spec, maxFires, timeoutMs })); }
    catch (err) { return usageErr(String(err), p.help); }
  }
  if (cmd === "discord") {
    const discordHelp = `usage: ${bin} discord <status|channels|history|react>\ndescription: Inspect Discord channels/history or react with emojis through the Discord bridge\nexamples:\n  ${bin} discord status\n  ${bin} discord channels\n  ${bin} discord history <channel_id> [--limit 20]\n  ${bin} discord react <channel_id> <message_id> <emoji>`;
    if (rest[0] === "--help" || rest[0] === "-h" || rest[0] === "help") return ok(discordHelp);
    if (!backend.discord) return cmdErr("Discord bridge is unavailable.");
    const res = await backend.discord(rest);
    return res.ok ? ok(res.data ?? { status: "ok" }) : cmdErr(res.error ?? "Discord command failed", discordHelp);
  }
  if (cmd === "models") { const p = parseCmd(rest, `${bin} models`, "Show current routing and health (read-only)", {}); return !p.ok ? p.res : p.pos.length || !backend.getModels ? usageErr("Read-only command", p.help) : ok(await backend.getModels()); }
  if (cmd === "accounts") { const p = parseCmd(rest, `${bin} accounts [list|status]`, "List account status (read-only)", {}); return !p.ok ? p.res : p.pos.length > 1 || (p.pos[0] && !["list", "status"].includes(p.pos[0])) ? usageErr("Read-only command", p.help) : ok({ accounts: await backend.getAccounts() }); }
  if (cmd === "setup") {
    const setupHelp = `usage: ${bin} setup <action> [flags]\nactions: ${Object.keys(SETUP_SPECS).map((k) => k.replaceAll("_", "-")).join(", ")}`, rawAction = rest[0];
    if (!rawAction || rawAction === "--help" || rawAction === "-h") return ok(setupHelp);
    const action = rawAction.replaceAll("-", "_"), spec = SETUP_SPECS[action];
    if (!spec) return usageErr(`unknown setup action '${rawAction}'`, setupHelp);
    const p = parseCmd(rest.slice(1), `${bin} setup ${rawAction} [flags]`, spec[0], spec[1]);
    if (!p.ok) return p.res;
    const f = p.f;
    const reply = await backend.runSetup(principal, { action, id: f.id as string | undefined, project: f.project as string | undefined, name: f.name as string | undefined, source: f.source as string | undefined, sshTarget: f["ssh-target"] as string | undefined, hostId: f["host-id"] as string | undefined, pinMachine: f["pin-machine"] as boolean | undefined, baseBranch: f["base-branch"] as string | undefined, cowPaths: f["cow-paths"] as string[] | undefined, deploy: f.deploy as string | undefined, startupScript: f["startup-script"] as string | undefined, charter: f.charter as string | undefined, searchPath: f["search-path"] as string | undefined, maxConcurrentWorkers: f["max-concurrent-workers"] as number | undefined });
    return reply.status === "failed" ? cmdErr(reply.message) : ok({ ...reply, action });
  }
  return usageErr(`unknown command '${cmd}' (valid: card, fork, browser, daemon, trigger, discord, humanize, models, accounts, status, skill, setup)`, topHelp);
}

async function runForkAxi(principal: Extract<AxiPrincipal, { readonly role: "fork" }>, backend: AxiBackend, args: readonly string[]): Promise<AxiResult> {
  const bin = "fleet", [cmd, ...rest] = args, topHelp = `usage: ${bin} <status|card <id>|cards|skill|humanize> [flags]\ndescription: Read-only Fleet inspection and humanize inside an interactive session fork (${principal.forkId})`;
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") return ok(topHelp);
  if (cmd === "--version" || cmd === "-v" || cmd === "-V") return ok(FLEET_AXI_VERSION);
  if (cmd === "status") return handleStatus(backend, bin, rest);
  if (cmd === "cards") return handleCardsList(backend, bin, rest, false);
  if (cmd === "card") {
    if (rest[0] === "list" || rest[0] === "ls") return handleCardsList(backend, bin, rest.slice(1), false);
    if (rest[0] === "get" || rest[0] === "view") return handleCardView(backend, bin, rest.slice(1));
    if (rest[0] && /^c-[a-z0-9]/u.test(cardKey(rest[0]))) return handleCardView(backend, bin, rest);
    return cmdErr("Interactive forks cannot mutate Fleet cards directly. Work directly in this session and let the captain finish or promote the fork.");
  }
  return cmdErr(`Command '${cmd}' is restricted inside an interactive session fork. Only read-only inspection (status, cards, card <id>, skill) and humanize are available.`);
}

export async function runAxi(principal: AxiPrincipal, backend: AxiBackend, args: readonly string[]): Promise<AxiResult> {
  if (args[0] === "humanize" && principal.role !== "dreamer") {
    const p = parseCmd(args.slice(1), "fleet humanize [draft]", "Rewrite one quoted or piped external draft without sending. Check every fact before use.", {});
    if (!p.ok) return p.res;
    if (p.pos.length !== 1 || !p.pos[0]?.trim()) return usageErr("Pass one nonempty draft or pipe it on stdin.", p.help);
    try { return ok(await humanize(p.pos[0])); }
    catch (error) { return cmdErr((error as Error).message); }
  }
  if (args[0] === "skill" && principal.role !== "dreamer") {
    const help = "usage: fleet skill [name [file]]";
    if (args.length > 3) return usageErr("too many arguments", help);
    if (args[1] === "--help" || args[1] === "-h") return ok(help);
    const skills = skillsFor(principal.role === "worker" ? "worker" : "firstmate");
    if (!args[1]) return ok(skills.map((s) => `${s.name}: ${s.description}`).join("\n") || "No skills available.");
    const skill = skills.find((s) => s.name === args[1]), body = skill && readSkill(skill, args[2]);
    return body === undefined ? cmdErr("Skill or file not available.") : ok(body);
  }
  return principal.role === "worker" ? runWorkerAxi(principal, backend, args) : principal.role === "dreamer" ? runDreamerAxi(principal, backend, args) : principal.role === "fork" ? runForkAxi(principal, backend, args) : runMateAxi(principal, backend, args);
}
