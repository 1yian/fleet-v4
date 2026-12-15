import { existsSync, readFileSync } from "node:fs";
import { extname } from "node:path";
import { encode as encodeToon } from "@toon-format/toon";
import {
  CardTodoSchema, formatReportLine, readReport, REPORT_STATUSES, SecretRefSchema, WorkerReportSchema,
  type Card, type CardAction, type CardTodo, type Entry, type FleetPulse, type SecretRef, type StructuredAction, type WorkerReport,
} from "../board/types.ts";
import { VaultError, type VaultRequest } from "../security/bitwardenVault.ts";
import { validateCanvasSource } from "../ui/canvas.ts";
import { getUiGuide, UI_GUIDE_TOPICS } from "../ui/guides.ts";
import { validateOpenUi } from "../ui/openuiSpec.ts";
import { FLEET_AXI_VERSION } from "./shims.ts";
import { readSkill, skillsFor } from "./skills.ts";

export interface VisualInput {
  readonly openui?: string;
  readonly canvas?: { readonly kind: "html" | "tsx"; readonly source: string; readonly title?: string; readonly summary?: string };
}

export type AxiPrincipal =
  | { readonly role: "mate"; readonly mateId: string; readonly convId?: string; readonly captain?: true }
  | { readonly role: "worker"; readonly cardId: string; readonly mateId: string; readonly convId: string; readonly epoch: number }
  | { readonly role: "dreamer"; readonly convId: string };

export interface AxiSetupInput {
  readonly action: string; readonly id?: string; readonly name?: string; readonly source?: string; readonly sshTarget?: string;
  readonly hostId?: string; readonly baseBranch?: string; readonly cowPaths?: readonly string[]; readonly startupScript?: string; readonly deploy?: string;
  readonly description?: string; readonly allowedRepos?: readonly string[]; readonly charter?: string;
  readonly searchPath?: string; readonly maxConcurrentWorkers?: number;
}
export type ActionReply = Record<string, unknown> & { readonly status: string; readonly message: string };
export interface AxiResult { readonly exitCode: 0 | 1 | 2; readonly stdout: string; readonly action?: StructuredAction; }
export interface CreateCardAxiArgs {
  readonly title?: string; readonly body?: string; readonly project?: string; readonly mate?: string;
  readonly branchFrom?: string; readonly needs?: readonly string[]; readonly blocks?: readonly string[]; readonly initiativeId?: string;
  readonly summary?: string; readonly recommendation?: string; readonly consequences?: string;
  readonly actions?: readonly CardAction[]; readonly todo?: CardTodo; readonly visual?: VisualInput;
  readonly ask?: boolean; readonly dispatch?: boolean; readonly forceAsk?: boolean;
}
export interface UpdateCardAxiArgs {
  readonly cardId: string; readonly title?: string; readonly body?: string; readonly project?: string;
  readonly summary?: string; readonly recommendation?: string; readonly consequences?: string;
  readonly actions?: readonly CardAction[]; readonly visual?: VisualInput;
}
export interface DispatchCardAxiArgs {
  readonly cardId: string; readonly title?: string; readonly body?: string; readonly project?: string;
  readonly mate?: string; readonly branchFrom?: string; readonly needs?: readonly string[];
}
export interface AskCardAxiArgs {
  readonly cardId: string; readonly title?: string; readonly summary?: string; readonly recommendation?: string;
  readonly consequences?: string; readonly actions?: readonly CardAction[]; readonly todo?: CardTodo;
  readonly visual?: VisualInput; readonly forceAsk?: boolean;
}
export interface AxiBackend {
  readonly vault: (mateId: string, request: VaultRequest) => Promise<Record<string, unknown> | string>;
  readonly trigger: (owner: string, op: string, id: string, spec: Record<string, unknown>) => Record<string, unknown>;
  readonly getPulse: () => FleetPulse;
  readonly listCards: (filter?: { readonly holder?: string; readonly mate?: string }) => Card[];
  readonly getCardDetail: (cardId: string) => { readonly card: Card; readonly entries: readonly Entry[]; readonly initiative: { readonly id: string; readonly title: string } | null; readonly unblocks: readonly { readonly id: string; readonly title: string; readonly state: string }[] } | null;
  readonly getModels?: () => Promise<Record<string, unknown>>;
  readonly getAccounts: () => Promise<readonly unknown[]>;
  readonly getStatus: (probeMachines: boolean) => Promise<Record<string, unknown>>;
  readonly createCard: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, args: CreateCardAxiArgs) => Promise<ActionReply>;
  readonly updateCard: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, args: UpdateCardAxiArgs) => Promise<ActionReply>;
  readonly dispatchCard: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, args: DispatchCardAxiArgs) => Promise<ActionReply>;
  readonly askCard: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, args: AskCardAxiArgs) => Promise<ActionReply>;
  readonly assignInitiative: (cardId: string, initiativeId: string | null) => Card | null;
  readonly addNeeds: (cardId: string, needs: readonly string[]) => ActionReply;
  readonly routeHold: (id: string, mate: string, command: "return" | "escalate", summary?: string, opts?: { readonly approve?: boolean; readonly resumeWatch?: boolean }) => Promise<Card> | Card;
  readonly closeCard: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, cardId: string, result: string) => { readonly status: "done" | "already_done" | "not_found"; readonly message: string; readonly result?: string };
  readonly cancelCard: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, cardId: string, reason: string, cancelExclusiveNeeds: boolean) => { readonly status: "canceled" | "already_canceled" | "not_found"; readonly message: string; readonly reason?: string };
  readonly runSetup: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, args: AxiSetupInput) => Promise<ActionReply>;
  readonly attachUi: (principal: Extract<AxiPrincipal, { readonly role: "mate" | "worker" }>, payload: VisualInput & { readonly cardId?: string }) => string;
  readonly renameBranch: (principal: Extract<AxiPrincipal, { readonly role: "worker" }>, name: string) => Promise<void>;
  readonly workerReport: (principal: Extract<AxiPrincipal, { readonly role: "worker" }>, report: WorkerReport, ui?: { readonly actions?: readonly CardAction[]; readonly visual?: VisualInput }) => Promise<ActionReply> | ActionReply;
  readonly dreamerAlert: (principal: Extract<AxiPrincipal, { readonly role: "dreamer" }>, prompt: string) => Promise<string>;
}

type FlagType = "string" | "boolean" | "number" | "list" | "repeat" | "string!" | "list!";
type FlagMap = Record<string, readonly [FlagType, string]>;
type ParsedFlags = Record<string, string | boolean | number | string[]>;
type ParsedCmd = { readonly ok: true; readonly pos: string[]; readonly f: ParsedFlags; readonly help: string } | { readonly ok: false; readonly res: AxiResult };

const ok = (data: Record<string, unknown> | string, action?: StructuredAction): AxiResult => ({ exitCode: 0, stdout: `${typeof data === "string" ? data : encodeToon(data)}\n`, action });
const usageErr = (error: string, helpText: string): AxiResult => ({ exitCode: 2, stdout: `${encodeToon({ error })}\n${helpText.trimEnd()}\n` });
const cmdErr = (error: string, help?: string, action?: StructuredAction): AxiResult => ({ exitCode: 1, stdout: `${encodeToon(help ? { error, help } : { error })}\n`, action });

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

const parseJsonArg = <T>(raw: unknown, flag: string, help: string) => { if (raw === undefined) return { ok: true as const, value: undefined }; try { return { ok: true as const, value: JSON.parse(String(raw)) as T }; } catch { return { ok: false as const, res: usageErr(`--${flag} must be valid JSON`, help) }; } };
function parseVisualInput(f: ParsedFlags, help: string): { readonly ok: true; readonly value?: VisualInput } | { readonly ok: false; readonly res: AxiResult } {
  let openui = typeof f.openui === "string" ? f.openui : undefined;
  let tsx = typeof f.tsx === "string" ? f.tsx : undefined;
  let html = typeof f.html === "string" ? f.html : undefined;
  const filePath = typeof f.file === "string" ? f.file.trim() : undefined;
  if (filePath) {
    if (!existsSync(filePath)) return { ok: false, res: cmdErr(`File not found on Fleet host: ${filePath}. Pass inline --tsx, --html, or --openui if authoring on a remote host.`) };
    const text = readFileSync(filePath, "utf8");
    const ext = extname(filePath).toLowerCase();
    if (ext === ".tsx" || ext === ".jsx") tsx = text;
    else if (ext === ".html" || ext === ".htm") html = text;
    else if (ext === ".oui" || ext === ".openui") openui = text;
    else return { ok: false, res: usageErr(`Unsupported visual file extension '${ext}' (expected .tsx, .jsx, .html, .htm, .oui, or .openui).`, help) };
  }
  if (tsx && html) return { ok: false, res: usageErr("Provide either --tsx or --html for a Canvas, not both.", help) };
  if (openui !== undefined) {
    const err = validateOpenUi(openui);
    if (err) return { ok: false, res: usageErr(`${err} Run \`fleet ui guide openui\` for syntax and components.`, help) };
  }
  let canvas: VisualInput["canvas"];
  if (tsx !== undefined || html !== undefined) {
    const kind = tsx !== undefined ? "tsx" : "html", source = (tsx ?? html)!;
    const err = validateCanvasSource(kind, source);
    if (err) return { ok: false, res: usageErr(`${err} Run \`fleet ui guide canvas\` for Canvas rules.`, help) };
    canvas = { kind, source, title: (f["canvas-title"] ?? f.title) as string | undefined, summary: (f["canvas-summary"] ?? f.summary) as string | undefined };
  }
  return { ok: true, value: openui !== undefined || canvas ? { ...(openui !== undefined ? { openui } : {}), ...(canvas ? { canvas } : {}) } : undefined };
}
const normalizeActions = (raw?: ReadonlyArray<{ id?: string; label?: string; style?: string; isDefault?: boolean; declines?: boolean; effect?: string }>): CardAction[] =>
  Array.isArray(raw) ? raw.filter((a) => typeof a?.id === "string" && typeof a?.label === "string").map((a) => ({ id: a.id!, label: a.label!, style: a.style === "primary" || a.style === "danger" ? a.style : "secondary", isDefault: Boolean(a.isDefault), declines: Boolean(a.declines), effect: a.effect === "approve" || a.effect === "decline" || a.effect === "cancel" ? a.effect : "reply" })) : [];
const truncate = (text: string, limit: number, full: boolean) => (full || text.length <= limit ? { text, truncated: false } : { text: `${text.slice(0, limit)} ... (truncated, ${text.length} chars total)`, truncated: true });
const cardRow = (c: Card, fields: readonly string[]) => {
  const all: Record<string, unknown> = { id: c.id, state: c.state, ...(c.workerStatus ? { workerStatus: c.workerStatus } : {}), holder: c.holder, title: c.title, project: c.project ?? "", mate: c.mate, host: c.host ?? "", needs: c.needs.join(",") };
  return Object.fromEntries(fields.filter((f) => f in all).map((f) => [f, all[f]]));
};

function renderCardDetail(detail: NonNullable<ReturnType<AxiBackend["getCardDetail"]>>, full: boolean, fullCmd: string): Record<string, unknown> {
  const { card, entries, initiative, unblocks } = detail, body = truncate(card.body, 1200, full), shown = full ? entries : entries.slice(-10);
  let truncated = body.truncated || shown.length < entries.length;
  const formatted = shown.map((e) => {
    const t = truncate(e.text, 600, full), report = readReport(e);
    if (t.truncated) truncated = true;
    if (report) return { id: e.id, by: e.by, kind: e.kind, text: full ? e.text : formatReportLine(card.id, e.text, report), ...(full ? { report } : {}) };
    return { by: e.by, kind: e.kind, text: t.text };
  });
  return {
    card: {
      id: card.id, title: card.title, state: card.state, ...(card.workerStatus ? { worker_status: card.workerStatus } : {}), holder: card.holder,
      project: card.project ?? "none", branch: card.branchName ?? "none", ...(card.prUrl ? { pr: card.prUrl } : {}),
      ...(card.captainMsgId !== null && card.captainMsgId >= 0 ? { captain_msg_id: card.captainMsgId } : {}),
      ...(card.watch ? { deployment: card.watch } : {}),
      ...(card.needs.length ? { needs: card.needs.join(", ") } : {}),
      ...(unblocks.length ? { unblocks: unblocks.map((u) => `${u.id} (${u.state})`).join(", ") } : {}),
      ...(initiative ? { initiative: initiative.title } : {}),
      ...(card.snoozeUntil ? { snooze_until: new Date(card.snoozeUntil).toISOString() } : {}),
      ...(card.cardUi?.openui || card.cardUi?.canvas ? {
        visual: [
          card.cardUi.openui ? "openui" : "",
          card.cardUi.canvas ? `canvas v${card.cardUi.canvas.version} (${card.cardUi.canvas.kind})` : "",
        ].filter(Boolean).join(" + "),
        ...(card.cardUi.visualAuthor ? { visual_author: card.cardUi.visualAuthor } : {}),
      } : {}),
      ...(card.cardUi?.actions?.length ? { visual_actions: card.cardUi.actions.map((a) => a.label) } : {}),
      ...(card.plan && (card.plan.openui || card.plan.canvas || Object.keys(card.plan.uiState).length) ? {
        approved_plan: [
          card.plan.openui ? "openui" : "",
          card.plan.canvas ? `canvas v${card.plan.canvas.version} (${card.plan.canvas.kind})` : "",
        ].filter(Boolean).join(" + ") || "saved",
        ...(Object.keys(card.plan.uiState).length ? { approved_plan_state: card.plan.uiState } : {}),
      } : {}),
      ...(card.result ? { result: card.result } : {}),
      entries_count: entries.length,
    },
    body: body.text, ...(formatted.length ? { entries: formatted } : {}), ...(truncated ? { help: [`Run \`${fullCmd}\` to see complete body and all ${entries.length} entries`] } : {}),
  };
}

function handleCardsList(backend: AxiBackend, bin: string, args: readonly string[], allowCreateHint: boolean): AxiResult {
  const listCmd = allowCreateHint ? `${bin} card list` : `${bin} cards`;
  const p = parseCmd(args, `${listCmd} [flags]`, "List Fleet cards", { holder: ["string", "Filter by current holder"], mate: ["string", "Filter by owning mate"], all: ["boolean", "Include done and canceled cards"], limit: ["number", "Max cards to return (default 100)"], fields: ["string", "Comma-separated fields"] }, { status: "all", owner: "holder" });
  if (!p.ok) return p.res;
  const holder = p.f.holder as string | undefined, mate = p.f.mate as string | undefined, all = Boolean(p.f.all), limit = Math.max(1, Math.min(500, Number(p.f.limit ?? 100) || 100));
  const fields = (p.f.fields as string | undefined)?.split(",").map((s) => s.trim()).filter(Boolean) ?? ["id", "state", "holder", "title"];
  const matched = backend.listCards({ holder, mate }).filter((c) => all || (c.state !== "done" && c.state !== "canceled"));
  if (!matched.length) {
    const scope = [holder && `holder=${holder}`, mate && `mate=${mate}`, !all && "open"].filter(Boolean).join(", ");
    return ok({ cards: `0 ${scope ? `${scope} ` : ""}cards found`, ...(allowCreateHint ? { help: [`Run \`${bin} card create --title "..." --ask\` to create a card`, `Run \`${listCmd} --all\` to include closed cards`] } : !all ? { help: [`Run \`${listCmd} --all\` to include closed cards`] } : {}) });
  }
  const shown = matched.slice(0, limit);
  return ok({ count: shown.length < matched.length ? `${shown.length} of ${matched.length} total` : `${matched.length} total`, cards: shown.map((c) => cardRow(c, fields)), help: [`Run \`${bin} card <id>\` to inspect a card`, ...(shown.length < matched.length ? [`Run \`${listCmd} --limit ${matched.length}\` to list all ${matched.length} cards`] : [])] });
}

function handleCardView(backend: AxiBackend, bin: string, rest: readonly string[], fixedId?: string): AxiResult {
  const p = parseCmd(rest, `${bin} card${fixedId ? "" : " <id>"} [--full]`, "Read card details and entries", { full: ["boolean", "Show complete card body and all entries"] });
  if (!p.ok) return p.res;
  const id = fixedId ?? p.pos[0], detail = id ? backend.getCardDetail(id) : null;
  if (!id) return usageErr("card id is required", p.help);
  return detail ? ok(renderCardDetail(detail, Boolean(p.f.full), `${bin} card${fixedId ? "" : ` ${id}`} --full`), fixedId ? undefined : { kind: "card", text: `Inspected ${id}`, cardId: id, tone: "quiet" }) : cmdErr(`Card ${id} not found.`, fixedId ? undefined : `Run \`${bin} card list --all\` to list cards`);
}

const handleStatus = async (backend: AxiBackend, bin: string, rest: readonly string[]) => {
  const p = parseCmd(rest, `${bin} status [--probe]`, "Inspect live Fleet health, machines, projects, and issues", { probe: ["boolean", "Live-probe remote SSH machines"] }, { "probe-machines": "probe" });
  return p.ok ? ok(await backend.getStatus(Boolean(p.f.probe)), { kind: "status", text: "Checked Fleet status", settings: "general", tone: "quiet" }) : p.res;
};
const handleOverview = (backend: AxiBackend, bin: string, roleDir: string, description: string, help: string[]) => {
  const open = backend.listCards().filter((c) => c.state !== "done" && c.state !== "canceled");
  return ok({ bin: `~/.fleet-v4/shims/${roleDir}/${bin}`, description, pulse: backend.getPulse(), count: `${Math.min(open.length, 20)} of ${open.length} open`, cards: open.length ? open.slice(0, 20).map((c) => cardRow(c, ["id", "state", "holder", "title"])) : "0 open cards", help });
};

function handleUi(principal: Extract<AxiPrincipal, { readonly role: "mate" | "worker" }>, backend: AxiBackend, bin: string, rest: readonly string[]): AxiResult {
  const worker = principal.role === "worker";
  if (rest[0] === "guide") {
    const res = getUiGuide(rest[1]);
    return res.ok ? ok(res.text) : usageErr(res.error, `usage: ${bin} ui guide [${UI_GUIDE_TOPICS.join("|")}]`);
  }
  const p = parseCmd(rest, `${bin} ui [guide [topic] | --openui '...' | --tsx '...' | --html '...' | --file <path>${worker ? "" : " [--card <id>]"}]`, worker ? "Attach OpenUI or Interactive Canvas to your card" : "Attach OpenUI or Interactive Canvas to this turn or a card", {
    guide: ["boolean", `Print UI guide index (or use \`${bin} ui guide <topic>\`)`],
    openui: ["string", "OpenUI Lang 1.0 declarative program"],
    tsx: ["string", "Interactive TSX React Canvas source (imports react, lucide-react, @ui-sdk/core, @ui-sdk/react)"],
    html: ["string", "Interactive HTML/SVG Canvas source"],
    file: ["string", "Path to .tsx, .html, or .oui visual file on the Fleet host"],
    title: ["string", "Optional Canvas revision title"],
    summary: ["string", "Optional Canvas revision summary"],
    ...(worker ? {} : { card: ["string", "Attach or update a card's visual / Canvas (creates v1, v2, ...)"] as const }),
  });
  if (!p.ok) return p.res;
  if (p.f.guide) {
    const res = getUiGuide(p.pos[0]);
    return res.ok ? ok(res.text) : usageErr(res.error, p.help);
  }
  const visual = parseVisualInput(p.f, p.help);
  if (!visual.ok) return visual.res;
  if (!visual.value) return usageErr("Provide `guide [topic]`, --openui, --tsx, --html, or --file", p.help);
  const cardId = worker ? principal.cardId : (p.f.card as string | undefined);
  try {
    const message = backend.attachUi(principal, { ...visual.value, cardId });
    return ok({ status: "attached", ...(cardId ? { card: cardId } : {}), message }, cardId ? { kind: "ui", text: `Updated visual on ${cardId}`, cardId, tone: "quiet" } : undefined);
  } catch (err) {
    return cmdErr(err instanceof Error ? err.message : String(err));
  }
}

const SETUP_SPECS: Record<string, readonly [string, FlagMap]> = {
  scan_machines: ["Discover SSH and Tailscale machines", {}],
  scan_repos: ["Scan a machine for git repositories", { "host-id": ["string", "Machine id"], "search-path": ["string", "Directory to scan"] }],
  add_machine: ["Add and bootstrap an SSH machine", { "ssh-target": ["string!", "SSH host or user@host"], id: ["string", "Machine id"], name: ["string", "Display label"], "max-concurrent-workers": ["number", "Concurrent worker cap"] }],
  remove_machine: ["Remove a machine", { id: ["string!", "Machine id"] }],
  add_repo: ["Clone and register a project", { source: ["string!", "Git URL or path"], id: ["string", "Project id"], name: ["string", "Project name"], "host-id": ["string", "Machine id"], "base-branch": ["string", "Default base branch"], "cow-paths": ["list", "Copy-on-write paths"], "startup-script": ["string", "Worktree startup script"] }],
  update_repo: ["Update project settings", { deploy: ["string", "JSON: liveVersion, health, smoke, windowMinutes, timeoutMinutes, refreshOnMerge (opt in to fast-forward the managed checkout after approved merges). Use null to disable."], id: ["string!", "Project id"], name: ["string", "Project name"], "host-id": ["string", "Machine id"], "base-branch": ["string", "Base branch"], "cow-paths": ["list", "Copy-on-write paths"], "startup-script": ["string", "Worktree startup script"] }],
  remove_repo: ["Remove a project", { id: ["string!", "Project id"] }],
  add_lane: ["Add or update a lane", { id: ["string", "Lane id"], name: ["string!", "Lane name"], description: ["string", "Lane description"], "allowed-repos": ["list", "Allowed project ids"], charter: ["string", "Lane charter markdown"] }],
  remove_lane: ["Remove a lane", { id: ["string!", "Lane id"] }],
  update_charter: ["Update a mate charter", { id: ["string", "Mate id"], charter: ["string!", "Charter markdown"] }],
};

async function runWorkerAxi(principal: Extract<AxiPrincipal, { readonly role: "worker" }>, backend: AxiBackend, args: readonly string[]): Promise<AxiResult> {
  const bin = "fleet-worker", [cmd, ...rest] = args, topHelp = `usage: ${bin} [command] [flags]\ndescription: Interact with your assigned task card\ncommands:\n  skill [name [file]] | card | rename-branch <name> | report | handoff | ui`;
  if (!cmd) {
    const detail = backend.getCardDetail(principal.cardId);
    if (!detail) return cmdErr(`Assigned card ${principal.cardId} not found.`);
    const view = renderCardDetail(detail, false, `${bin} card --full`);
    return ok({ bin: `~/.fleet-v4/shims/worker/${bin}`, description: "Interact with your assigned task card", ...view, help: [...(Array.isArray(view.help) ? (view.help as string[]) : []), `Use \`${bin} report --status in-review --summary "..."\` while running validation/no-mistakes, \`--status ready-to-merge\` when verified and ready for your mate to approve, \`--status merged\` once landed on approval, or \`--status done|blocked|needs-decision\` to hand back to your mate.`] });
  }
  if (cmd === "--help" || cmd === "-h" || cmd === "help") return ok(topHelp);
  if (cmd === "--version" || cmd === "-v" || cmd === "-V") return ok(FLEET_AXI_VERSION);
  if (cmd === "card" || cmd === "view") return handleCardView(backend, bin, rest, principal.cardId);
  if (cmd === "ui") return handleUi(principal, backend, bin, rest);
  if (cmd === "rename-branch") {
    const p = parseCmd(rest, `${bin} rename-branch <name>`, "Rename the unpublished card branch once", {});
    if (!p.ok) return p.res;
    if (p.pos.length !== 1) return usageErr("Expected one branch name.", p.help);
    try { await backend.renameBranch(principal, p.pos[0]!); return ok({ branch: p.pos[0]! }); }
    catch (err) { return cmdErr(err instanceof Error ? err.message : String(err)); }
  }
  if (cmd === "report" || cmd === "handoff") {
    const alias = cmd === "handoff";
    const p = parseCmd(rest, `${bin} ${cmd} ${alias ? "" : "--status <status> "}--summary "..." [flags]`, "Record a worker report.", { status: [alias ? "string" : "string!", alias ? "ready-to-merge, done, merged, or needs-decision" : REPORT_STATUSES.join(", ")], summary: ["string!", "What happened, in one or two sentences"], evidence: ["string", "Observed verification or live proof"], commit: ["string", "Full SHA of the delivered commit"], needs: ["string", "What you need next"], pr: ["string", "Full GitHub pull request URL"], "reply-to": ["string", "Entry ID you are responding to"], recommendation: ["string", "Recommended path"], actions: ["string", "JSON decision choices"], openui: ["string", "OpenUI Lang 1.0 program"], tsx: ["string", "Interactive TSX Canvas source"], html: ["string", "Interactive HTML/SVG Canvas source"], file: ["string", "Path to .tsx/.html/.oui visual file"] });
    if (!p.ok) return p.res;
    if (p.pos.length) return usageErr("Unexpected positional arguments.", p.help);
    const actionsParsed = parseJsonArg<ReadonlyArray<Record<string, unknown>>>(p.f.actions, "actions", p.help);
    if (!actionsParsed.ok) return actionsParsed.res;
    const visualParsed = parseVisualInput(p.f, p.help);
    if (!visualParsed.ok) return visualParsed.res;
    const status = (p.f.status as string | undefined) ?? (p.f.recommendation || p.f.needs || p.f.actions ? "needs-decision" : "done");
    if (alias && status !== "ready-to-merge" && status !== "done" && status !== "merged" && status !== "needs-decision") return usageErr("handoff accepts only ready-to-merge, done, merged, or needs-decision.", p.help);
    const parsed = WorkerReportSchema.safeParse({ status, summary: p.f.summary, evidence: p.f.evidence, commit: p.f.commit, needs: p.f.needs ?? p.f.recommendation, pr: p.f.pr, replyTo: p.f["reply-to"] });
    if (!parsed.success) return usageErr(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "), p.help);
    const hasUi = Boolean(actionsParsed.value || visualParsed.value);
    const res = await backend.workerReport(principal, parsed.data, alias || hasUi ? { actions: normalizeActions(actionsParsed.value as never), visual: visualParsed.value } : undefined);
    const action: StructuredAction = { kind: "report", text: `Reported ${parsed.data.status}`, cardId: principal.cardId, tone: res.status === "failed" ? "error" : "neutral" };
    return res.status === "failed" ? cmdErr(res.message, undefined, action) : ok(alias ? { ...res, status: "handed_off" } : res, action);
  }
  return usageErr(`unknown command '${cmd}' (valid: card, rename-branch, report, handoff, ui)`, topHelp);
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

const setupSettingsTab = (action: string): StructuredAction["settings"] =>
  action.includes("machine") ? "machines" : action.includes("repo") ? "projects" : action.includes("lane") ? "lanes" : "general";

function parseTodoFlags(f: ParsedFlags, help: string): { readonly ok: true; readonly value?: CardTodo } | { readonly ok: false; readonly res: AxiResult } {
  const rawSteps = ((f.step as string[] | undefined) ?? []).map((s) => s.trim()).filter(Boolean);
  const rawSecretScope = typeof f["secret-scope"] === "string" ? f["secret-scope"].trim() : "";
  const rawSecretName = typeof f["secret-name"] === "string" ? f["secret-name"].trim() : "";
  const rawLinkSecret = typeof f["link-secret"] === "string" ? f["link-secret"].trim() : "";
  if (Boolean(rawSecretScope) !== Boolean(rawSecretName)) return { ok: false, res: usageErr("--secret-scope and --secret-name must be provided together.", help) };
  let secretRequest: SecretRef | undefined;
  if (rawSecretName) {
    const parsed = SecretRefSchema.safeParse({ scope: rawSecretScope, name: rawSecretName });
    if (!parsed.success) return { ok: false, res: usageErr(parsed.error.issues.map((i) => i.message).join("; "), help) };
    secretRequest = parsed.data;
  }
  let secretLink: SecretRef | undefined;
  if (rawLinkSecret) {
    const sep = rawLinkSecret.lastIndexOf(":");
    if (sep <= 0 || sep === rawLinkSecret.length - 1) return { ok: false, res: usageErr("--link-secret must be formatted as scope:name (for example cleo:REVEAL_LINK).", help) };
    const parsed = SecretRefSchema.safeParse({ scope: rawLinkSecret.slice(0, sep), name: rawLinkSecret.slice(sep + 1) });
    if (!parsed.success) return { ok: false, res: usageErr(parsed.error.issues.map((i) => i.message).join("; "), help) };
    secretLink = parsed.data;
  }
  if (!rawSteps.length && !secretRequest && !secretLink) return { ok: true, value: undefined };
  return { ok: true, value: CardTodoSchema.parse({ steps: rawSteps, ...(secretRequest ? { secretRequest } : {}), ...(secretLink ? { secretLink } : {}) }) };
}

const CARD_VISUAL_FLAGS: FlagMap = {
  summary: ["string", "Concise 1-line plain-text fallback"],
  recommendation: ["string", "Optional concise recommendation (prefer putting inside visual)"],
  consequences: ["string", "Optional concise impact/risk (prefer putting inside visual)"],
  actions: ["string", "JSON array of choices"],
  openui: ["string", "OpenUI Lang 1.0 declarative visual (renders as the card body)"],
  tsx: ["string", "Interactive TSX React Canvas source (renders as the card body with @ui-sdk)"],
  html: ["string", "Interactive HTML/SVG Canvas source (renders as the card body)"],
  file: ["string", "Path to .tsx, .html, or .oui visual file"],
  "canvas-title": ["string", "Canvas revision title"],
  "canvas-summary": ["string", "Canvas revision summary"],
};

const CARD_TODO_FLAGS: FlagMap = {
  step: ["repeat", "Numbered manual step for the captain (repeatable)"],
  "secret-scope": ["string", "Target secret scope for a write-only password field (requires --secret-name)"],
  "secret-name": ["string", "Target secret name for a write-only password field (requires --secret-scope)"],
  "link-secret": ["string", "Stored secret holding an http(s) URL as scope:name for an Open link button"],
};

async function runMateCardAxi(principal: Extract<AxiPrincipal, { readonly role: "mate" }>, backend: AxiBackend, bin: string, rest: readonly string[]): Promise<AxiResult> {
  const cardHelp = `usage: ${bin} card <subcommand> [flags]\ndescription: Manage Fleet cards through their full lifecycle (create, update, ask, dispatch, escalate, return, close, cancel, list, get, needs, initiative)\nsubcommands:\n  create | update <id> | dispatch <id> | ask <id> | escalate <id> | return <id> | close <id> | cancel <id> | list | get <id> | <id> | needs <id> | initiative <id>`;
  const [sub, ...args] = rest;
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") return ok(cardHelp);
  if (sub === "list" || sub === "ls") return handleCardsList(backend, bin, args, true);
  if (sub === "get" || sub === "view") return handleCardView(backend, bin, args);
  if (/^c-[a-z0-9]/u.test(sub)) return handleCardView(backend, bin, rest);

  if (sub === "create") {
    const p = parseCmd(args, `${bin} card create [--title "..."] [--body "..."] [--project <id>] [--openui '...' | --tsx '...' | --file <path>] [--actions '[...]'] [--ask | --dispatch] [flags]`, "Create a Fleet card. Write [[card:<id>]] on its own line in your reply to show it inline in chat; run `fleet card dispatch <id>` to start a worker.", {
      title: ["string", "Short title (required unless --body is given)"],
      body: ["string", "Worker specification (## Spec / ## Out of scope) or background notes"],
      project: ["string", "Project id"],
      mate: ["string", "Target lane id"],
      "branch-from": ["string", "Card id to branch from"],
      needs: ["list", "Prerequisite card ids"],
      blocks: ["list", "Open card IDs blocked on this card"],
      initiative: ["string", "Initiative id"],
      ask: ["boolean", "Put the card in the captain's Inbox (holder=captain)"],
      dispatch: ["boolean", "Immediately dispatch a worker on this card"],
      "force-ask": ["boolean", "Bypass repeat-decision gate when --ask is used"],
      ...CARD_VISUAL_FLAGS,
      ...CARD_TODO_FLAGS,
    }, { repo: "project", lane: "mate", need: "needs" });
    if (!p.ok) return p.res;
    if (p.f.ask && p.f.dispatch) return usageErr("Use either --ask or --dispatch, not both.", p.help);
    const blocks = p.f.blocks as string[] | undefined;
    if (blocks?.length && p.f.dispatch) return usageErr("Cannot combine --blocks with --dispatch.", p.help);
    const actionsParsed = parseJsonArg<ReadonlyArray<Record<string, unknown>>>(p.f.actions, "actions", p.help);
    if (!actionsParsed.ok) return actionsParsed.res;
    const visualParsed = parseVisualInput(p.f, p.help);
    if (!visualParsed.ok) return visualParsed.res;
    const todoParsed = parseTodoFlags(p.f, p.help);
    if (!todoParsed.ok) return todoParsed.res;
    const title = typeof p.f.title === "string" ? p.f.title.trim() : "";
    const body = typeof p.f.body === "string" ? p.f.body : undefined;
    const rawSummary = typeof p.f.summary === "string" ? p.f.summary.trim() : "";
    if (!title && !body?.trim()) return usageErr("Provide --title or --body.", p.help);
    if (p.f.dispatch && !body?.trim()) return usageErr("--body is required when using --dispatch.", p.help);
    if (p.f.ask && !title) return usageErr("--title is required when using --ask.", p.help);
    if (p.f.ask && !rawSummary && !visualParsed.value && !todoParsed.value && !body?.trim()) {
      return usageErr("Provide a visual (--openui, --tsx, --html, or --file), --step/--secret-name/--link-secret, --summary, or --body with --ask.", p.help);
    }
    const summary = rawSummary || visualParsed.value?.canvas?.summary || visualParsed.value?.canvas?.title || (!todoParsed.value && p.f.ask ? (body?.trim() || title) : undefined);
    const reply = await backend.createCard(principal, {
      title: title || undefined,
      body,
      project: p.f.project as string | undefined,
      mate: p.f.mate as string | undefined,
      branchFrom: p.f["branch-from"] as string | undefined,
      needs: p.f.needs as string[] | undefined,
      blocks,
      initiativeId: p.f.initiative as string | undefined,
      summary,
      recommendation: p.f.recommendation as string | undefined,
      consequences: p.f.consequences as string | undefined,
      actions: actionsParsed.value ? normalizeActions(actionsParsed.value as never) : undefined,
      todo: todoParsed.value,
      visual: visualParsed.value,
      ask: Boolean(p.f.ask),
      dispatch: Boolean(p.f.dispatch),
      forceAsk: Boolean(p.f["force-ask"]),
    });
    const cardId = typeof reply.card === "string" ? reply.card : undefined;
    const labelTitle = typeof reply.title === "string" ? reply.title : "";
    const actionKind = p.f.dispatch ? "dispatch" : p.f.ask ? "ask" : "card:create";
    const actionText = reply.status === "failed"
      ? (p.f.dispatch ? "Dispatch failed" : p.f.ask ? "Decision bounced" : "Create failed")
      : p.f.dispatch
        ? `Dispatched ${cardId ?? "card"}${labelTitle ? ` · ${labelTitle}` : ""}`
        : p.f.ask
          ? `Surfaced ${todoParsed.value ? "to-do" : "card"} ${cardId ?? ""}`.trim()
          : `Created ${cardId ?? "card"}${labelTitle ? ` · ${labelTitle}` : ""}`;
    const action: StructuredAction = { kind: actionKind, text: actionText, cardId, tone: reply.status === "failed" ? "error" : "neutral" };
    return reply.status === "failed" && !p.f.ask ? cmdErr(reply.message, `Run \`${bin} status\` to list configured projects`, action) : ok(reply, action);
  }

  if (sub === "update") {
    const p = parseCmd(args, `${bin} card update <card_id> [flags]`, "Update a card's visual (v1 -> v2), title, body, or actions in place while preserving captain UI selections.", {
      title: ["string", "Updated title"],
      body: ["string", "Updated specification/body"],
      project: ["string", "Assign project id"],
      ...CARD_VISUAL_FLAGS,
    }, { repo: "project" });
    if (!p.ok) return p.res;
    if (!p.pos[0] || p.pos.length !== 1) return usageErr("Expected one card ID", p.help);
    const actionsParsed = parseJsonArg<ReadonlyArray<Record<string, unknown>>>(p.f.actions, "actions", p.help);
    if (!actionsParsed.ok) return actionsParsed.res;
    const visualParsed = parseVisualInput(p.f, p.help);
    if (!visualParsed.ok) return visualParsed.res;
    const hasChanges = Boolean(p.f.title !== undefined || p.f.body !== undefined || p.f.project !== undefined || p.f.summary !== undefined || p.f.recommendation !== undefined || p.f.consequences !== undefined || actionsParsed.value !== undefined || visualParsed.value);
    if (!hasChanges) return usageErr("Provide at least one field to update (--openui, --tsx, --html, --file, --title, --body, --summary, --actions, or --project).", p.help);
    const reply = await backend.updateCard(principal, {
      cardId: p.pos[0],
      title: p.f.title as string | undefined,
      body: p.f.body as string | undefined,
      project: p.f.project as string | undefined,
      summary: p.f.summary as string | undefined,
      recommendation: p.f.recommendation as string | undefined,
      consequences: p.f.consequences as string | undefined,
      actions: actionsParsed.value ? normalizeActions(actionsParsed.value as never) : undefined,
      visual: visualParsed.value,
    });
    const action: StructuredAction = { kind: "ui", text: reply.status === "failed" ? "Update failed" : `Updated ${p.pos[0]}`, cardId: p.pos[0], tone: reply.status === "failed" ? "error" : "quiet" };
    return reply.status === "failed" ? cmdErr(reply.message, undefined, action) : ok(reply, action);
  }

  if (sub === "dispatch") {
    const p = parseCmd(args, `${bin} card dispatch <card_id> [--body "..."] [--project <id>] [--mate <lane>] [flags]`, "Dispatch a worker on an existing card (snapshots its approved visual plan and selections).", {
      body: ["string", "Task specification (## Spec / ## Out of scope)"],
      title: ["string", "Updated short title"],
      project: ["string", "Project id"],
      mate: ["string", "Target lane id"],
      "branch-from": ["string", "Card id to branch from"],
      needs: ["list", "Prerequisite card ids"],
    }, { repo: "project", lane: "mate", need: "needs" });
    if (!p.ok) return p.res;
    if (!p.pos[0] || p.pos.length !== 1) return usageErr("Expected one card ID", p.help);
    const reply = await backend.dispatchCard(principal, {
      cardId: p.pos[0],
      body: p.f.body as string | undefined,
      title: p.f.title as string | undefined,
      project: p.f.project as string | undefined,
      mate: p.f.mate as string | undefined,
      branchFrom: p.f["branch-from"] as string | undefined,
      needs: p.f.needs as string[] | undefined,
    });
    const title = typeof reply.title === "string" ? reply.title : "";
    const action: StructuredAction = { kind: "dispatch", text: reply.status === "failed" ? "Dispatch failed" : `Dispatched ${p.pos[0]}${title ? ` · ${title}` : ""}`, cardId: p.pos[0], tone: reply.status === "failed" ? "error" : "neutral" };
    return reply.status === "failed" ? cmdErr(reply.message, `Run \`${bin} status\` to list configured projects`, action) : ok(reply, action);
  }

  if (sub === "ask") {
    const p = parseCmd(args, `${bin} card ask <card_id> [flags]`, "Put an existing card in the captain's Inbox for review or decision. Write [[card:<id>]] on its own line in your reply to show it inline in chat.", {
      title: ["string", "Optional updated title"],
      "force-ask": ["boolean", "Bypass repeat-decision gate"],
      ...CARD_VISUAL_FLAGS,
      ...CARD_TODO_FLAGS,
    });
    if (!p.ok) return p.res;
    if (!p.pos[0] || p.pos.length !== 1) return usageErr("Expected one card ID", p.help);
    const actionsParsed = parseJsonArg<ReadonlyArray<Record<string, unknown>>>(p.f.actions, "actions", p.help);
    if (!actionsParsed.ok) return actionsParsed.res;
    const visualParsed = parseVisualInput(p.f, p.help);
    if (!visualParsed.ok) return visualParsed.res;
    const todoParsed = parseTodoFlags(p.f, p.help);
    if (!todoParsed.ok) return todoParsed.res;
    const rawSummary = typeof p.f.summary === "string" ? p.f.summary.trim() : "";
    const summary = rawSummary || visualParsed.value?.canvas?.summary || visualParsed.value?.canvas?.title || undefined;
    const reply = await backend.askCard(principal, {
      cardId: p.pos[0],
      title: typeof p.f.title === "string" && p.f.title.trim() ? p.f.title.trim() : undefined,
      summary,
      recommendation: p.f.recommendation as string | undefined,
      consequences: p.f.consequences as string | undefined,
      actions: actionsParsed.value ? normalizeActions(actionsParsed.value as never) : undefined,
      todo: todoParsed.value,
      visual: visualParsed.value,
      forceAsk: Boolean(p.f["force-ask"]),
    });
    const action: StructuredAction = { kind: "ask", text: reply.status === "failed" ? "Decision bounced" : `Asked captain on ${p.pos[0]}`, cardId: p.pos[0], tone: reply.status === "failed" ? "error" : "neutral" };
    return ok(reply, action);
  }

  if (sub === "escalate" || sub === "return") {
    const returning = sub === "return";
    const p = parseCmd(args, `${bin} card ${sub} <card_id> ${returning ? '--summary "..."' : '[--summary "..."]'}`, returning ? "Return a held card to its worker or owning mate with guidance" : "Pass your hold one level up", { ...(returning ? { approve: ["boolean", "Approve this worker to merge the reviewed PR"] as const, "resume-watch": ["boolean", "Re-park a timeout-blocked deployment watch with a fresh deploy timeout"] as const } : {}), summary: [returning ? "string!" : "string", "Decision, answer, or guidance"] });
    if (!p.ok) return p.res;
    if (!p.pos[0] || p.pos.length !== 1) return usageErr("Expected one card ID", p.help);
    try { const card = await backend.routeHold(p.pos[0], principal.mateId, sub, p.f.summary as string | undefined, { approve: p.f.approve === true, resumeWatch: p.f["resume-watch"] === true }); return ok({ status: returning ? "returned" : "escalated", card: p.pos[0], state: card.state, holder: card.holder }, { kind: sub, text: `${returning ? "Returned" : "Escalated"} ${p.pos[0]}`, cardId: p.pos[0] }); } catch (e) { return cmdErr(e instanceof Error ? e.message : String(e)); }
  }

  if (sub === "close" || sub === "cancel") {
    const closing = sub === "close";
    const p = parseCmd(args, `${bin} card ${sub} <card_id> --${closing ? "result" : "reason"} "..."`, closing ? "Mark a finished card done" : "Cancel an obsolete card", closing ? { result: ["string!", "Concise final result"] } : { reason: ["string!", "Why canceled"], "cancel-exclusive-needs": ["boolean", "Also cancel exclusive unmet needs"] });
    if (!p.ok) return p.res;
    if (!p.pos[0]) return usageErr("card id is required", p.help);
    const r = closing ? backend.closeCard(principal, p.pos[0], p.f.result as string) : backend.cancelCard(principal, p.pos[0], p.f.reason as string, Boolean(p.f["cancel-exclusive-needs"]));
    return r.status === "not_found" ? cmdErr(r.message, `Run \`${bin} card list --all\` to list cards`) : ok({ ...r, card: p.pos[0] }, { kind: sub, text: `${closing ? "Closed" : "Canceled"} ${p.pos[0]}`, cardId: p.pos[0] });
  }

  if (sub === "needs") {
    const p = parseCmd(args, `${bin} card needs <card_id> --add <id1,id2>`, "Attach prerequisite cards to an open card", { add: ["list!", "Prerequisite card ids"] });
    if (!p.ok) return p.res;
    if (!p.pos[0]) return usageErr("card id is required", p.help);
    const reply = backend.addNeeds(p.pos[0], p.f.add as string[]);
    return reply.status === "failed" ? cmdErr(reply.message) : ok(reply, { kind: "needs", text: `Updated dependencies on ${p.pos[0]}`, cardId: p.pos[0], tone: "quiet" });
  }

  if (sub === "initiative") {
    const p = parseCmd(args, `${bin} card initiative <card_id> <initiative_id|none>`, "Manually set or clear the initiative", {});
    if (!p.ok) return p.res;
    const [cardId, initiativeId] = p.pos;
    if (!cardId || !initiativeId) return usageErr("card and initiative are required", p.help);
    try { const card = backend.assignInitiative(cardId, initiativeId === "none" ? null : initiativeId); return card ? ok({ card: card.id, initiative: card.initiativeId ?? "none" }, { kind: "initiative", text: `Updated initiative on ${card.id}`, cardId: card.id, tone: "quiet" }) : cmdErr("Card not found"); } catch (err) { return cmdErr(String(err)); }
  }

  return usageErr(`unknown card subcommand '${sub}' (valid: create, update, dispatch, ask, escalate, return, close, cancel, list, get, needs, initiative)`, cardHelp);
}

async function runVault(backend: AxiBackend, mateId: string, [action, ...args]: readonly string[]): Promise<AxiResult> {
  const help = "usage: fleet vault status | list [--search <query>] [--folder <name>] | get <id-or-name> [--field <name>] | totp <id-or-name> | sync";
  if (!action || action === "--help" || action === "-h") return ok(help);
  if (action !== "status" && action !== "list" && action !== "get" && action !== "totp" && action !== "sync") return usageErr("Unknown vault action.", help);
  const item = action === "get" || action === "totp";
  const flags: FlagMap = action === "list" ? { search: ["string", "Match name, username or URI"], folder: ["string", "Exact folder name"] } : action === "get" ? { field: ["string", "Return just one standard or custom field"] } : {};
  const p = parseCmd(args, `fleet vault ${action}${item ? " <id-or-name>" : ""}`, "Read-only Bitwarden access. Never echo secrets in chat.", flags);
  if (!p.ok) return p.res;
  if (p.pos.length !== (item ? 1 : 0) || (item && !p.pos[0]?.trim()) || Object.values(p.f).includes("")) return usageErr("Invalid vault arguments.", p.help);
  const request: VaultRequest = item ? { action, item: p.pos[0]!, field: p.f.field as string | undefined } : action === "list" ? { action, search: p.f.search as string | undefined, folder: p.f.folder as string | undefined } : { action };
  try { return ok(await backend.vault(mateId, request)); }
  catch (error) { return cmdErr(error instanceof VaultError ? error.message : "Bitwarden request failed. Check fleet vault status and the server configuration."); }
}

async function runMateAxi(principal: Extract<AxiPrincipal, { readonly role: "mate" }>, backend: AxiBackend, args: readonly string[]): Promise<AxiResult> {
  const bin = "fleet", [cmd, ...rest] = args, topHelp = `usage: ${bin} [command] [flags]\ndescription: Operate Fleet cards, projects, machines, and lanes\ncommands:\n  card <create|update|dispatch|ask|escalate|return|close|cancel|list|get|needs|initiative> | trigger | models | accounts | status | vault | skill [name [file]] | setup <action> | ui`;
  if (!cmd) return handleOverview(backend, bin, "mate", "Operate Fleet cards, projects, machines, and lanes", [`Run \`${bin} card list\` or \`${bin} card <id>\` to inspect cards`, `Run \`${bin} card create --title "..." --ask\` to create a visual Plan Card`, `Run \`${bin} card dispatch <id> --project <id> --body "..."\` to start a worker`, `Run \`${bin} status\` to inspect machines, projects, and issues`]);
  if (cmd === "--help" || cmd === "-h" || cmd === "help") return ok(topHelp);
  if (cmd === "--version" || cmd === "-v" || cmd === "-V") return ok(FLEET_AXI_VERSION);
  if (cmd === "vault") return runVault(backend, principal.mateId, rest);
  if (cmd === "card") return runMateCardAxi(principal, backend, bin, rest);
  if (cmd === "status") return handleStatus(backend, bin, rest);
  if (cmd === "ui") return handleUi(principal, backend, bin, rest);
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
    try { return ok(backend.trigger(principal.mateId, op, id, { ...spec, maxFires, timeoutMs })); }
    catch (err) { return usageErr(String(err), p.help); }
  }
  if (cmd === "models") { const p = parseCmd(rest, `${bin} models`, "Show current routing and health (read-only)", {}); return !p.ok ? p.res : p.pos.length || !backend.getModels ? usageErr("Read-only command", p.help) : ok(await backend.getModels(), { kind: "models", text: "Checked models", settings: "models", tone: "quiet" }); }
  if (cmd === "accounts") { const p = parseCmd(rest, `${bin} accounts [list|status]`, "List account status (read-only)", {}); return !p.ok ? p.res : p.pos.length > 1 || (p.pos[0] && !["list", "status"].includes(p.pos[0])) ? usageErr("Read-only command", p.help) : ok({ accounts: await backend.getAccounts() }); }
  if (cmd === "setup") {
    const setupHelp = `usage: ${bin} setup <action> [flags]\nactions: ${Object.keys(SETUP_SPECS).map((k) => k.replaceAll("_", "-")).join(", ")}`, rawAction = rest[0];
    if (!rawAction || rawAction === "--help" || rawAction === "-h") return ok(setupHelp);
    const action = rawAction.replaceAll("-", "_"), spec = SETUP_SPECS[action];
    if (!spec) return usageErr(`unknown setup action '${rawAction}'`, setupHelp);
    const p = parseCmd(rest.slice(1), `${bin} setup ${rawAction} [flags]`, spec[0], spec[1]);
    if (!p.ok) return p.res;
    const f = p.f;
    const reply = await backend.runSetup(principal, { action, id: f.id as string | undefined, name: f.name as string | undefined, source: f.source as string | undefined, sshTarget: f["ssh-target"] as string | undefined, hostId: f["host-id"] as string | undefined, baseBranch: f["base-branch"] as string | undefined, cowPaths: f["cow-paths"] as string[] | undefined, deploy: f.deploy as string | undefined, startupScript: f["startup-script"] as string | undefined, description: f.description as string | undefined, allowedRepos: f["allowed-repos"] as string[] | undefined, charter: f.charter as string | undefined, searchPath: f["search-path"] as string | undefined, maxConcurrentWorkers: f["max-concurrent-workers"] as number | undefined });
    const targetId = typeof reply.id === "string" ? reply.id : undefined;
    const actionChip: StructuredAction = { kind: `setup:${action}`, text: `${rawAction}${targetId ? ` · ${targetId}` : ""}`, settings: setupSettingsTab(action), targetId, tone: reply.status === "failed" ? "error" : "neutral" };
    return reply.status === "failed" ? cmdErr(reply.message, undefined, actionChip) : ok({ ...reply, action }, actionChip);
  }
  return usageErr(`unknown command '${cmd}' (valid: card, trigger, models, accounts, status, vault, skill, setup, ui)`, topHelp);
}

export async function runAxi(principal: AxiPrincipal, backend: AxiBackend, args: readonly string[]): Promise<AxiResult> {
  if (args[0] === "skill" && principal.role !== "dreamer") {
    const help = "usage: fleet skill [name [file]]";
    if (args.length > 3) return usageErr("too many arguments", help);
    if (args[1] === "--help" || args[1] === "-h") return ok(help);
    const skills = skillsFor(principal.role === "worker" ? "worker" : principal.mateId === "firstmate" ? "firstmate" : "lane");
    if (!args[1]) return ok(skills.map((s) => `${s.name}: ${s.description}`).join("\n") || "No skills available.");
    const skill = skills.find((s) => s.name === args[1]), body = skill && readSkill(skill, args[2]);
    return body === undefined ? cmdErr("Skill or file not available.") : ok(body);
  }
  return principal.role === "worker" ? runWorkerAxi(principal, backend, args) : principal.role === "dreamer" ? runDreamerAxi(principal, backend, args) : runMateAxi(principal, backend, args);
}
