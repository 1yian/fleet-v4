import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { encode as encodeToon } from "@toon-format/toon";
import { CHECK_RESULTS, EVIDENCE_KINDS, formatReportLine, readEvidence, readReport, REPORT_STATUSES, visualError, WorkerReportSchema, type Card, type CardAction, type Entry, type Evidence, type FleetPulse, type GenerativeUiSpec, type MergeItem, type WorkerReport } from "../board/types.ts";
import { FLEET_AXI_VERSION } from "./shims.ts";
import { readSkill, skillsFor } from "./skills.ts";

const UI_GUIDE_PATH = resolve(import.meta.dirname, "../../prompts/ui-compose.md");

export type AxiPrincipal =
  | { readonly role: "mate"; readonly mateId: string; readonly convId?: string; readonly captain?: true }
  | { readonly role: "worker"; readonly cardId: string; readonly mateId: string; readonly convId: string; readonly epoch: number }
  | { readonly role: "dreamer"; readonly convId: string };
export interface AxiSetupInput {
  readonly action: string; readonly id?: string; readonly name?: string; readonly source?: string; readonly sshTarget?: string; readonly hostId?: string;
  readonly baseBranch?: string; readonly delivery?: string; readonly mergeMethod?: string; readonly mergePolicy?: string; readonly rigor?: string;
  readonly reviewReviewerPerRound?: string; readonly sandbox?: boolean; readonly cowPaths?: readonly string[]; readonly maxReviewRounds?: number;
  readonly startupScript?: string; readonly description?: string; readonly allowedRepos?: readonly string[]; readonly charter?: string; readonly searchPath?: string; readonly maxConcurrentWorkers?: number;
}
export interface AxiEvidenceInput { readonly kind: Evidence["kind"]; readonly summary: string; readonly files: readonly string[]; readonly command?: string; readonly result?: Evidence["result"]; readonly host?: string; }
export type ActionReply = Record<string, unknown> & { readonly status: string; readonly message: string };
export interface AxiResult { readonly exitCode: 0 | 1 | 2; readonly stdout: string; }
export interface AxiBackend {
  readonly getPulse: () => FleetPulse;
  readonly listQueue: (project?: string) => MergeItem[];
  readonly manageQueue: (mate: string, project: string, id: string, action: "up" | "down" | "yield") => boolean;
  readonly listCards: (filter?: { readonly holder?: string; readonly mate?: string }) => Card[];
  readonly getCardDetail: (cardId: string) => { readonly card: Card; readonly entries: readonly Entry[]; readonly initiative: { readonly id: string; readonly title: string } | null; readonly unblocks: readonly { readonly id: string; readonly title: string; readonly state: string }[] } | null;
  readonly getModels?: () => Promise<Record<string, unknown>>;
  readonly getAccounts: () => Promise<readonly unknown[]>;
  readonly getStatus: (probeMachines: boolean) => Promise<Record<string, unknown>>;
  readonly dispatchCard: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, args: { readonly title?: string; readonly body: string; readonly project?: string; readonly rigor?: Card["rigor"]; readonly mate?: string; readonly branchFrom?: string; readonly needs?: readonly string[] }) => Promise<ActionReply>;
  readonly assignInitiative: (cardId: string, initiativeId: string | null) => Card | null;
  readonly addNeeds: (cardId: string, needs: readonly string[]) => ActionReply;
  readonly routeHold: (id: string, mate: string, command: "return" | "escalate", summary?: string) => Card;
  readonly emitCard: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, args: { readonly cardId?: string; readonly blocks?: readonly string[]; readonly project?: string; readonly initiativeId?: string; readonly title: string; readonly summary: string; readonly recommendation?: string; readonly consequences?: string; readonly actions?: readonly CardAction[]; readonly spec?: GenerativeUiSpec; readonly html?: string; readonly forceAsk?: boolean; readonly reviewFindingId?: string }) => Promise<ActionReply>;
  readonly settleReview: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, cardId: string, findingId: string, declined: boolean, answer: string) => ActionReply;
  readonly closeCard: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, cardId: string, result: string) => { readonly status: "done" | "already_done" | "not_found"; readonly message: string; readonly result?: string };
  readonly cancelCard: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, cardId: string, reason: string, cancelExclusiveNeeds: boolean) => { readonly status: "canceled" | "already_canceled" | "not_found"; readonly message: string; readonly reason?: string };
  readonly requestMerge: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, cardId: string) => Promise<ActionReply>;
  readonly recordEvidence: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, cardId: string, args: AxiEvidenceInput) => Promise<ActionReply>;
  readonly runSetup: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, args: AxiSetupInput) => Promise<ActionReply>;
  readonly attachUi: (principal: Extract<AxiPrincipal, { readonly role: "mate" | "worker" }>, payload: { readonly spec?: GenerativeUiSpec; readonly html?: string }) => string;
  readonly workerReport: (principal: Extract<AxiPrincipal, { readonly role: "worker" }>, report: WorkerReport, ui?: { readonly actions?: readonly CardAction[]; readonly spec?: GenerativeUiSpec; readonly html?: string }) => ActionReply;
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

const parseJsonArg = <T>(raw: unknown, flag: string, help: string) => { if (raw === undefined) return { ok: true as const, value: undefined }; try { return { ok: true as const, value: JSON.parse(String(raw)) as T }; } catch { return { ok: false as const, res: usageErr(`--${flag} must be valid JSON`, help) }; } };
const parseVisualArg = (raw: unknown, help: string) => { const r = parseJsonArg<GenerativeUiSpec>(raw, "spec", help), bad = r.ok && raw !== undefined ? visualError(r.value) : undefined; return bad ? { ok: false as const, res: usageErr(bad, help) } : r; };
const normalizeActions = (raw?: ReadonlyArray<{ id?: string; label?: string; style?: string; isDefault?: boolean; declines?: boolean; effect?: string }>): CardAction[] => Array.isArray(raw) ? raw.filter((a) => typeof a?.id === "string" && typeof a?.label === "string").map((a) => ({ id: a.id!, label: a.label!, style: a.style === "primary" || a.style === "danger" ? a.style : "secondary", isDefault: Boolean(a.isDefault), declines: Boolean(a.declines), effect: a.effect === "merge" || a.effect === "approve" || a.effect === "decline" || a.effect === "cancel" ? a.effect : "reply" })) : [];
const truncate = (text: string, limit: number, full: boolean) => (full || text.length <= limit ? { text, truncated: false } : { text: `${text.slice(0, limit)} ... (truncated, ${text.length} chars total)`, truncated: true });
const verifySummary = (c: Card) => (!c.verify ? "none" : c.verify.verdict ? `${c.verify.status} (${c.verify.verdict.code})` : c.verify.status);
const cardRow = (c: Card, fields: readonly string[]) => { const all: Record<string, unknown> = { id: c.id, state: c.state, holder: c.holder, title: c.title, project: c.project ?? "", mate: c.mate, host: c.host ?? "", needs: c.needs.join(","), verify: verifySummary(c) }; return Object.fromEntries(fields.filter((f) => f in all).map((f) => [f, all[f]])); };

function renderCardDetail(detail: NonNullable<ReturnType<AxiBackend["getCardDetail"]>>, full: boolean, fullCmd: string): Record<string, unknown> {
  const { card, entries, initiative, unblocks } = detail, body = truncate(card.body, 1200, full), shown = full ? entries : entries.slice(-10);
  let truncated = body.truncated || shown.length < entries.length;
  const formatted = shown.map((e) => {
    const t = truncate(e.text, 600, full), report = readReport(e), ev = readEvidence(e);
    if (t.truncated) truncated = true;
    if (report) return { id: e.id, by: e.by, kind: e.kind, text: full ? e.text : formatReportLine(card.id, e.text, report), ...(full ? { report } : {}) };
    return { by: e.by, kind: e.kind, text: t.text, ...(ev ? { evidence: { ...ev, files: ev.files.map((f) => ({ ...f, url: `/api/cards/${card.id}/evidence/${f.id}` })) } } : {}) };
  });
  return {
    card: { id: card.id, title: card.title, state: card.state, holder: card.holder, project: card.project ?? "none", branch: card.branchName ?? "none", verify: verifySummary(card), ...(card.needs.length ? { needs: card.needs.join(", ") } : {}), ...(unblocks.length ? { unblocks: unblocks.map((u) => `${u.id} (${u.state})`).join(", ") } : {}), ...(initiative ? { initiative: initiative.title } : {}), ...(card.snoozeUntil ? { snooze_until: new Date(card.snoozeUntil).toISOString() } : {}), ...(card.result ? { result: card.result } : {}), entries_count: entries.length },
    body: body.text, ...(formatted.length ? { entries: formatted } : {}), ...(truncated ? { help: [`Run \`${fullCmd}\` to see complete body and all ${entries.length} entries`] } : {}),
  };
}

function handleCardsList(backend: AxiBackend, bin: string, args: readonly string[], allowCreateHint: boolean): AxiResult {
  const p = parseCmd(args, `${bin} cards [flags]`, "List Fleet cards", { holder: ["string", "Filter by current holder"], mate: ["string", "Filter by owning mate"], all: ["boolean", "Include done and canceled cards"], limit: ["number", "Max cards to return (default 100)"], fields: ["string", "Comma-separated fields"] }, { status: "all", owner: "holder" });
  if (!p.ok) return p.res;
  const holder = p.f.holder as string | undefined, mate = p.f.mate as string | undefined, all = Boolean(p.f.all), limit = Math.max(1, Math.min(500, Number(p.f.limit ?? 100) || 100));
  const fields = (p.f.fields as string | undefined)?.split(",").map((s) => s.trim()).filter(Boolean) ?? ["id", "state", "holder", "title"];
  const matched = backend.listCards({ holder, mate }).filter((c) => all || (c.state !== "done" && c.state !== "canceled"));
  if (!matched.length) {
    const scope = [holder && `holder=${holder}`, mate && `mate=${mate}`, !all && "open"].filter(Boolean).join(", ");
    return ok({ cards: `0 ${scope ? `${scope} ` : ""}cards found`, ...(allowCreateHint ? { help: [`Run \`${bin} dispatch --body "<task>" --project <id>\` to create a card`, `Run \`${bin} cards --all\` to include closed cards`] } : !all ? { help: [`Run \`${bin} cards --all\` to include closed cards`] } : {}) });
  }
  const shown = matched.slice(0, limit);
  return ok({ count: shown.length < matched.length ? `${shown.length} of ${matched.length} total` : `${matched.length} total`, cards: shown.map((c) => cardRow(c, fields)), help: [`Run \`${bin} card <id>\` to inspect a card`, ...(shown.length < matched.length ? [`Run \`${bin} cards --limit ${matched.length}\` to list all ${matched.length} cards`] : [])] });
}

function handleCardView(backend: AxiBackend, bin: string, rest: readonly string[], fixedId?: string): AxiResult {
  const p = parseCmd(rest, `${bin} card${fixedId ? "" : " <id>"} [--full]`, "Read card details and entries", { full: ["boolean", "Show complete card body and all entries"] });
  if (!p.ok) return p.res;
  const id = fixedId ?? p.pos[0], detail = id ? backend.getCardDetail(id) : null;
  if (!id) return usageErr("card id is required", p.help);
  return detail ? ok(renderCardDetail(detail, Boolean(p.f.full), `${bin} card${fixedId ? "" : ` ${id}`} --full`)) : cmdErr(`Card ${id} not found.`, fixedId ? undefined : `Run \`${bin} cards --all\` to list cards`);
}

const handleStatus = async (backend: AxiBackend, bin: string, rest: readonly string[]) => { const p = parseCmd(rest, `${bin} status [--probe]`, "Inspect live Fleet health, machines, projects, and issues", { probe: ["boolean", "Live-probe remote SSH machines"] }, { "probe-machines": "probe" }); return p.ok ? ok(await backend.getStatus(Boolean(p.f.probe))) : p.res; };
const handleOverview = (backend: AxiBackend, bin: string, roleDir: string, description: string, help: string[]) => { const open = backend.listCards().filter((c) => c.state !== "done" && c.state !== "canceled"); return ok({ bin: `~/.fleet-v4/shims/${roleDir}/${bin}`, description, pulse: backend.getPulse(), count: `${Math.min(open.length, 20)} of ${open.length} open`, cards: open.length ? open.slice(0, 20).map((c) => cardRow(c, ["id", "state", "holder", "title"])) : "0 open cards", help }); };

function handleUi(principal: Extract<AxiPrincipal, { readonly role: "mate" | "worker" }>, backend: AxiBackend, bin: string, rest: readonly string[]): AxiResult {
  const worker = principal.role === "worker";
  const p = parseCmd(rest, `${bin} ui [--guide | --spec '<json>'${worker ? " | --html '<html>'" : ""}]`, worker ? "Attach visual evidence to your card" : "Insert a native visual into this chat turn", { guide: ["boolean", "Print Generative UI guide"], spec: ["string", "JSON Generative UI spec"], ...(worker ? { html: ["string", "Sandboxed HTML/SVG payload"] as const } : {}) });
  if (!p.ok) return p.res;
  if (p.f.guide) return ok(readFileSync(UI_GUIDE_PATH, "utf8").trimEnd());
  if (!p.f.spec && !p.f.html) return usageErr(worker ? "Provide --guide, --spec, or --html" : "Provide --guide or --spec", p.help);
  const spec = parseVisualArg(p.f.spec, p.help);
  return spec.ok ? ok({ status: "attached", ...(worker ? { card: principal.cardId } : {}), message: backend.attachUi(principal, { spec: spec.value, html: p.f.html as string | undefined }) }) : spec.res;
}

function parseReportChecks(raw: string): WorkerReport["checks"] | null {
  const checks: NonNullable<WorkerReport["checks"]> = [], re = new RegExp(`(.+?)(?:=(${CHECK_RESULTS.join("|")})(?:\\s+|$)|$)`, "gu");
  for (const line of raw.split(/[;\n]/u)) for (const [, command, suffix] of line.trim().matchAll(re)) checks.push({ command: command!.trim(), result: CHECK_RESULTS.find((v) => v === suffix) ?? "blocked" });
  return checks.length ? checks : null;
}

const SETUP_SPECS: Record<string, readonly [string, FlagMap]> = {
  scan_machines: ["Discover SSH and Tailscale machines", {}],
  scan_repos: ["Scan a machine for git repositories", { "host-id": ["string", "Machine id"], "search-path": ["string", "Directory to scan"] }],
  add_machine: ["Add and bootstrap an SSH machine", { "ssh-target": ["string!", "SSH host or user@host"], id: ["string", "Machine id"], name: ["string", "Display label"], "max-concurrent-workers": ["number", "Concurrent worker cap"] }],
  remove_machine: ["Remove a machine", { id: ["string!", "Machine id"] }],
  add_repo: ["Clone and register a project", { source: ["string!", "Git URL or path"], id: ["string", "Project id"], name: ["string", "Project name"], "host-id": ["string", "Machine id"], "base-branch": ["string", "Default base branch"], "merge-policy": ["string", "auto, ask_on_breaking, or ask_always"], sandbox: ["boolean", "Enable worker sandbox"], "cow-paths": ["list", "Copy-on-write paths"], "startup-script": ["string", "Worktree startup script"] }],
  update_repo: ["Update project settings", { rigor: ["string", "quick, standard, or careful"], "max-review-rounds": ["number", "Max review rounds"], "review-reviewer-per-round": ["string", "same or fresh"], id: ["string!", "Project id"], name: ["string", "Project name"], "host-id": ["string", "Machine id"], delivery: ["string", "direct or pr"], "merge-method": ["string", "squash, merge, or rebase"], "base-branch": ["string", "Base branch"], "merge-policy": ["string", "auto, ask_on_breaking, or ask_always"], sandbox: ["boolean", "Enable worker sandbox"], "cow-paths": ["list", "Copy-on-write paths"], "startup-script": ["string", "Worktree startup script"] }],
  remove_repo: ["Remove a project", { id: ["string!", "Project id"] }],
  add_lane: ["Add or update a lane", { id: ["string", "Lane id"], name: ["string!", "Lane name"], description: ["string", "Lane description"], "allowed-repos": ["list", "Allowed project ids"], charter: ["string", "Lane charter markdown"] }],
  remove_lane: ["Remove a lane", { id: ["string!", "Lane id"] }],
  update_charter: ["Update a mate charter", { id: ["string", "Mate id"], charter: ["string!", "Charter markdown"] }],
};

async function runWorkerAxi(principal: Extract<AxiPrincipal, { readonly role: "worker" }>, backend: AxiBackend, args: readonly string[]): Promise<AxiResult> {
  const bin = "fleet-worker", [cmd, ...rest] = args, topHelp = `usage: ${bin} [command] [flags]\ndescription: Interact with your assigned task card\ncommands:\n  skill [name [file]] | card | report | handoff | ui`;
  if (!cmd) {
    const detail = backend.getCardDetail(principal.cardId);
    if (!detail) return cmdErr(`Assigned card ${principal.cardId} not found.`);
    const view = renderCardDetail(detail, false, `${bin} card --full`);
    return ok({ bin: `~/.fleet-v4/shims/worker/${bin}`, description: "Interact with your assigned task card", ...view, help: [...(Array.isArray(view.help) ? (view.help as string[]) : []), `Use \`${bin} report --status blocked --summary "<what happened>" --needs "<next action>"\` if implementation cannot proceed. Host-only verification belongs in \`report --status done --checks\`.`, `Run \`${bin} ui --guide\` before attaching structured visual evidence`] });
  }
  if (cmd === "--help" || cmd === "-h" || cmd === "help") return ok(topHelp);
  if (cmd === "--version" || cmd === "-v" || cmd === "-V") return ok(FLEET_AXI_VERSION);
  if (cmd === "card" || cmd === "view") return handleCardView(backend, bin, rest, principal.cardId);
  if (cmd === "ui") return handleUi(principal, backend, bin, rest);
  if (cmd === "report" || cmd === "handoff") {
    const alias = cmd === "handoff";
    const p = parseCmd(rest, `${bin} ${cmd} ${alias ? "" : "--status <status> "}--summary "..." [flags]`, "Record a worker report.", { status: [alias ? "string" : "string!", alias ? "done or needs-decision" : REPORT_STATUSES.join(", ")], summary: ["string!", "What happened, in one or two sentences"], evidence: ["string", "Observed verification or live proof"], commit: ["string", "Full SHA of the delivered commit"], checks: ["string", `Semicolon/newline separated command=result (${CHECK_RESULTS.join(", ")})`], needs: ["string", "What you need next"], pr: ["string", "Full GitHub pull request URL"], "reply-to": ["string", "Entry ID you are responding to"], ...(alias ? { recommendation: ["string", "Recommended path"] as const, actions: ["string", "JSON decision choices"] as const, spec: ["string", "JSON Generative UI spec"] as const, html: ["string", "Sandboxed HTML/SVG"] as const } : {}) });
    if (!p.ok) return p.res;
    if (p.pos.length) return usageErr("Unexpected positional arguments.", p.help);
    const actionsParsed = parseJsonArg<ReadonlyArray<Record<string, unknown>>>(p.f.actions, "actions", p.help), specParsed = parseVisualArg(p.f.spec, p.help);
    if (!actionsParsed.ok) return actionsParsed.res;
    if (!specParsed.ok) return specParsed.res;
    const status = (p.f.status as string | undefined) ?? (p.f.recommendation || p.f.needs || p.f.actions ? "needs-decision" : "done");
    if (alias && status !== "done" && status !== "needs-decision") return usageErr("handoff accepts only done or needs-decision.", p.help);
    const checks = p.f.checks === undefined ? undefined : parseReportChecks(p.f.checks as string);
    if (checks === null) return usageErr("--checks expects at least one command.", p.help);
    const parsed = WorkerReportSchema.safeParse({ status, summary: p.f.summary, evidence: p.f.evidence, commit: p.f.commit, checks, needs: p.f.needs ?? p.f.recommendation, pr: p.f.pr, replyTo: p.f["reply-to"] });
    if (!parsed.success) return usageErr(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "), p.help);
    const res = backend.workerReport(principal, parsed.data, alias ? { actions: normalizeActions(actionsParsed.value as never), spec: specParsed.value, html: p.f.html as string | undefined } : undefined);
    return res.status === "failed" ? cmdErr(res.message) : ok(alias ? { ...res, status: "handed_off" } : res);
  }
  return usageErr(`unknown command '${cmd}' (valid: card, report, handoff, ui)`, topHelp);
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

async function runMateAxi(principal: Extract<AxiPrincipal, { readonly role: "mate" }>, backend: AxiBackend, args: readonly string[]): Promise<AxiResult> {
  const bin = "fleet", [cmd, ...rest] = args, topHelp = `usage: ${bin} [command] [flags]\ndescription: Operate Fleet cards, projects, machines, and lanes\ncommands:\n  cards | card <id> | dispatch | initiative <id> | needs <id> | return | escalate | emit | review <id> | evidence <id> | merge <id> | close <id> | cancel <id> | queue [project] | models | accounts | status | skill [name [file]] | setup <action> | ui`;
  if (!cmd) return handleOverview(backend, bin, "mate", "Operate Fleet cards, projects, machines, and lanes", [`Run \`${bin} card <id>\` to inspect a card`, `Run \`${bin} dispatch --project <id> --body "<task>"\` to start work`, `Run \`${bin} status\` to inspect machines, projects, and issues`]);
  if (cmd === "--help" || cmd === "-h" || cmd === "help") return ok(topHelp);
  if (cmd === "--version" || cmd === "-v" || cmd === "-V") return ok(FLEET_AXI_VERSION);
  if (cmd === "queue") {
    const help = "usage: fleet queue [project] | fleet queue <up|down|yield> <project> <id>", [op, project, id] = rest;
    if (op === "--help" || op === "-h") return ok(help);
    if (rest.length > 1 && (op === "up" || op === "down" || op === "yield")) return !project || !id || rest.length !== 3 ? usageErr("Project and queue item ID are required", help) : backend.manageQueue(principal.mateId, project, id, op) ? ok({ queue: backend.listQueue(project) }) : cmdErr("Queue move not allowed, queue changed, or landing in progress.");
    return rest.length > 1 ? usageErr("Expected a project or queue action", help) : ok({ queue: backend.listQueue(op) });
  }
  if (cmd === "cards") return handleCardsList(backend, bin, rest, true);
  if (cmd === "card" || cmd === "view") return handleCardView(backend, bin, rest);
  if (cmd === "status") return handleStatus(backend, bin, rest);
  if (cmd === "ui") return handleUi(principal, backend, bin, rest);
  if (cmd === "models") { const p = parseCmd(rest, `${bin} models`, "Show current routing and health (read-only)", {}); return !p.ok ? p.res : p.pos.length || !backend.getModels ? usageErr("Read-only command", p.help) : ok(await backend.getModels()); }
  if (cmd === "accounts") { const p = parseCmd(rest, `${bin} accounts [list|status]`, "List account status (read-only)", {}); return !p.ok ? p.res : p.pos.length > 1 || (p.pos[0] && !["list", "status"].includes(p.pos[0])) ? usageErr("Read-only command", p.help) : ok({ accounts: await backend.getAccounts() }); }
  if (cmd === "evidence") {
    const p = parseCmd(rest, `${bin} evidence <id> --summary "..." [flags]`, "Attach host verification evidence", { summary: ["string!", "Observed evidence"], file: ["repeat", "Daemon-local path to text or PNG/JPEG"], command: ["string", "Command run"], result: ["string", "pass or fail"], host: ["string", "Machine where proof ran"], kind: ["string", "live-proof, checks, or screenshots"] });
    if (!p.ok) return p.res;
    const [id] = p.pos, summary = (p.f.summary as string).trim(), kind = EVIDENCE_KINDS.find((k) => k === (p.f.kind ?? "live-proof")), result = p.f.result, command = (p.f.command as string | undefined)?.trim() || undefined;
    if (!id || p.pos.length !== 1 || !summary) return usageErr("A card id and nonempty --summary are required", p.help);
    if (!kind) return usageErr("Invalid evidence kind", p.help);
    if (result !== undefined && (result !== "pass" && result !== "fail" || !command)) return usageErr("--result must be pass or fail and requires --command", p.help);
    const reply = await backend.recordEvidence(principal, id, { kind, summary, files: (p.f.file as string[] | undefined) ?? [], command, result, host: p.f.host as string | undefined });
    return reply.status === "failed" ? cmdErr(reply.message) : ok(reply);
  }
  if (cmd === "dispatch") {
    const p = parseCmd(rest, `${bin} dispatch --body "..." [flags]`, "Create a flat card and dispatch a worker or lane", { body: ["string!", "Task specification"], title: ["string", "Short title"], rigor: ["string", "quick, standard, or careful"], project: ["string", "Project id"], mate: ["string", "Target lane id"], "branch-from": ["string", "Card id to branch from"], needs: ["list", "Prerequisite card ids"] }, { repo: "project", lane: "mate", need: "needs" });
    if (!p.ok) return p.res;
    const rigor = p.f.rigor;
    if (rigor !== undefined && rigor !== "standard" && rigor !== "quick" && rigor !== "careful") return usageErr("Invalid rigor", p.help);
    const reply = await backend.dispatchCard(principal, { body: p.f.body as string, title: p.f.title as string | undefined, rigor, project: p.f.project as string | undefined, mate: p.f.mate as string | undefined, branchFrom: p.f["branch-from"] as string | undefined, needs: p.f.needs as string[] | undefined });
    return reply.status === "failed" ? cmdErr(reply.message, `Run \`${bin} status\` to list configured projects`) : ok(reply);
  }
  if (cmd === "initiative") {
    const p = parseCmd(rest, `${bin} initiative <card_id> <initiative_id|none>`, "Manually set or clear the initiative", {});
    if (!p.ok) return p.res;
    const [cardId, initiativeId] = p.pos;
    if (!cardId || !initiativeId) return usageErr("card and initiative are required", p.help);
    try { const card = backend.assignInitiative(cardId, initiativeId === "none" ? null : initiativeId); return card ? ok({ card: card.id, initiative: card.initiativeId ?? "none" }) : cmdErr("Card not found"); } catch (err) { return cmdErr(String(err)); }
  }
  if (cmd === "needs") {
    const p = parseCmd(rest, `${bin} needs <card_id> --add <id1,id2>`, "Attach prerequisite cards to an open card", { add: ["list!", "Prerequisite card ids"] });
    if (!p.ok) return p.res;
    if (!p.pos[0]) return usageErr("card id is required", p.help);
    const reply = backend.addNeeds(p.pos[0], p.f.add as string[]);
    return reply.status === "failed" ? cmdErr(reply.message) : ok(reply);
  }
  if (cmd === "escalate" || cmd === "return") {
    const returning = cmd === "return", p = parseCmd(rest, `${bin} ${cmd} <card_id> ${returning ? '--summary "..."' : '[--summary "..."]'}`, returning ? "Return your resolution to the owning mate" : "Pass your hold one level up", { summary: [returning ? "string!" : "string", "Decision and context"] });
    if (!p.ok) return p.res;
    if (!p.pos[0] || p.pos.length !== 1) return usageErr("Expected one card ID", p.help);
    try { const card = backend.routeHold(p.pos[0], principal.mateId, cmd, p.f.summary as string | undefined); return ok({ status: returning ? "returned" : "escalated", card: p.pos[0], holder: card.holder }); } catch (e) { return cmdErr(String(e)); }
  }
  if (cmd === "emit" || cmd === "decide") {
    const p = parseCmd(rest, `${bin} emit --title "..." --summary "..." [flags]`, "Surface a decision or proof card to captain's Inbox", { title: ["string!", "Short title"], summary: ["string!", "Summary"], card: ["string", "Existing card id"], blocks: ["list", "Open card IDs blocked on this decision"], "review-finding": ["string", "Pending review finding ID"], project: ["string", "Project id"], initiative: ["string", "Initiative id"], recommendation: ["string", "Recommended option"], consequences: ["string", "Impact or risk"], actions: ["string", "JSON array of choices"], spec: ["string", "JSON Generative UI spec"], html: ["string", "Sandboxed HTML/SVG"], "force-ask": ["boolean", "Bypass repeat-decision gate"] }, { "card-id": "card" });
    if (!p.ok) return p.res;
    const actionsParsed = parseJsonArg<ReadonlyArray<Record<string, unknown>>>(p.f.actions, "actions", p.help), specParsed = parseVisualArg(p.f.spec, p.help);
    if (!actionsParsed.ok) return actionsParsed.res;
    if (!specParsed.ok) return specParsed.res;
    return ok(await backend.emitCard(principal, { cardId: p.f.card as string | undefined, blocks: p.f.blocks as string[] | undefined, project: p.f.project as string | undefined, initiativeId: p.f.initiative as string | undefined, title: p.f.title as string, summary: p.f.summary as string, recommendation: p.f.recommendation as string | undefined, consequences: p.f.consequences as string | undefined, actions: actionsParsed.value ? normalizeActions(actionsParsed.value as never) : undefined, spec: specParsed.value, html: p.f.html as string | undefined, forceAsk: Boolean(p.f["force-ask"]), reviewFindingId: p.f["review-finding"] as string | undefined }));
  }
  if (cmd === "review") {
    const p = parseCmd(rest, `${bin} review <card_id> --finding <id> (--fix <directive> | --decline <reason>)`, "Record the mate's resolution of a review question", { finding: ["string!", "Pending finding ID"], fix: ["string", "Builder directive"], decline: ["string", "Reason to keep as built"] });
    if (!p.ok) return p.res;
    const fix = (p.f.fix as string | undefined)?.trim(), decline = (p.f.decline as string | undefined)?.trim();
    if (!p.pos[0] || Number(Boolean(fix)) + Number(Boolean(decline)) !== 1) return usageErr("Provide a card ID and exactly one of --fix or --decline", p.help);
    const reply = backend.settleReview(principal, p.pos[0], p.f.finding as string, Boolean(decline), decline || fix!);
    return reply.status === "failed" ? cmdErr(reply.message) : ok(reply);
  }
  if (cmd === "merge") { const p = parseCmd(rest, `${bin} merge <card_id>`, "Run verification and merge gate", {}); return !p.ok ? p.res : !p.pos[0] ? usageErr("card id is required", p.help) : ok({ ...await backend.requestMerge(principal, p.pos[0]), card: p.pos[0] }); }
  if (cmd === "close" || cmd === "cancel") {
    const closing = cmd === "close", p = parseCmd(rest, `${bin} ${cmd} <card_id> --${closing ? "result" : "reason"} "..."`, closing ? "Mark a finished card done" : "Cancel an obsolete card", closing ? { result: ["string!", "Concise final result"] } : { reason: ["string!", "Why canceled"], "cancel-exclusive-needs": ["boolean", "Also cancel exclusive unmet needs"] });
    if (!p.ok) return p.res;
    if (!p.pos[0]) return usageErr("card id is required", p.help);
    const r = closing ? backend.closeCard(principal, p.pos[0], p.f.result as string) : backend.cancelCard(principal, p.pos[0], p.f.reason as string, Boolean(p.f["cancel-exclusive-needs"]));
    return r.status === "not_found" ? cmdErr(r.message, `Run \`${bin} cards --all\` to list cards`) : ok({ ...r, card: p.pos[0] });
  }
  if (cmd === "setup") {
    const setupHelp = `usage: ${bin} setup <action> [flags]\nactions: ${Object.keys(SETUP_SPECS).map((k) => k.replaceAll("_", "-")).join(", ")}`, rawAction = rest[0];
    if (!rawAction || rawAction === "--help" || rawAction === "-h") return ok(setupHelp);
    const action = rawAction.replaceAll("-", "_"), spec = SETUP_SPECS[action];
    if (!spec) return usageErr(`unknown setup action '${rawAction}'`, setupHelp);
    const p = parseCmd(rest.slice(1), `${bin} setup ${rawAction} [flags]`, spec[0], spec[1]);
    if (!p.ok) return p.res;
    const f = p.f;
    return ok({ ...await backend.runSetup(principal, { action, id: f.id as string | undefined, name: f.name as string | undefined, source: f.source as string | undefined, sshTarget: f["ssh-target"] as string | undefined, hostId: f["host-id"] as string | undefined, baseBranch: f["base-branch"] as string | undefined, delivery: f.delivery as string | undefined, mergeMethod: f["merge-method"] as string | undefined, mergePolicy: f["merge-policy"] as string | undefined, rigor: f.rigor as string | undefined, maxReviewRounds: f["max-review-rounds"] as number | undefined, reviewReviewerPerRound: f["review-reviewer-per-round"] as string | undefined, sandbox: f.sandbox as boolean | undefined, cowPaths: f["cow-paths"] as string[] | undefined, startupScript: f["startup-script"] as string | undefined, description: f.description as string | undefined, allowedRepos: f["allowed-repos"] as string[] | undefined, charter: f.charter as string | undefined, searchPath: f["search-path"] as string | undefined, maxConcurrentWorkers: f["max-concurrent-workers"] as number | undefined }), action });
  }
  return usageErr(`unknown command '${cmd}' (valid: cards, card, dispatch, initiative, needs, escalate, return, emit, review, evidence, merge, close, cancel, queue, models, accounts, status, skill, setup, ui)`, topHelp);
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
  if (args[0] === "evidence" && principal.role !== "mate") return cmdErr("Only mates and the captain can attach host evidence.");
  return principal.role === "worker" ? runWorkerAxi(principal, backend, args) : principal.role === "dreamer" ? runDreamerAxi(principal, backend, args) : runMateAxi(principal, backend, args);
}

const REVIEW_HELP = `fleet-review read <file|diff|range-diff> <path> [offset]\nfleet-review verdict '<JSON>'\nVerdict: {head, code:clear|findings|blocked, risk:low|medium|high, note, findings:[{id,severity:error|warning|info,file,line,text,action:auto-fix|ask-user|no-op}]}`;
export async function runReviewerAxi(args: readonly string[], backend: { read(kind: string, path: string, offset: number): Promise<string>; verdict(raw: unknown): void }): Promise<AxiResult> {
  try {
    if (!args.length || args[0] === "--help") return { exitCode: 0, stdout: REVIEW_HELP };
    if (args[0] === "read" && (args.length === 3 || args.length === 4)) return { exitCode: 0, stdout: await backend.read(args[1]!, args[2]!, Number(args[3] ?? 0)) };
    if (args[0] === "verdict" && args.length === 2) { backend.verdict(JSON.parse(args[1]!)); return { exitCode: 0, stdout: "Verdict accepted; end your turn." }; }
    return { exitCode: 2, stdout: REVIEW_HELP };
  } catch (err) { return { exitCode: 1, stdout: String(err) }; }
}
