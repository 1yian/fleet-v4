import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { encode as encodeToon } from "@toon-format/toon";
import { EVIDENCE_KINDS, readEvidence, type Card, type CardAction, type Entry, type Evidence, type FleetPulse, type GenerativeUiSpec } from "../board/types.ts";
import { CHECK_RESULTS, formatReportLine, readReport, REPORT_STATUSES, WorkerReportSchema, reportWaitError, type WorkerReport } from "../board/reports.ts";
import { readSkill, skillsFor } from "./skills.ts";
import { FLEET_AXI_VERSION } from "./shims.ts";

import { visualError } from "../board/visualCatalog.ts";

const UI_GUIDE_PATH = resolve(import.meta.dirname, "../../prompts/ui-compose.md");
const BODY_PREVIEW_CHARS = 1200;
const ENTRY_PREVIEW_CHARS = 600;
const DEFAULT_ENTRIES_LIMIT = 10;

export type AxiPrincipal =
  | { readonly role: "mate"; readonly mateId: string; readonly convId?: string; readonly captain?: true }
  | { readonly role: "worker"; readonly cardId: string; readonly mateId: string; readonly convId: string; readonly epoch: number }
  | { readonly role: "dreamer"; readonly convId: string };

export interface AxiSetupInput {
  readonly action: string;
  readonly id?: string;
  readonly name?: string;
  readonly source?: string;
  readonly sshTarget?: string;
  readonly hostId?: string;
  readonly baseBranch?: string;
  readonly delivery?: string;
  readonly mergeMethod?: string;
  readonly mergePolicy?: string;
  readonly rigor?: string;
  readonly reviewReviewerPerRound?: string;
  readonly sandbox?: boolean;
  readonly cowPaths?: readonly string[];
  readonly maxReviewRounds?: number;
  readonly startupScript?: string;
  readonly description?: string;
  readonly allowedRepos?: readonly string[];
  readonly charter?: string;
  readonly searchPath?: string;
  readonly maxConcurrentWorkers?: number;
}

export interface AxiEvidenceInput {
  readonly kind: Evidence["kind"];
  readonly summary: string;
  readonly files: readonly string[];
  readonly command?: string;
  readonly result?: Evidence["result"];
  readonly host?: string;
}

export type ActionReply = Record<string, unknown> & { readonly status: string; readonly message: string };

export interface AxiBackend {
  readonly skillSources: readonly string[];
  readonly trigger:(owner:string,op:string,id:string,flags:Record<string,unknown>)=>Record<string,unknown>;
  readonly getPulse: () => FleetPulse;
  readonly listQueue: (project?: string) => import("../board/mergeQueue.ts").MergeItem[];
  readonly manageQueue: (mate: string, project: string, id: string, action: "up" | "down" | "yield") => boolean;
  readonly listCards: (filter?: { readonly holder?: string; readonly mate?: string }) => Card[];
  readonly getCardDetail: (cardId: string) => { readonly waitingOnTriggers?:readonly string[]; readonly card: Card; readonly entries: readonly Entry[]; readonly initiative: { readonly id: string; readonly title: string } | null; readonly unblocks: readonly { readonly id: string; readonly title: string; readonly state: string }[] } | null;
  readonly getModels?: () => Promise<Record<string, unknown>>;
  readonly getAccounts: () => Promise<readonly unknown[]>;
  readonly getStatus: (probeMachines: boolean) => Promise<Record<string, unknown>>;
  readonly dispatchCard: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, args: { readonly title?: string; readonly body: string; readonly project?: string; readonly rigor?: Card["rigor"]; readonly mate?: string; readonly branchFrom?: string; readonly needs?: readonly string[] }) => Promise<ActionReply>;
  readonly assignInitiative: (cardId: string, initiativeId: string | null) => Card | null;
  readonly addNeeds: (cardId: string, needs: readonly string[]) => ActionReply;
  readonly routeHold: (id: string, mate: string, command: "return" | "escalate", summary?: string) => Card;
  readonly emitCard: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, args: { readonly cardId?: string; readonly project?: string; readonly initiativeId?: string; readonly title: string; readonly summary: string; readonly recommendation?: string; readonly consequences?: string; readonly actions?: readonly CardAction[]; readonly spec?: GenerativeUiSpec; readonly html?: string; readonly forceAsk?: boolean; readonly reviewFindingId?: string }) => Promise<ActionReply>;
  readonly settleReview: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, cardId: string, findingId: string, declined: boolean, answer: string) => ActionReply;
  readonly closeCard: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, cardId: string, result: string) => { readonly status: "done" | "already_done" | "not_found"; readonly message: string; readonly result?: string };
  readonly cancelCard: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, cardId: string, reason: string, cancelExclusiveNeeds: boolean) => { readonly status: "canceled" | "already_canceled" | "not_found"; readonly message: string; readonly reason?: string };
  readonly requestMerge: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, cardId: string) => Promise<ActionReply>;
  readonly recordEvidence: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, cardId: string, args: AxiEvidenceInput) => Promise<ActionReply>;
  readonly runSetup: (principal: Extract<AxiPrincipal, { readonly role: "mate" }>, args: AxiSetupInput) => Promise<ActionReply>;
  readonly setWait: (cardId: string, mate: string, input: { reason: string; until?: number; trigger?: string } | null) => Card;
  readonly attachUi: (principal: Extract<AxiPrincipal, { readonly role: "mate" | "worker" }>, payload: { readonly spec?: GenerativeUiSpec; readonly html?: string }) => string;
  readonly workerReport: (principal: Extract<AxiPrincipal, { readonly role: "worker" }>, report: WorkerReport, ui?: { readonly actions?: readonly CardAction[]; readonly spec?: GenerativeUiSpec; readonly html?: string }) => ActionReply;
  readonly dreamerAlert: (principal: Extract<AxiPrincipal, { readonly role: "dreamer" }>, prompt: string) => Promise<string>;
}

export interface AxiResult {
  readonly exitCode: 0 | 1 | 2;
  readonly stdout: string;
}

interface FlagSpec {
  readonly type: "string" | "boolean" | "number" | "list" | "repeat";
  readonly required?: boolean;
  readonly desc: string;
}

type FlagMap = Record<string, FlagSpec>;

interface ParsedArgs {
  readonly positionals: string[];
  readonly flags: Record<string, string | boolean | number | string[]>;
  readonly help: boolean;
}

const ok = (data: Record<string, unknown> | string): AxiResult => ({
  exitCode: 0,
  stdout: `${typeof data === "string" ? data : encodeToon(data)}\n`,
});

const usageErr = (error: string, helpText: string): AxiResult => ({
  exitCode: 2,
  stdout: `${encodeToon({ error })}\n${helpText.trimEnd()}\n`,
});

const cmdErr = (error: string, suggestion?: string): AxiResult => ({
  exitCode: 1,
  stdout: `${encodeToon(suggestion ? { error, help: suggestion } : { error })}\n`,
});

function formatCommandHelp(usage: string, desc: string, flags: FlagMap, examples: readonly string[]): string {
  const lines = [`usage: ${usage}`, `description: ${desc}`];
  const entries = Object.entries(flags);
  if (entries.length) {
    lines.push("flags:");
    for (const [name, spec] of entries) {
      const req = spec.required ? " (required)" : "";
      const kind = spec.type === "boolean" ? "" : spec.type === "list" ? " <val> (repeatable or csv)" : spec.type === "repeat" ? " <val> (repeatable)" : ` <${spec.type}>`;
      lines.push(`  --${name}${kind}${req}  ${spec.desc}`);
    }
  }
  if (examples.length) {
    lines.push("examples:");
    for (const ex of examples) lines.push(`  ${ex}`);
  }
  return lines.join("\n");
}

function parseArgs(
  raw: readonly string[],
  spec: FlagMap,
  helpText: string,
  renamed?: Readonly<Record<string, string>>,
): { readonly ok: true; readonly parsed: ParsedArgs } | { readonly ok: false; readonly res: AxiResult } {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean | number | string[]> = {};
  let afterDoubleDash = false;
  for (let i = 0; i < raw.length; i++) {
    const tok = raw[i]!;
    if (!afterDoubleDash && tok === "--") { afterDoubleDash = true; continue; }
    if (!afterDoubleDash && (tok === "--help" || tok === "-h")) return { ok: true, parsed: { positionals, flags, help: true } };
    if (!afterDoubleDash && tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      const name = (eq >= 0 ? tok.slice(2, eq) : tok.slice(2)).replaceAll("_", "-");
      const def = spec[name];
      if (!def) {
        const hint = renamed?.[name];
        const valid = Object.keys(spec).map((k) => `--${k}`).join(", ");
        const msg = hint
          ? `unknown flag --${name}; use --${hint} instead`
          : `unknown flag --${name} (valid: ${valid || "none"}; --help always allowed)`;
        return { ok: false, res: usageErr(msg, helpText) };
      }
      if (def.type === "boolean") {
        if (eq >= 0) {
          const val = tok.slice(eq + 1).toLowerCase();
          if (val !== "true" && val !== "false") return { ok: false, res: usageErr(`--${name} expects true or false`, helpText) };
          flags[name] = val === "true";
        } else {
          flags[name] = true;
        }
        continue;
      }
      const val = eq >= 0 ? tok.slice(eq + 1) : raw[++i];
      if (val === undefined) return { ok: false, res: usageErr(`--${name} requires a value`, helpText) };
      if (def.type === "number") {
        const n = Number(val);
        if (!Number.isFinite(n)) return { ok: false, res: usageErr(`--${name} must be a number`, helpText) };
        flags[name] = n;
      } else if (def.type === "list" || def.type === "repeat") {
        const prev = (flags[name] as string[] | undefined) ?? [];
        const parts = def.type === "repeat" ? [val] : val.split(",").map((s) => s.trim()).filter(Boolean);
        flags[name] = [...prev, ...parts];
      } else {
        flags[name] = val;
      }
      continue;
    }
    if (!afterDoubleDash && tok.startsWith("-") && tok.length > 1) {
      return { ok: false, res: usageErr(`unknown flag ${tok}`, helpText) };
    }
    positionals.push(tok);
  }
  for (const [name, def] of Object.entries(spec)) {
    if (def.required && flags[name] === undefined) {
      return { ok: false, res: usageErr(`--${name} is required`, helpText) };
    }
  }
  return { ok: true, parsed: { positionals, flags, help: false } };
}

function parseJsonArg<T>(raw: string | undefined, flagName: string, helpText: string): { readonly ok: true; readonly value: T | undefined } | { readonly ok: false; readonly res: AxiResult } {
  if (raw === undefined) return { ok: true, value: undefined };
  try { return { ok: true, value: JSON.parse(raw) as T }; }
  catch { return { ok: false, res: usageErr(`--${flagName} must be valid JSON`, helpText) }; }
}

function parseVisualArg(raw: string | undefined, help: string) {
  const result = parseJsonArg<GenerativeUiSpec>(raw, "spec", help);
  const invalid = result.ok && raw !== undefined ? visualError(result.value) : undefined;
  return invalid ? { ok: false as const, res: usageErr(invalid, help) } : result;
}

function normalizeActions(raw?: ReadonlyArray<{ id?: string; label?: string; style?: string; isDefault?: boolean; declines?: boolean; effect?: string }>): CardAction[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((a) => typeof a?.id === "string" && typeof a?.label === "string").map((a) => ({
    id: a.id!,
    label: a.label!,
    style: a.style === "primary" || a.style === "danger" ? a.style : "secondary",
    isDefault: Boolean(a.isDefault),
    declines: Boolean(a.declines),
    effect: a.effect === "merge" || a.effect === "approve" || a.effect === "decline" || a.effect === "cancel" ? a.effect : "reply",
  }));
}

function truncateText(text: string, limit: number, full: boolean): { readonly text: string; readonly truncated: boolean } {
  if (full || text.length <= limit) return { text, truncated: false };
  return { text: `${text.slice(0, limit)} ... (truncated, ${text.length} chars total)`, truncated: true };
}

function formatVerifySummary(card: Card): string {
  if (!card.verify) return "none";
  return card.verify.verdict ? `${card.verify.status} (${card.verify.verdict.code})` : card.verify.status;
}

function renderCardRow(card: Card, fields: readonly string[]): Record<string, unknown> {
  const all: Record<string, unknown> = {
    id: card.id,
    state: card.state,
    holder: card.holder,
    title: card.title,
    project: card.project ?? "",
    mate: card.mate,
    host: card.host ?? "",
    needs: card.needs.join(","),
    verify: formatVerifySummary(card),
  };
  const out: Record<string, unknown> = {};
  for (const f of fields) if (f in all) out[f] = all[f];
  return out;
}

function renderCardDetailOutput(
  detail: NonNullable<ReturnType<AxiBackend["getCardDetail"]>>,
  full: boolean,
  fullCmd: string,
): Record<string, unknown> {
  const { card, entries, initiative, unblocks } = detail;
  const body = truncateText(card.body, BODY_PREVIEW_CHARS, full);
  const shownEntries = full ? entries : entries.slice(-DEFAULT_ENTRIES_LIMIT);
  let truncated = body.truncated || shownEntries.length < entries.length;
  const formattedEntries = shownEntries.map((e) => {
    const t = truncateText(e.text, ENTRY_PREVIEW_CHARS, full);
    if (t.truncated) truncated = true;
    const report = readReport(e);
    if (report) return { id: e.id, by: e.by, kind: e.kind, text: full ? e.text : formatReportLine(card.id, e.text, report), ...(full ? { report } : {}) };
    const evidence = readEvidence(e);
    return { by: e.by, kind: e.kind, text: t.text, ...(evidence ? { evidence: { ...evidence, files: evidence.files.map((file) => ({ ...file, url: `/api/cards/${card.id}/evidence/${file.id}` })) } } : {}) };
  });
  const out: Record<string, unknown> = {
    card: {
      id: card.id,
      title: card.title,
      state: card.state,
      holder: card.holder,
      project: card.project ?? "none",
      branch: card.branchName ?? "none",
      ...(detail.waitingOnTriggers?.length ? { waiting_on_trigger:detail.waitingOnTriggers.join(", ") } : {}),
      verify: formatVerifySummary(card),
      ...(card.wait ? { wait: card.wait } : {}),
      ...(card.needs.length ? { needs: card.needs.join(", ") } : {}),
      ...(unblocks.length ? { unblocks: unblocks.map((u) => `${u.id} (${u.state})`).join(", ") } : {}),
      ...(initiative ? { initiative: initiative.title } : {}),
      ...(card.snoozeUntil ? { snooze_until: new Date(card.snoozeUntil).toISOString() } : {}),
      ...(card.result ? { result: card.result } : {}),
      entries_count: entries.length,
    },
    body: body.text,
  };
  if (formattedEntries.length) out["entries"] = formattedEntries;
  if (truncated) out["help"] = [`Run \`${fullCmd}\` to see complete body and all ${entries.length} entries`];
  return out;
}

function renderCardsList(
  backend: AxiBackend,
  bin: string,
  args: readonly string[],
  allowCreateHint: boolean,
): AxiResult {
  const flags: FlagMap = {
    holder: { type: "string", desc: "Filter by current holder" },
    mate: { type: "string", desc: "Filter by owning mate" },
    all: { type: "boolean", desc: "Include done and canceled cards" },
    limit: { type: "number", desc: "Max cards to return (default 100)" },
    fields: { type: "string", desc: "Comma-separated fields: id,state,holder,title,project,mate,host,needs,verify" },
  };
  const help = formatCommandHelp(`${bin} cards [flags]`, "List Fleet cards", flags, [
    `${bin} cards`,
    `${bin} cards --holder captain`,
    `${bin} cards --all --limit 50`,
  ]);
  const res = parseArgs(args, flags, help, { status: "all", owner: "holder" });
  if (!res.ok) return res.res;
  if (res.parsed.help) return ok(help);
  const holder = res.parsed.flags["holder"] as string | undefined;
  const mate = res.parsed.flags["mate"] as string | undefined;
  const includeAll = Boolean(res.parsed.flags["all"]);
  const limit = Math.max(1, Math.min(500, Number(res.parsed.flags["limit"] ?? 100) || 100));
  const rawFields = res.parsed.flags["fields"] as string | undefined;
  const fields = rawFields ? rawFields.split(",").map((s) => s.trim()).filter(Boolean) : ["id", "state", "holder", "title"];
  const allMatched = backend.listCards({ holder, mate }).filter((c) => includeAll || (c.state !== "done" && c.state !== "canceled"));
  if (!allMatched.length) {
    const scope = [holder ? `holder=${holder}` : "", mate ? `mate=${mate}` : "", includeAll ? "" : "open"].filter(Boolean).join(", ");
    const out: Record<string, unknown> = { cards: `0 ${scope ? `${scope} ` : ""}cards found` };
    if (allowCreateHint) out["help"] = [`Run \`${bin} dispatch --body "<task>" --project <id>\` to create a card`, `Run \`${bin} cards --all\` to include closed cards`];
    else if (!includeAll) out["help"] = [`Run \`${bin} cards --all\` to include closed cards`];
    return ok(out);
  }
  const shown = allMatched.slice(0, limit);
  const out: Record<string, unknown> = {
    count: shown.length < allMatched.length ? `${shown.length} of ${allMatched.length} total` : `${allMatched.length} total`,
    cards: shown.map((c) => renderCardRow(c, fields)),
  };
  const hints = [`Run \`${bin} card <id>\` to inspect a card`];
  if (shown.length < allMatched.length) hints.push(`Run \`${bin} cards --limit ${allMatched.length}\` to list all ${allMatched.length} cards`);
  out["help"] = hints;
  return ok(out);
}

function parseReportChecks(raw: string): WorkerReport["checks"] | null {
  const checks: NonNullable<WorkerReport["checks"]> = [];
  const re = new RegExp(`(.+?)(?:=(${CHECK_RESULTS.join("|")})(?:\\s+|$)|$)`, "gu");
  for (const line of raw.split(/[;\n]/u)) {
    for (const [, command, suffix] of line.trim().matchAll(re)) {
      const result = CHECK_RESULTS.find((value) => value === suffix) ?? "blocked";
      checks.push({ command: command!.trim(), result });
    }
  }
  return checks.length ? checks : null;
}

async function runWorkerAxi(
  principal: Extract<AxiPrincipal, { readonly role: "worker" }>,
  backend: AxiBackend,
  args: readonly string[],
): Promise<AxiResult> {
  const bin = "fleet-worker";
  const topHelp = [
    `usage: ${bin} [command] [flags]`,
    "description: Interact with your assigned task card",
    "commands:",
    "  skill [name [file]]  List skills or read skill files",
    "  card      View your assigned card and history (default)",
    "  report    Record progress, a tracked wait, or a handoff. Use done with --checks for host-only verification.",
    "  handoff   Alias for report --status done or needs-decision",
    "  ui        Attach visual evidence to your card (or print schema with --guide)",
    "examples:",
    `  ${bin}`,
    `  ${bin} card --full`,
    `  ${bin} handoff --summary "Blocked on missing token" --recommendation "Provide API key"`,
    `  ${bin} ui --guide`,
  ].join("\n");

  const cmd = args[0];
  if (!cmd) {
    const detail = backend.getCardDetail(principal.cardId);
    if (!detail) return cmdErr(`Assigned card ${principal.cardId} not found.`);
    const view = renderCardDetailOutput(detail, false, `${bin} card --full`);
    const existingHelp = Array.isArray(view["help"]) ? (view["help"] as string[]) : [];
    return ok({
      bin: `~/.fleet-v4/shims/worker/${bin}`,
      description: "Interact with your assigned task card",
      ...view,
      help: [
        ...existingHelp,
        `Use \`${bin} report --status blocked --summary "<what happened>" --needs "<next action>"\` if implementation cannot proceed. Host-only verification belongs in \`report --status done --checks\`.`,
        `Run \`${bin} ui --guide\` before attaching structured visual evidence`,
      ],
    });
  }
  if (cmd === "--help" || cmd === "-h" || cmd === "help") return ok(topHelp);
  if (cmd === "--version" || cmd === "-v" || cmd === "-V") return ok(FLEET_AXI_VERSION);

  const rest = args.slice(1);
  if (cmd === "card" || cmd === "view") {
    const flags: FlagMap = { full: { type: "boolean", desc: "Show complete card body and all entries" } };
    const help = formatCommandHelp(`${bin} card [--full]`, "View your assigned task card", flags, [`${bin} card`, `${bin} card --full`]);
    const p = parseArgs(rest, flags, help);
    if (!p.ok) return p.res;
    if (p.parsed.help) return ok(help);
    const detail = backend.getCardDetail(principal.cardId);
    if (!detail) return cmdErr(`Assigned card ${principal.cardId} not found.`);
    return ok(renderCardDetailOutput(detail, Boolean(p.parsed.flags["full"]), `${bin} card --full`));
  }

  if (cmd === "report" || cmd === "handoff") {
    const alias = cmd === "handoff";
    const flags: FlagMap = {
      status: { type: "string", required: !alias, desc: alias ? "done or needs-decision (inferred from decision flags if omitted)" : REPORT_STATUSES.join(", ") },
      summary: { type: "string", required: true, desc: "What happened, in one or two sentences" },
      evidence: { type: "string", desc: "Observed verification or live proof, separate from the summary" },
      commit: { type: "string", desc: "Full SHA of the delivered commit" },
      checks: { type: "string", desc: `List one exact command per check, separated by semicolons or newlines. Use command=result (${CHECK_RESULTS.join(", ")}). List host-only checks as not-runnable-in-sandbox or blocked (a bare command also means blocked), not fail. Example: "bun run lint=pass; bun run e2e=not-runnable-in-sandbox"` },
      needs: { type: "string", desc: "What you need next" },
      pr: { type: "string", desc: "Full GitHub pull request URL" },
      "reply-to": { type: "string", desc: "Entry ID you are responding to" },
      ...(alias ? {
        recommendation: { type: "string", desc: "Recommended path forward" },
        actions: { type: "string", desc: "JSON decision choices [{id,label,style,isDefault,declines,effect}]" },
        spec: { type: "string", desc: "JSON Generative UI spec object with blocks array" },
        html: { type: "string", desc: "Sandboxed HTML/SVG visual evidence" },
      } as const : { until: { type: "string" as const, desc: "ISO 8601 timestamp with timezone, required only for paused (within 24 hours)" } }),
    };
    const help = formatCommandHelp(`${bin} ${cmd} ${alias ? "" : "--status <status> "}--summary "..." [flags]`, "Record a worker report. If only verification needs the host, build and commit the change, run all checks you can, and report done with host-only commands in --checks. Use blocked or needs-decision to stop early only when implementation cannot proceed.", flags, [
      `${bin} ${cmd}${alias ? "" : " --status done"} --summary "Implemented the fix; E2E needs the host" --commit <sha> --checks "bun run lint=pass; bun run e2e=not-runnable-in-sandbox"`,
    ]);
    const p = parseArgs(rest, flags, help);
    if (!p.ok) return p.res;
    if (p.parsed.help) return ok(help);
    if (p.parsed.positionals.length) return usageErr("Unexpected positional arguments.", help);
    const get = (key: string) => p.parsed.flags[key] as string | undefined;
    const actionsParsed = parseJsonArg<ReadonlyArray<Record<string, unknown>>>(get("actions"), "actions", help);
    if (!actionsParsed.ok) return actionsParsed.res;
    const specParsed = parseVisualArg(get("spec"), help);
    if (!specParsed.ok) return specParsed.res;
    const status = get("status") ?? (get("recommendation") || get("needs") || get("actions") ? "needs-decision" : "done");
    if (alias && status !== "done" && status !== "needs-decision") return usageErr("handoff accepts only done or needs-decision.", help);
    const until = get("until");
    if (until !== undefined && !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/u.test(until)) {
      return usageErr("--until must be an ISO 8601 timestamp with a timezone.", help);
    }
    const rawChecks = get("checks");
    const checks = rawChecks === undefined ? undefined : parseReportChecks(rawChecks);
    if (checks === null) return usageErr("--checks expects at least one command.", help);
    const parsed = WorkerReportSchema.safeParse({ status, summary: get("summary"), evidence: get("evidence"), commit: get("commit"), checks,
      until: until === undefined ? undefined : Date.parse(until), needs: get("needs") ?? get("recommendation"), pr: get("pr"), replyTo: get("reply-to"),
    });
    if (!parsed.success) return usageErr(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "), help);
    const invalidWait = reportWaitError(parsed.data);
    if (invalidWait) return usageErr(invalidWait, help);
    const res = backend.workerReport(principal, parsed.data, alias ? { actions: normalizeActions(actionsParsed.value as never), spec: specParsed.value, html: get("html") } : undefined);
    if (res.status === "failed") return cmdErr(res.message);
    return ok(alias ? { ...res, status: "handed_off" } : res);
  }

  if (cmd === "ui") {
    const flags: FlagMap = {
      guide: { type: "boolean", desc: "Print the Generative UI component catalog and schema" },
      spec: { type: "string", desc: "JSON Generative UI spec object with blocks array" },
      html: { type: "string", desc: "Sandboxed HTML/SVG payload" },
    };
    const help = formatCommandHelp(`${bin} ui [--guide | --spec '<json>' | --html '<html>']`, "Attach visual evidence to your card", flags, [
      `${bin} ui --guide`,
      `${bin} ui --spec '{"blocks":[{"type":"metrics","items":[{"label":"Tests","value":"12 passed"}]}]}'`,
    ]);
    const p = parseArgs(rest, flags, help);
    if (!p.ok) return p.res;
    if (p.parsed.help) return ok(help);
    if (p.parsed.flags["guide"]) return ok(readFileSync(UI_GUIDE_PATH, "utf8").trimEnd());
    const rawSpec = p.parsed.flags["spec"] as string | undefined;
    const html = p.parsed.flags["html"] as string | undefined;
    if (!rawSpec && !html) return usageErr("Provide --guide, --spec, or --html", help);
    const specParsed = parseVisualArg(rawSpec, help);
    if (!specParsed.ok) return specParsed.res;
    const msg = backend.attachUi(principal, { spec: specParsed.value, html });
    return ok({ status: "attached", card: principal.cardId, message: msg });
  }

  return usageErr(`unknown command '${cmd}' (valid: card, report, handoff, ui)`, topHelp);
}

async function runDreamerAxi(
  principal: Extract<AxiPrincipal, { readonly role: "dreamer" }>,
  backend: AxiBackend,
  args: readonly string[],
): Promise<AxiResult> {
  const bin = "fleet-dreamer";
  const topHelp = [
    `usage: ${bin} [command] [flags]`,
    "description: Read-only Fleet inspection and First Mate alerting",
    "commands:",
    "  cards     List Fleet cards",
    "  card <id> Inspect a card's details and entries",
    "  status    Inspect live Fleet health, machines, projects, and issues",
    "  alert     Send one prioritized research alert to First Mate",
    "examples:",
    `  ${bin}`,
    `  ${bin} cards`,
    `  ${bin} card c-12`,
    `  ${bin} alert --prompt "2026-12-08 09:00:00 UTC\\nP1: ..."`,
  ].join("\n");

  const cmd = args[0];
  if (!cmd) {
    const pulse = backend.getPulse();
    const open = backend.listCards().filter((c) => c.state !== "done" && c.state !== "canceled");
    return ok({
      bin: `~/.fleet-v4/shims/dreamer/${bin}`,
      description: "Read-only Fleet inspection and First Mate alerting",
      pulse,
      count: `${Math.min(open.length, 20)} of ${open.length} open`,
      ...(open.length ? { cards: open.slice(0, 20).map((c) => renderCardRow(c, ["id", "state", "holder", "title"])) } : { cards: "0 open cards" }),
      help: [
        `Run \`${bin} card <id>\` to inspect a card`,
        `Run \`${bin} status\` to inspect machines, projects, and issues`,
        `Run \`${bin} alert --prompt "<findings>"\` only if genuinely worth waking First Mate`,
      ],
    });
  }
  if (cmd === "--help" || cmd === "-h" || cmd === "help") return ok(topHelp);
  if (cmd === "--version" || cmd === "-v" || cmd === "-V") return ok(FLEET_AXI_VERSION);

  const rest = args.slice(1);
  if (cmd === "cards") return renderCardsList(backend, bin, rest, false);

  if (cmd === "card" || cmd === "view") {
    const flags: FlagMap = { full: { type: "boolean", desc: "Show complete card body and all entries" } };
    const help = formatCommandHelp(`${bin} card <id> [--full]`, "Read a card's details and entries", flags, [`${bin} card c-1`, `${bin} card c-1 --full`]);
    const p = parseArgs(rest, flags, help);
    if (!p.ok) return p.res;
    if (p.parsed.help) return ok(help);
    const id = p.parsed.positionals[0];
    if (!id) return usageErr("card id is required", help);
    const detail = backend.getCardDetail(id);
    if (!detail) return cmdErr(`Card ${id} not found.`, `Run \`${bin} cards --all\` to list cards`);
    return ok(renderCardDetailOutput(detail, Boolean(p.parsed.flags["full"]), `${bin} card ${id} --full`));
  }

  if (cmd === "status") {
    const flags: FlagMap = { probe: { type: "boolean", desc: "Live-probe remote SSH machines" } };
    const help = formatCommandHelp(`${bin} status [--probe]`, "Inspect live Fleet health and setup", flags, [`${bin} status`, `${bin} status --probe`]);
    const p = parseArgs(rest, flags, help);
    if (!p.ok) return p.res;
    if (p.parsed.help) return ok(help);
    return ok(await backend.getStatus(Boolean(p.parsed.flags["probe"])));
  }

  if (cmd === "alert") {
    const flags: FlagMap = { prompt: { type: "string", required: true, desc: "Prioritized research findings starting with UTC timestamp" } };
    const help = formatCommandHelp(`${bin} alert --prompt "..."`, "Send at most one prioritized alert to First Mate", flags, [
      `${bin} alert --prompt "2026-12-08 12:00:00 UTC\\nP1: ..."`,
    ]);
    const p = parseArgs(rest, flags, help);
    if (!p.ok) return p.res;
    if (p.parsed.help) return ok(help);
    const msg = await backend.dreamerAlert(principal, p.parsed.flags["prompt"] as string);
    return ok({ status: "ok", message: msg });
  }

  return usageErr(`unknown command '${cmd}' (valid: cards, card, status, alert)`, topHelp);
}

async function runMateAxi(
  principal: Extract<AxiPrincipal, { readonly role: "mate" }>,
  backend: AxiBackend,
  args: readonly string[],
): Promise<AxiResult> {
  const bin = "fleet";
  const topHelp = [
    `usage: ${bin} [command] [flags]`,
    "description: Operate Fleet cards, projects, machines, and lanes",
    "commands:",
    "  cards              List cards",
    "  card <id>          Inspect a card's details, entries, and verification",
    "  trigger            Manage your watches and automations",
    "  dispatch           Create a flat card and dispatch a worker or child lane",
    "  initiative <id>    Assign an initiative ID or none (manual override)",
    "  wait <id>          Declare or clear an external wait (default backstop: 4h)",
    "  needs <id>         Add prerequisite card IDs to an open card",
    "  return             Return a held card to its owning mate with guidance",
    "  escalate           Pass a held card to your parent mate",
    "  emit               Surface a decision or proof card to the captain",
    "  review <id>        Settle a pending review question without asking the captain",
    "  evidence <id>      Attach host verification evidence at the card's current head",
    "  merge <id>         Run verification and merge gate for a card branch",
    "  close <id>         Mark a finished card done",
    "  cancel <id>        Cancel an obsolete card",
    "  queue [project]    Show approved landings in order (queue --help for controls)",
    "  models             Show routing and health (read-only)",
    "  accounts           List model accounts (read-only)",
    "  status             Inspect live Fleet health, machines, projects, and issues",
    "  skill [name [file]]  List available skills or read a procedure",
    "  setup <action>     Configure machines, projects, lanes, or charters",
    "  ui                 Attach Generative UI to this turn (or print schema with --guide)",
    "examples:",
    `  ${bin}`,
    `  ${bin} cards`,
    `  ${bin} dispatch --project fleet-v4 --title "Fix diff retry" --body "..."`,
    `  ${bin} setup scan-machines`,
  ].join("\n");

  const cmd = args[0];
  if (!cmd) {
    const pulse = backend.getPulse();
    const open = backend.listCards().filter((c) => c.state !== "done" && c.state !== "canceled");
    return ok({
      bin: `~/.fleet-v4/shims/mate/${bin}`,
      description: "Operate Fleet cards, projects, machines, and lanes",
      pulse,
      count: `${Math.min(open.length, 20)} of ${open.length} open`,
      ...(open.length ? { cards: open.slice(0, 20).map((c) => renderCardRow(c, ["id", "state", "holder", "title"])) } : { cards: "0 open cards" }),
      help: [
        `Run \`${bin} card <id>\` to inspect a card`,
        `Run \`${bin} dispatch --project <id> --body "<task>"\` to start work`,
        `Run \`${bin} status\` to inspect machines, projects, and issues`,
      ],
    });
  }
  if (cmd === "--help" || cmd === "-h" || cmd === "help") return ok(topHelp);
  if (cmd === "--version" || cmd === "-v" || cmd === "-V") return ok(FLEET_AXI_VERSION);

  const rest = args.slice(1);
  if (cmd === "queue") {
    const help = "usage: fleet queue [project] | fleet queue <up|down|yield> <project> <id>";
    if (rest[0] === "--help" || rest[0] === "-h") return ok(help);
    const [op, project, id] = rest;
    if (rest.length > 1 && (op === "up" || op === "down" || op === "yield")) {
      if (!project || !id || rest.length !== 3) return usageErr("Project and queue item ID are required", help);
      if (!backend.manageQueue(principal.mateId, project, id, op)) {
        return { exitCode: 1, stdout: `${encodeToon({ error: "Queue move not allowed, queue changed, or landing in progress." })}\n` };
      }
      return ok({ queue: backend.listQueue(project) });
    }
    if (rest.length > 1) return usageErr("Expected a project or queue action", help);
    return ok({ queue: backend.listQueue(op) });
  }
  if (cmd === "cards") return renderCardsList(backend, bin, rest, true);

  if (cmd === "card" || cmd === "view") {
    const flags: FlagMap = { full: { type: "boolean", desc: "Show complete card body and all entries" } };
    const help = formatCommandHelp(`${bin} card <id> [--full]`, "Read a card's details, entries, and verification status", flags, [`${bin} card c-1`, `${bin} card c-1 --full`]);
    const p = parseArgs(rest, flags, help);
    if (!p.ok) return p.res;
    if (p.parsed.help) return ok(help);
    const id = p.parsed.positionals[0];
    if (!id) return usageErr("card id is required", help);
    const detail = backend.getCardDetail(id);
    if (!detail) return cmdErr(`Card ${id} not found.`, `Run \`${bin} cards --all\` to list cards`);
    return ok(renderCardDetailOutput(detail, Boolean(p.parsed.flags["full"]), `${bin} card ${id} --full`));
  }

  if (cmd === "trigger") {
    const flags:FlagMap = Object.fromEntries(["when","every","note","timezone","machine","until","mode","do","project","body","rigor"].map(k=>[k,{type:"string",desc:k}]));
    const spec:FlagMap={...flags,"timeout-ms":{type:"number",desc:"Check timeout (100–300000 ms)"},repeat:{type:"boolean",desc:"Repeat after firing"},link:{type:"list",desc:"Waiting cards"},"max-fires":{type:"number",desc:"Fire limit"}};
    const help=formatCommandHelp("fleet trigger add|ls|show|pause|resume|rm [id]", "Manage owned triggers",spec,["fleet trigger add --when 'check:test -f ~/ready' --every 1m --note Ready"]);
    const p=parseArgs(rest.slice(1),spec,help); if(!p.ok) return p.res; if(p.parsed.help||rest[0]==="--help") return ok(help);
    const {["max-fires"]:max,["timeout-ms"]:timeout,...input}=p.parsed.flags;
    if(timeout!==undefined) input['timeoutMs']=timeout;
    try { return ok(backend.trigger(principal.mateId,rest[0]??"ls",p.parsed.positionals[0]??"",max===undefined?input:{...input,maxFires:max})); } catch(e) { return usageErr(String(e),help); }
  }
  if (cmd === "models") {
    const help = formatCommandHelp(`${bin} models`, "Show current routing and health (read-only)", {}, []);
    if (rest[0] === "--help") return ok(help);
    if (rest.length || !backend.getModels) return usageErr("Read-only command", help);
    return ok(await backend.getModels());
  }
  if (cmd === "accounts") {
    const help = formatCommandHelp(`${bin} accounts [list|status]`, "List account status (read-only)", {}, [`${bin} accounts`]);
    if (args[1] === "--help") return ok(help);
    if (args.length > 2 || (args[1] && !["list", "status"].includes(args[1]))) return usageErr("Read-only command", help);
    return ok({ accounts: await backend.getAccounts() });
  }
  if (cmd === "evidence") {
    const flags: FlagMap = {
      summary: { type: "string", required: true, desc: "What you tested, expected, and observed" },
      file: { type: "repeat", desc: "Absolute daemon-local path to UTF-8 text or a pre-redacted PNG/JPEG" },
      command: { type: "string", desc: "Command that produced the evidence (recorded, not executed)" },
      result: { type: "string", desc: "Host check result: pass or fail (requires --command)" },
      host: { type: "string", desc: "Machine where the proof ran (defaults to the Fleet daemon host)" },
      kind: { type: "string", desc: "live-proof (default), checks, or screenshots" },
    };
    const help = formatCommandHelp(`${bin} evidence <id> --summary "..." [flags]`, "Attach evidence at the card's current commit; retry with fleet merge <id>", flags, []);
    const p = parseArgs(rest, flags, help);
    if (!p.ok) return p.res;
    if (p.parsed.help) return ok(help);
    const [id] = p.parsed.positionals;
    const f = p.parsed.flags;
    const summary = (f["summary"] as string).trim();
    if (!id || p.parsed.positionals.length !== 1 || !summary) return usageErr("A card id and nonempty --summary are required", help);
    const kind = EVIDENCE_KINDS.find((k) => k === (f["kind"] ?? "live-proof"));
    if (!kind) return usageErr("Invalid evidence kind", help);
    const result = f["result"];
    const command = (f["command"] as string | undefined)?.trim() || undefined;
    if (result !== undefined && (result !== "pass" && result !== "fail" || !command)) return usageErr("--result must be pass or fail and requires --command", help);
    const reply = await backend.recordEvidence(principal, id, { kind, summary, files: (f["file"] as string[] | undefined) ?? [], command, result, host: f["host"] as string | undefined });
    return reply.status === "failed" ? cmdErr(reply.message) : ok(reply);
  }

  if (cmd === "dispatch") {
    const flags: FlagMap = {
      body: { type: "string", required: true, desc: "Task specification for the worker or lane" },
      title: { type: "string", desc: "Short card title" },
      rigor: { type: "string", desc: "Captain-requested quick, standard, or careful" },
      project: { type: "string", desc: "Configured project id for an isolated worker" },
      mate: { type: "string", desc: "Target lane id (defaults to current mate)" },
      "branch-from": { type: "string", desc: "Card id whose branch this worker should branch from" },
      needs: { type: "list", desc: "Prerequisite card ids (comma-separated or repeatable)" },
    };
    const help = formatCommandHelp(`${bin} dispatch --body "..." [flags]`, "Create a flat card and dispatch a worker or lane", flags, [
      `${bin} dispatch --project myapp --title "Fix auth" --body "Repair token refresh and run tests."`,
      `${bin} dispatch --project myapp --needs c-1,c-2 --body "Wire new endpoint."`,
    ]);
    const p = parseArgs(rest, flags, help, { repo: "project", lane: "mate", need: "needs" });
    if (!p.ok) return p.res;
    if (p.parsed.help) return ok(help);
    const rigor = p.parsed.flags["rigor"];
    if (rigor !== undefined && rigor !== "standard" && rigor !== "quick" && rigor !== "careful") return usageErr("Invalid rigor", help);
    const reply = await backend.dispatchCard(principal, {
      body: p.parsed.flags["body"] as string,
      title: p.parsed.flags["title"] as string | undefined,
      rigor,
      project: p.parsed.flags["project"] as string | undefined,
      mate: p.parsed.flags["mate"] as string | undefined,
      branchFrom: p.parsed.flags["branch-from"] as string | undefined,
      needs: p.parsed.flags["needs"] as string[] | undefined,
    });
    if (reply.status === "failed") return cmdErr(reply.message, `Run \`${bin} status\` to list configured projects`);
    return ok(reply);
  }

  if (cmd === "initiative") {
    const help = formatCommandHelp(`${bin} initiative <card_id> <initiative_id|none>`, "Manually set or clear the initiative", {}, []);
    const p = parseArgs(rest, {}, help);
    if (!p.ok) return p.res;
    if (p.parsed.help) return ok(help);
    const [cardId, initiativeId] = p.parsed.positionals;
    if (!cardId || !initiativeId) return usageErr("card and initiative are required", help);
    try {
      const card = backend.assignInitiative(cardId, initiativeId === "none" ? null : initiativeId);
      return card ? ok({ card: card.id, initiative: card.initiativeId ?? "none" }) : cmdErr("Card not found");
    } catch (err) { return cmdErr(String(err)); }
  }

  if (cmd === "wait") {
    const flags: FlagMap = { on: { type: "string", desc: "Reason for waiting" }, until: { type: "string", desc: "Duration (s/m/h/d) or ISO timestamp; defaults to 4h" }, trigger: { type: "string", desc: "Linked trigger ID" }, clear: { type: "boolean", desc: "Clear the wait" } };
    const help = formatCommandHelp(`${bin} wait <card> --on <reason> [--until <duration|time>] [--trigger <id>] | --clear`, "Pause stale reminders", flags, []);
    const parsed = parseArgs(rest, flags, help);
    if (!parsed.ok) return parsed.res;
    const { positionals, flags: f } = parsed.parsed;
    if (parsed.parsed.help) return ok(help);
    const id = positionals[0];
    if (!id || positionals.length !== 1) return usageErr("Expected one card ID", help);
    const reason = (f["on"] as string | undefined)?.trim();
    if (f["clear"] ? Object.keys(f).length !== 1 : !reason) return usageErr("Specify --on or --clear", help);
    let until: number | undefined;
    if (f["until"] !== undefined) {
      const value = String(f["until"]);
      const duration = /^(\d+(?:\.\d+)?)([smhd])$/u.exec(value);
      until = duration ? Date.now() + Number(duration[1]) * ({ s: 1000, m: 60000, h: 3600000, d: 86400000 }[duration[2]!]!) : Date.parse(value);
      if (!Number.isFinite(until) || until <= Date.now()) return usageErr("Expected a future deadline", help);
    }
    try {
      const card = backend.setWait(id, principal.mateId, reason ? { reason, until, trigger: f["trigger"] as string | undefined } : null);
      return ok({ card: id, wait: card.wait ?? "cleared" });
    } catch (err) { return cmdErr(String(err)); }
  }

  if (cmd === "needs") {
    const flags: FlagMap = { add: { type: "list", required: true, desc: "Prerequisite card ids (comma-separated or repeatable)" } };
    const help = formatCommandHelp(`${bin} needs <card_id> --add <id1,id2>`, "Attach prerequisite cards to an open card", flags, [`${bin} needs c-5 --add c-3,c-4`]);
    const p = parseArgs(rest, flags, help);
    if (!p.ok) return p.res;
    if (p.parsed.help) return ok(help);
    const id = p.parsed.positionals[0];
    if (!id) return usageErr("card id is required", help);
    const reply = backend.addNeeds(id, p.parsed.flags["add"] as string[]);
    return reply.status === "failed" ? cmdErr(reply.message) : ok(reply);
  }

  if (cmd === "escalate" || cmd === "return") {
    const returning = cmd === "return";
    const flags: FlagMap = { summary: { type: "string", required: returning, desc: "Decision and context for the receiving mate" } };
    const help = formatCommandHelp(`${bin} ${cmd} <card_id> ${returning ? '--summary "..."' : '[--summary "..."]'}`, returning ? "Return your resolution to the owning mate" : "Pass your hold one level up", flags, []);
    const p = parseArgs(rest, flags, help);
    if (!p.ok) return p.res;
    if (p.parsed.help) return ok(help);
    const [id] = p.parsed.positionals;
    if (!id || p.parsed.positionals.length !== 1) return usageErr("Expected one card ID", help);
    try {
      const card = backend.routeHold(id, principal.mateId, cmd, p.parsed.flags["summary"] as string | undefined);
      return ok({ status: returning ? "returned" : "escalated", card: id, holder: card.holder });
    } catch (error) { return cmdErr(String(error)); }
  }

  if (cmd === "emit" || cmd === "decide") {
    const flags: FlagMap = {
      title: { type: "string", required: true, desc: "Short decision or milestone title" },
      summary: { type: "string", required: true, desc: "Concise summary for the recipient" },
      card: { type: "string", desc: "Existing card id to update" },
      "review-finding": { type: "string", desc: "One pending review finding ID on the builder's --card" },
      project: { type: "string", desc: "Project id for the decision (inferred if omitted)" },
      initiative: { type: "string", desc: "Initiative id for a standalone decision" },
      recommendation: { type: "string", desc: "Recommended option" },
      consequences: { type: "string", desc: "Impact or risk" },
      actions: { type: "string", desc: "JSON array of 2-3 choices [{id,label,style,isDefault,declines,effect}]" },
      spec: { type: "string", desc: "JSON Generative UI spec object with blocks array" },
      html: { type: "string", desc: "Sandboxed HTML/SVG payload" },
      "force-ask": { type: "boolean", desc: "Bypass repeat-decision gate when facts materially changed" },
    };
    const help = formatCommandHelp(`${bin} emit --title "..." --summary "..." [flags]`, "Surface a decision or proof card to your parent", flags, [
      `${bin} emit --title "Deploy migration" --summary "Ready to apply" --actions '[{"id":"go","label":"Apply","style":"primary","isDefault":true}]'`,
    ]);
    const p = parseArgs(rest, flags, help, { "card-id": "card" });
    if (!p.ok) return p.res;
    if (p.parsed.help) return ok(help);
    const actionsParsed = parseJsonArg<ReadonlyArray<Record<string, unknown>>>(p.parsed.flags["actions"] as string | undefined, "actions", help);
    if (!actionsParsed.ok) return actionsParsed.res;
    const specParsed = parseVisualArg(p.parsed.flags["spec"] as string | undefined, help);
    if (!specParsed.ok) return specParsed.res;
    const reply = await backend.emitCard(principal, {
      cardId: p.parsed.flags["card"] as string | undefined,
      project: p.parsed.flags["project"] as string | undefined,
      initiativeId: p.parsed.flags["initiative"] as string | undefined,
      title: p.parsed.flags["title"] as string,
      summary: p.parsed.flags["summary"] as string,
      recommendation: p.parsed.flags["recommendation"] as string | undefined,
      consequences: p.parsed.flags["consequences"] as string | undefined,
      actions: actionsParsed.value ? normalizeActions(actionsParsed.value as never) : undefined,
      spec: specParsed.value,
      html: p.parsed.flags["html"] as string | undefined,
      forceAsk: Boolean(p.parsed.flags["force-ask"]),
      reviewFindingId: p.parsed.flags["review-finding"] as string | undefined,
    });
    return ok(reply);
  }

  if (cmd === "review") {
    const flags: FlagMap = {
      finding: { type: "string", required: true, desc: "Pending finding ID" },
      fix: { type: "string", desc: "Builder directive based on the captain's existing guidance" },
      decline: { type: "string", desc: "Reason to keep the behavior as built" },
    };
    const help = formatCommandHelp(`${bin} review <card_id> --finding <id> (--fix <directive> | --decline <reason>)`, "Record the mate's resolution of a review question", flags, []);
    const p = parseArgs(rest, flags, help);
    if (!p.ok) return p.res;
    if (p.parsed.help) return ok(help);
    const id = p.parsed.positionals[0];
    const fix = (p.parsed.flags["fix"] as string | undefined)?.trim();
    const decline = (p.parsed.flags["decline"] as string | undefined)?.trim();
    if (!id || Number(Boolean(fix)) + Number(Boolean(decline)) !== 1) return usageErr("Provide a card ID and exactly one of --fix or --decline", help);
    const reply = backend.settleReview(principal, id, p.parsed.flags["finding"] as string, Boolean(decline), decline || fix!);
    return reply.status === "failed" ? cmdErr(reply.message) : ok(reply);
  }

  if (cmd === "merge") {
    const help = formatCommandHelp(`${bin} merge <card_id>`, "Run verification and merge gate for a card branch", {}, [`${bin} merge c-12`]);
    const p = parseArgs(rest, {}, help);
    if (!p.ok) return p.res;
    if (p.parsed.help) return ok(help);
    const id = p.parsed.positionals[0];
    if (!id) return usageErr("card id is required", help);
    return ok({ ...await backend.requestMerge(principal, id), card: id });
  }

  if (cmd === "close") {
    const flags: FlagMap = { result: { type: "string", required: true, desc: "Concise final result" } };
    const help = formatCommandHelp(`${bin} close <card_id> --result "..."`, "Mark a finished card done", flags, [`${bin} close c-12 --result "Landed and verified."`]);
    const p = parseArgs(rest, flags, help);
    if (!p.ok) return p.res;
    if (p.parsed.help) return ok(help);
    const id = p.parsed.positionals[0];
    if (!id) return usageErr("card id is required", help);
    const r = backend.closeCard(principal, id, p.parsed.flags["result"] as string);
    if (r.status === "not_found") return cmdErr(r.message, `Run \`${bin} cards --all\` to list cards`);
    return ok({ ...r, card: id });
  }

  if (cmd === "cancel") {
    const flags: FlagMap = {
      reason: { type: "string", required: true, desc: "Why this card is canceled" },
      "cancel-exclusive-needs": { type: "boolean", desc: "Also cancel unmet prerequisites used only by this card" },
    };
    const help = formatCommandHelp(`${bin} cancel <card_id> --reason "..."`, "Cancel an obsolete card", flags, [`${bin} cancel c-12 --reason "Superseded by c-14"`]);
    const p = parseArgs(rest, flags, help);
    if (!p.ok) return p.res;
    if (p.parsed.help) return ok(help);
    const id = p.parsed.positionals[0];
    if (!id) return usageErr("card id is required", help);
    const r = backend.cancelCard(principal, id, p.parsed.flags["reason"] as string, Boolean(p.parsed.flags["cancel-exclusive-needs"]));
    if (r.status === "not_found") return cmdErr(r.message, `Run \`${bin} cards --all\` to list cards`);
    return ok({ ...r, card: id });
  }

  if (cmd === "status") {
    const flags: FlagMap = { probe: { type: "boolean", desc: "Live-probe remote SSH machines" } };
    const help = formatCommandHelp(`${bin} status [--probe]`, "Inspect live Fleet health, machines, projects, and issues", flags, [`${bin} status`, `${bin} status --probe`]);
    const p = parseArgs(rest, flags, help, { "probe-machines": "probe" });
    if (!p.ok) return p.res;
    if (p.parsed.help) return ok(help);
    return ok(await backend.getStatus(Boolean(p.parsed.flags["probe"])));
  }

  if (cmd === "ui") {
    const flags: FlagMap = {
      guide: { type: "boolean", desc: "Print the Generative UI component catalog and schema" },
      spec: { type: "string", desc: "JSON Generative UI spec object with blocks array" },
    };
    const help = formatCommandHelp(`${bin} ui [--guide | --spec '<json>']`, "Insert a native visual into this chat turn", flags, [
      `${bin} ui --guide`,
      `${bin} ui --spec '{"blocks":[{"type":"metrics","items":[{"label":"Cards","value":"3"}]}]}'`,
    ]);
    const p = parseArgs(rest, flags, help);
    if (!p.ok) return p.res;
    if (p.parsed.help) return ok(help);
    if (p.parsed.flags["guide"]) return ok(readFileSync(UI_GUIDE_PATH, "utf8").trimEnd());
    const rawSpec = p.parsed.flags["spec"] as string | undefined;
    if (!rawSpec) return usageErr("Provide --guide or --spec", help);
    const specParsed = parseVisualArg(rawSpec, help);
    if (!specParsed.ok) return specParsed.res;
    const msg = backend.attachUi(principal, { spec: specParsed.value });
    return ok({ status: "attached", message: msg });
  }

  if (cmd === "setup") {
    const setupHelp = [
      `usage: ${bin} setup <action> [flags]`,
      "description: Configure machines, projects, lanes, or charters",
      "actions:",
      "  scan-machines   Discover SSH and Tailscale machines",
      "  scan-repos      Scan a machine for git repositories",
      "  add-machine     Add and bootstrap an SSH machine",
      "  remove-machine  Remove a configured machine",
      "  add-repo        Clone and register a project",
      "  update-repo     Update project settings (security weakening requests approval)",
      "  remove-repo     Remove a project",
      "  add-lane        Add or update a lane",
      "  remove-lane     Remove a lane",
      "  update-charter  Update a mate charter",
      "examples:",
      `  ${bin} setup scan-machines`,
      `  ${bin} setup add-repo --source ~/code/my-app --merge-policy ask_on_breaking`,
    ].join("\n");
    const rawAction = rest[0];
    if (!rawAction || rawAction === "--help" || rawAction === "-h") return ok(setupHelp);
    const action = rawAction.replaceAll("-", "_");
    const actionSpecs: Record<string, { readonly desc: string; readonly flags: FlagMap; readonly examples: readonly string[] }> = {
      scan_machines: { desc: "Discover SSH and Tailscale machines", flags: {}, examples: [`${bin} setup scan-machines`] },
      scan_repos: { desc: "Scan a machine for git repositories", flags: { "host-id": { type: "string", desc: "Machine id" }, "search-path": { type: "string", desc: "Directory to scan" } }, examples: [`${bin} setup scan-repos --host-id build-box`] },
      add_machine: { desc: "Add and bootstrap an SSH machine", flags: { "ssh-target": { type: "string", required: true, desc: "SSH host or user@host" }, id: { type: "string", desc: "Machine id" }, name: { type: "string", desc: "Display label" }, "max-concurrent-workers": { type: "number", desc: "Concurrent worker cap" } }, examples: [`${bin} setup add-machine --ssh-target build-box`] },
      remove_machine: { desc: "Remove a machine", flags: { id: { type: "string", required: true, desc: "Machine id" } }, examples: [`${bin} setup remove-machine --id build-box`] },
      add_repo: {
        desc: "Clone and register a project",
        flags: {
          source: { type: "string", required: true, desc: "Git URL or path" }, id: { type: "string", desc: "Project id" }, name: { type: "string", desc: "Project name" },
          "host-id": { type: "string", desc: "Machine id" }, "base-branch": { type: "string", desc: "Default base branch" },
          "merge-policy": { type: "string", desc: "auto, ask_on_breaking, or ask_always" }, sandbox: { type: "boolean", desc: "Enable worker sandbox" },
          "cow-paths": { type: "list", desc: "Copy-on-write paths" }, "startup-script": { type: "string", desc: "Worktree startup script" },
        },
        examples: [`${bin} setup add-repo --source ~/code/my-app`],
      },
      update_repo: {
        desc: "Update project settings",
        flags: {
          rigor: { type: "string", desc: "quick, standard (default), or careful" },
          "max-review-rounds": { type: "number", desc: "Maximum consecutive reviews with findings (0 disables review)" },
          "review-reviewer-per-round": { type: "string", desc: "same or fresh reviewer session" },
          id: { type: "string", required: true, desc: "Project id" }, name: { type: "string", desc: "Project name" }, "host-id": { type: "string", desc: "Machine id" },
          delivery: { type: "string", desc: "direct or pr" }, "merge-method": { type: "string", desc: "squash, merge, or rebase" },
          "base-branch": { type: "string", desc: "Base branch" }, "merge-policy": { type: "string", desc: "auto, ask_on_breaking, or ask_always" },
          sandbox: { type: "boolean", desc: "Enable worker sandbox" },
          "cow-paths": { type: "list", desc: "Copy-on-write paths" }, "startup-script": { type: "string", desc: "Worktree startup script" },
        },
        examples: [`${bin} setup update-repo --id app --rigor careful`],
      },
      remove_repo: { desc: "Remove a project", flags: { id: { type: "string", required: true, desc: "Project id" } }, examples: [`${bin} setup remove-repo --id app`] },
      add_lane: {
        desc: "Add or update a lane",
        flags: {
          id: { type: "string", desc: "Lane id" }, name: { type: "string", required: true, desc: "Lane name" },
          description: { type: "string", desc: "Lane description" }, "allowed-repos": { type: "list", desc: "Allowed project ids" }, charter: { type: "string", desc: "Lane charter markdown" },
        },
        examples: [`${bin} setup add-lane --id infra --name "Infra" --allowed-repos fleet-v4`],
      },
      remove_lane: { desc: "Remove a lane", flags: { id: { type: "string", required: true, desc: "Lane id" } }, examples: [`${bin} setup remove-lane --id infra`] },
      update_charter: { desc: "Update a mate charter", flags: { id: { type: "string", desc: "Mate id (defaults to current mate)" }, charter: { type: "string", required: true, desc: "Charter markdown" } }, examples: [`${bin} setup update-charter --id firstmate --charter "..."`] },
    };
    const spec = actionSpecs[action];
    if (!spec) return usageErr(`unknown setup action '${rawAction}'`, setupHelp);
    const help = formatCommandHelp(`${bin} setup ${rawAction} [flags]`, spec.desc, spec.flags, spec.examples);
    const p = parseArgs(rest.slice(1), spec.flags, help);
    if (!p.ok) return p.res;
    if (p.parsed.help) return ok(help);
    const f = p.parsed.flags;
    const reply = await backend.runSetup(principal, {
      action,
      id: f["id"] as string | undefined,
      name: f["name"] as string | undefined,
      source: f["source"] as string | undefined,
      sshTarget: f["ssh-target"] as string | undefined,
      hostId: f["host-id"] as string | undefined,
      baseBranch: f["base-branch"] as string | undefined,
      delivery: f.delivery as string | undefined, mergeMethod: f["merge-method"] as string | undefined,
      mergePolicy: f["merge-policy"] as string | undefined,
      rigor: f["rigor"] as string | undefined,
      maxReviewRounds: f["max-review-rounds"] as number | undefined,
      reviewReviewerPerRound: f["review-reviewer-per-round"] as string | undefined,
      sandbox: f["sandbox"] as boolean | undefined,
      cowPaths: f["cow-paths"] as string[] | undefined,
      startupScript: f["startup-script"] as string | undefined,
      description: f["description"] as string | undefined,
      allowedRepos: f["allowed-repos"] as string[] | undefined,
      charter: f["charter"] as string | undefined,
      searchPath: f["search-path"] as string | undefined,
      maxConcurrentWorkers: f["max-concurrent-workers"] as number | undefined,
    });
    return ok({ ...reply, action });
  }

  return usageErr(`unknown command '${cmd}' (valid: cards, card, dispatch, initiative, wait, needs, escalate, return, emit, review, evidence, merge, close, cancel, status, skill, setup, ui)`, topHelp);
}

export async function runAxi(principal: AxiPrincipal, backend: AxiBackend, args: readonly string[]): Promise<AxiResult> {
  if (args[0] === "skill" && principal.role !== "dreamer") {
    const help = "usage: fleet skill [name [file]]";
    if (args.length > 3) return usageErr("too many arguments", help);
    if (args[1] === "--help" || args[1] === "-h") return ok(help);
    const skills = skillsFor(principal.role === "worker" ? "worker" : principal.mateId === "firstmate" ? "firstmate" : "lane", backend.skillSources);
    if (!args[1]) return ok(skills.map(s => `${s.name}: ${s.description}`).join("\n") || "No skills available.");
    const skill = skills.find(s => s.name === args[1]);
    const body = skill && readSkill(skill, args[2]);
    return body === undefined ? cmdErr("Skill or file not available.") : ok(body);
  }
  if (args[0] === "evidence" && principal.role !== "mate") return cmdErr("Only mates and the captain can attach host evidence.");
  if (principal.role === "worker") return runWorkerAxi(principal, backend, args);
  if (principal.role === "dreamer") return runDreamerAxi(principal, backend, args);
  return runMateAxi(principal, backend, args);
}
