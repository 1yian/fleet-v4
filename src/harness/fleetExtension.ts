import { readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { arr, bool, num, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import { defineExtension, defineTool, GenerationTask, hook, section, ToolTask, type Extension } from "@earendil-works/pi-durable";
import type { CardAction, GenerativeUiSpec } from "../board/types.ts";
import { detectBlockedMergeCommand } from "../runner/sandbox.ts";
import type { SecretScrubber } from "../security/secretScrubber.ts";
import type { OptChatArchive } from "./optchat.ts";

const UI_GUIDE_PATH = resolve(import.meta.dirname, "../../prompts/ui-compose.md");

const PI_PREAMBLE =
  "You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.";

const PI_TOOLS_SECTION = [
  "- read: Read file contents",
  "- write: Create or overwrite files",
  "- edit: Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
  "- bash: Execute bash commands (ls, grep, find, etc.)",
  "- codemode: Run JavaScript in a sandbox that composes tool calls",
  "",
  "Additional tools may be available.",
].join("\n");

const PI_RULES_SECTION = [
  "- Use bash for file operations like ls, rg, find",
  "- Use read to examine files instead of cat or sed.",
  "- Use write only for new files or complete rewrites.",
  "- Use edit for targeted changes. Batch changes to one file in a single call.",
  "- Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.",
  "- Be concise in your responses",
  "- Show file paths clearly when working with files",
].join("\n");

export interface ConversationMeta {
  readonly role: "mate" | "worker" | "dreamer"; readonly mateId: string; readonly parentId: string;
  readonly cardId?: string; readonly repoId?: string; readonly baseBranch?: string;
  readonly worktreePath?: string; readonly branchName?: string; readonly charter: string; readonly memorySummary: string;
}

export interface FleetSetupArgs {
  readonly action: string; readonly id?: string; readonly name?: string; readonly source?: string;
  readonly sshTarget?: string; readonly hostId?: string; readonly baseBranch?: string; readonly mergePolicy?: string;
  readonly sandbox?: boolean; readonly verifyCommands?: readonly string[]; readonly cowPaths?: readonly string[];
  readonly startupScript?: string; readonly description?: string; readonly allowedRepos?: readonly string[];
  readonly charter?: string; readonly searchPath?: string; readonly maxConcurrentWorkers?: number;
}

export interface FleetToolCallbacks {
  readonly getMeta: (id: string) => ConversationMeta | undefined;
  readonly getEcosystemSnapshot: () => string;
  readonly onEmitUi: (id: string, payload: { readonly spec?: GenerativeUiSpec; readonly html?: string }) => void;
  readonly onToolStart?: (id: string, info: { readonly id: string; readonly name: string; readonly args: Record<string, unknown> }) => void;
  readonly onToolEnd?: (id: string, info: { readonly id: string; readonly name: string; readonly output: string; readonly isError: boolean }) => void;
  readonly onStatusCheck: (id: string, probeMachines: boolean) => Promise<string>;
  readonly onSetupAction: (id: string, args: FleetSetupArgs) => Promise<string>;
  readonly onDispatchCard: (id: string, args: { readonly title?: string; readonly body: string; readonly project?: string; readonly mate?: string; readonly branchFrom?: string; readonly needs?: readonly string[] }) => Promise<string>;
  readonly onAddNeeds: (id: string, cardId: string, needs: readonly string[]) => Promise<string>;
  readonly onEmitCard: (id: string, args: { readonly cardId?: string; readonly title: string; readonly summary: string; readonly recommendation?: string; readonly consequences?: string; readonly actions?: readonly CardAction[]; readonly spec?: GenerativeUiSpec; readonly html?: string; readonly holder?: string; readonly forceAsk?: boolean }) => Promise<string>;
  readonly onListCards: (id: string, holder?: string) => string;
  readonly onViewCard: (id: string, cardId: string) => string;
  readonly onCloseCard: (id: string, cardId: string, result: string) => Promise<string>;
  readonly onCancelCard: (id: string, cardId: string, reason: string, cancelExclusiveNeeds?: boolean) => Promise<string>;
  readonly onHandoff: (id: string, args: { readonly summary: string; readonly recommendation?: string; readonly actions?: readonly CardAction[]; readonly spec?: GenerativeUiSpec; readonly html?: string }) => Promise<string>;
  readonly onMergeRequest: (id: string, cardId: string) => Promise<string>;
  readonly onNotifyFirstMate?: (id: string, prompt: string) => Promise<string>;
}

const ACTION_ARRAY = arr(
  obj({ id: str(), label: str(), style: opt(str()), isDefault: opt(bool()), declines: opt(bool()), effect: opt(str({ description: "Use merge for an explicit verify-and-land choice; ordinary choices are reply." })) }),
  { description: "2-3 decision choices with one isDefault: true." },
);

const normalizeActions = (raw?: ReadonlyArray<{ id: string; label: string; style?: string; isDefault?: boolean; declines?: boolean; effect?: string }>): CardAction[] =>
  (raw ?? []).map((a) => ({
    id: a.id, label: a.label, style: a.style === "primary" || a.style === "danger" ? a.style : "secondary",
    isDefault: Boolean(a.isDefault), declines: Boolean(a.declines),
    effect: a.effect === "merge" || a.effect === "approve" || a.effect === "decline" || a.effect === "cancel" ? a.effect : "reply",
  }));

const textOut = (text: string, isError?: boolean) => ({ output: [{ type: "text" as const, text }], ...(isError ? { isError: true } : {}) });

const scrubContent = (s: SecretScrubber, c: unknown): unknown =>
  typeof c === "string"
    ? s.scrubText(c)
    : Array.isArray(c)
      ? c.map((x) => (x && typeof x === "object" && (x as { type?: unknown }).type === "text" && typeof (x as { text?: unknown }).text === "string" ? { ...x, text: s.scrubText((x as { text: string }).text) } : x))
      : c;

const isInside = (target: string, root: string): boolean => {
  const rel = relative(resolve(root), resolve(target));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

export function createFleetExtension(opts: {
  readonly fleetHome: string;
  readonly scrubber: SecretScrubber; readonly optchat: OptChatArchive; readonly callbacks: FleetToolCallbacks;
  readonly matePrompt: string; readonly workerPrompt: string; readonly dreamerPrompt: string;
}): Extension {
  const { fleetHome, scrubber, optchat, callbacks } = opts;
  const mateOnly = (k: string, msg: string) => (callbacks.getMeta(k)?.role !== "mate" ? textOut(msg, true) : null);
  const notDreamer = (k: string, msg: string) => (callbacks.getMeta(k)?.role === "dreamer" ? textOut(msg, true) : null);
  const notWorker = (k: string, msg: string) => (callbacks.getMeta(k)?.role === "worker" ? textOut(msg, true) : null);
  const secretDirs = [resolve(fleetHome, "secrets"), resolve(homedir(), ".fleet-secrets"), resolve(homedir(), ".ssh"), resolve(homedir(), ".aws"), resolve(homedir(), ".gnupg")];

  const tools = [
    defineTool({
      name: "fleet_status",
      description: "Mates and Dreamer: inspect live Fleet health, machines, projects, lanes, model accounts, and active setup issues.",
      parameters: obj({ probe_machines: opt(bool({ description: "Set true to live-probe remote SSH machines." })) }),
      replay: "safe",
      execute: async (a, api) => notWorker(String(api.conversationId), "Workers cannot run fleet_status.") ?? textOut(scrubber.scrubText(await callbacks.onStatusCheck(String(api.conversationId), Boolean(a.probe_machines)))),
    }),
    defineTool({
      name: "fleet_setup",
      description: "Mates only: configure Fleet cleanly without editing YAML. Supports scan_machines, scan_repos, add_machine, remove_machine, add_repo, update_repo, remove_repo, add_lane, remove_lane, update_charter.",
      parameters: obj({
        action: str({ description: "One of: scan_machines, scan_repos, add_machine, remove_machine, add_repo, update_repo, remove_repo, add_lane, remove_lane, update_charter." }),
        id: opt(str()), name: opt(str()), source: opt(str()), ssh_target: opt(str()), host_id: opt(str()), base_branch: opt(str()),
        merge_policy: opt(str({ description: "auto, ask_on_breaking, or ask_always." })), sandbox: opt(bool()),
        verify_commands: opt(arr(str())), cow_paths: opt(arr(str())), startup_script: opt(str()),
        description: opt(str()), allowed_repos: opt(arr(str())), charter: opt(str()), search_path: opt(str()), max_concurrent_workers: opt(num()),
      }),
      execute: async (a, api) => {
        const k = String(api.conversationId);
        return mateOnly(k, "Only Mates can modify Fleet setup.") ?? textOut(scrubber.scrubText(await callbacks.onSetupAction(k, {
          action: a.action, id: a.id, name: a.name, source: a.source, sshTarget: a.ssh_target, hostId: a.host_id,
          baseBranch: a.base_branch, mergePolicy: a.merge_policy, sandbox: a.sandbox, verifyCommands: a.verify_commands,
          cowPaths: a.cow_paths, startupScript: a.startup_script, description: a.description, allowedRepos: a.allowed_repos,
          charter: a.charter, searchPath: a.search_path, maxConcurrentWorkers: a.max_concurrent_workers,
        })));
      },
    }),
    defineTool({
      name: "zoom",
      description: "Open folded OptChat episodic history by record id and block size n (n=1 reads the full record).",
      parameters: obj({ id: num(), n: opt(num()) }),
      replay: "safe",
      execute: async (a, api) => {
        const k = String(api.conversationId);
        const m = callbacks.getMeta(k);
        return textOut(scrubber.scrubText(optchat.zoom(m?.role === "mate" ? m.mateId : k, Math.floor(a.id), Math.floor(a.n ?? 1))));
      },
    }),
    defineTool({
      name: "web_fetch",
      description: "Fetch a public HTTP(S) URL and return scrubbed readable text.",
      parameters: obj({ url: str() }),
      replay: "safe",
      execute: async (a) => {
        if (!/^https?:\/\//iu.test(a.url)) return textOut("Only http:// and https:// URLs are allowed.", true);
        const res = await fetch(a.url, { signal: AbortSignal.timeout(15_000) });
        const txt = (await res.text()).replaceAll(/<(?:script|style)[\s\S]*?<\/(?:script|style)>/giu, " ").replaceAll(/<[^>]+>/gu, " ").replaceAll(/\s+/gu, " ").trim().slice(0, 12_000);
        return textOut(scrubber.scrubText(`HTTP ${res.status}\n\n${txt}`));
      },
    }),
    defineTool({
      name: "load_ui_guide",
      description: "Load the Generative UI component catalog and schema on demand before calling emit_ui.",
      parameters: obj({}),
      replay: "safe",
      execute: async () => textOut(readFileSync(UI_GUIDE_PATH, "utf8")),
    }),
    defineTool({
      name: "emit_ui",
      description: "Attach a declarative Generative UI component tree (`spec`) or sandboxed HTML/SVG (`html`) to this chat turn or card.",
      parameters: obj({ spec: opt(unknown()), html: opt(str()) }),
      execute: async (a, api) => {
        const k = String(api.conversationId);
        const denied = notDreamer(k, "Proactive Dreamer is read-only and cannot emit UI.");
        if (denied) return denied;
        let parsedSpec: GenerativeUiSpec | undefined;
        if (a.spec !== undefined && a.spec !== null) {
          let c: unknown = a.spec;
          if (typeof c === "string") { try { c = JSON.parse(c); } catch { return textOut("Invalid emit_ui spec JSON string. Pass a valid JSON object with a blocks array."); } }
          if (!c || typeof c !== "object" || !Array.isArray((c as { blocks?: unknown }).blocks)) return textOut("Invalid emit_ui spec: expected an object with a blocks array.");
          parsedSpec = JSON.parse(scrubber.scrubText(JSON.stringify(c))) as GenerativeUiSpec;
        }
        callbacks.onEmitUi(k, { spec: parsedSpec, html: a.html ? scrubber.scrubText(a.html) : undefined });
        return textOut("Generative UI attached to this turn.");
      },
    }),
    defineTool({
      name: "fleet_dispatch",
      description: "Mates only: create a flat Card and dispatch an isolated Worker (with project) or delegate to a child Lane. Use needs for real prerequisites.",
      parameters: obj({ title: opt(str()), body: str(), project: opt(str()), mate: opt(str()), branch_from: opt(str()), needs: opt(arr(str())) }),
      execute: async (a, api) => {
        const k = String(api.conversationId);
        return mateOnly(k, "Only Mates can create cards. Workers should use fleet_handoff instead.") ?? textOut(await callbacks.onDispatchCard(k, { title: a.title, body: a.body, project: a.project, mate: a.mate, branchFrom: a.branch_from, needs: a.needs }));
      },
    }),
    defineTool({
      name: "fleet_add_needs",
      description: "Mates only: attach prerequisite Card IDs to an existing open Card (cycle-checked; puts queued/held cards into waiting until needs finish).",
      parameters: obj({ card_id: str(), needs: arr(str()) }),
      execute: async (a, api) => mateOnly(String(api.conversationId), "Only Mates can edit card dependencies.") ?? textOut(await callbacks.onAddNeeds(String(api.conversationId), a.card_id, a.needs)),
    }),
    defineTool({
      name: "fleet_emit_card",
      description: "Surface a decision card (2-3 actions, one default) or milestone proof card to the captain or update an existing card.",
      parameters: obj({ card_id: opt(str()), title: str(), summary: str(), recommendation: opt(str()), consequences: opt(str()), actions: opt(ACTION_ARRAY), spec: opt(unknown()), html: opt(str()), force_ask: opt(bool()) }),
      execute: async (a, api) => notDreamer(String(api.conversationId), "Proactive Dreamer cannot contact the captain directly. Use fleet_notify_firstmate instead.") ?? textOut(await callbacks.onEmitCard(String(api.conversationId), {
        cardId: a.card_id, title: a.title, summary: a.summary, recommendation: a.recommendation, consequences: a.consequences,
        actions: normalizeActions(a.actions), spec: a.spec as GenerativeUiSpec | undefined, html: a.html ? scrubber.scrubText(a.html) : undefined, holder: "captain", forceAsk: Boolean(a.force_ask),
      })),
    }),
    defineTool({
      name: "fleet_cards",
      description: "List current Fleet cards, optionally filtered by holder (e.g. captain, firstmate, or lane id).",
      parameters: obj({ holder: opt(str()) }),
      replay: "safe",
      execute: async (a, api) => textOut(callbacks.onListCards(String(api.conversationId), a.holder)),
    }),
    defineTool({
      name: "fleet_card_view",
      description: "Read a Card's full details, entries, and verification status.",
      parameters: obj({ card_id: str() }),
      replay: "safe",
      execute: async (a, api) => textOut(callbacks.onViewCard(String(api.conversationId), a.card_id)),
    }),
    defineTool({
      name: "fleet_close",
      description: "Mates only: mark a finished card done with a concise result.",
      parameters: obj({ card_id: str(), result: str() }),
      execute: async (a, api) => mateOnly(String(api.conversationId), "Only Mates can close cards.") ?? textOut(await callbacks.onCloseCard(String(api.conversationId), a.card_id, a.result)),
    }),
    defineTool({
      name: "fleet_cancel",
      description: "Mates only: cancel an obsolete card (wakes any waiting dependents; optionally cancels exclusive unmet needs).",
      parameters: obj({ card_id: str(), reason: str(), cancel_exclusive_needs: opt(bool()) }),
      execute: async (a, api) => mateOnly(String(api.conversationId), "Only Mates can cancel cards.") ?? textOut(await callbacks.onCancelCard(String(api.conversationId), a.card_id, a.reason, a.cancel_exclusive_needs)),
    }),
    defineTool({
      name: "fleet_handoff",
      description: "Workers only: hand your card back to your Mate with concrete evidence, recommendation, and options.",
      parameters: obj({ summary: str(), recommendation: opt(str()), actions: opt(ACTION_ARRAY), spec: opt(unknown()), html: opt(str()) }),
      execute: async (a, api) => {
        if (callbacks.getMeta(String(api.conversationId))?.role !== "worker") return textOut("Only Workers can call fleet_handoff.", true);
        return {
          ...textOut(await callbacks.onHandoff(String(api.conversationId), { summary: a.summary, recommendation: a.recommendation, actions: normalizeActions(a.actions), spec: a.spec as GenerativeUiSpec | undefined, html: a.html ? scrubber.scrubText(a.html) : undefined })),
          control: { terminate: true },
        };
      },
    }),
    defineTool({
      name: "fleet_merge",
      description: "Request Fleet's verification & merge gate to land a completed card branch according to repo merge_policy.",
      parameters: obj({ card_id: str() }),
      execute: async (a, api) => notDreamer(String(api.conversationId), "Proactive Dreamer is read-only and cannot merge.") ?? textOut(await callbacks.onMergeRequest(String(api.conversationId), a.card_id)),
    }),
    defineTool({
      name: "fleet_notify_firstmate",
      description: "Proactive Dreamer only: send one crisp, prioritized research alert to First Mate when you found something genuinely new, urgent, or helpful. Do not call if nothing warrants waking First Mate.",
      parameters: obj({ prompt: str({ description: "Prioritized findings starting with UTC timestamp, deadlines/consequences, sources, uncertainty, and suggested next steps." }) }),
      execute: async (a, api) => {
        const k = String(api.conversationId);
        if (callbacks.getMeta(k)?.role !== "dreamer" || !callbacks.onNotifyFirstMate) return textOut("Only Proactive Dreamer can call fleet_notify_firstmate.", true);
        return textOut(scrubber.scrubText(await callbacks.onNotifyFirstMate(k, a.prompt)));
      },
    }),
  ];

  const sections = [
    section("preamble", () => PI_PREAMBLE, { tag: false }),
    section("tools", () => PI_TOOLS_SECTION),
    section("rules", () => PI_RULES_SECTION),
    section("cwd", (i) => (callbacks.getMeta(String(i.conversationId))?.worktreePath ?? homedir()).replaceAll("\\", "/")),
    section("fleet-role", (i) => {
      const m = callbacks.getMeta(String(i.conversationId));
      if (!m) return opts.matePrompt;
      if (m.role === "dreamer") return opts.dreamerPrompt;
      return m.role === "worker"
        ? opts.workerPrompt.replaceAll("$FLEET_CARD", m.cardId ?? "").replaceAll("$FLEET_WORKTREE", m.worktreePath ?? "").replaceAll("$FLEET_BRANCH", m.branchName ?? "")
        : opts.matePrompt.replaceAll("$FLEET_MATE", m.mateId).replaceAll("$FLEET_PARENT", m.parentId);
    }),
    section("fleet-ecosystem", (i) => {
      if (callbacks.getMeta(String(i.conversationId))?.role === "worker") return undefined;
      const snap = callbacks.getEcosystemSnapshot().trim();
      return snap ? `Live Fleet Ecosystem:\n${snap}` : undefined;
    }),
    section("charter", (i) => callbacks.getMeta(String(i.conversationId))?.charter.trim() || undefined),
    section("memory-summary", (i) => callbacks.getMeta(String(i.conversationId))?.memorySummary.trim() || undefined),
    section("optchat-archive", (i) => {
      const m = callbacks.getMeta(String(i.conversationId));
      if (m?.role !== "mate") return undefined;
      const view = optchat.renderCompactView(m.mateId);
      return view ? `Folded conversation archive (use zoom(id, n) to inspect):\n${view}` : undefined;
    }),
  ];

  return defineExtension({
    name: "fleet",
    tools,
    sections,
    hooks: [
      hook(ToolTask, {
        beforeTool: (call, api) => {
          const k = String(api.conversationId);
          const meta = callbacks.getMeta(k);
          callbacks.onToolStart?.(k, { id: call.id, name: call.name, args: call.arguments });
          if (meta?.role === "dreamer" && (call.name === "write" || call.name === "edit")) {
            return { block: "Proactive Dreamer is read-only and cannot edit or write files." };
          }
          if (meta?.role === "worker" && meta.worktreePath && typeof call.arguments["path"] === "string") {
            const raw = call.arguments["path"].replace(/^@/, "");
            const expanded = raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw === "~" ? homedir() : raw;
            const abs = resolve(meta.worktreePath, expanded);
            if ((call.name === "write" || call.name === "edit") && !isInside(abs, meta.worktreePath) && !isInside(abs, tmpdir()) && !isInside(abs, "/tmp")) {
              return { block: `Blocked: workers may only edit files inside ${meta.worktreePath}.` };
            }
            if (call.name === "read" && secretDirs.some((d) => isInside(abs, d))) {
              return { block: "Blocked: workers cannot read Fleet or host secret files." };
            }
          }
          if (call.name === "bash" && typeof call.arguments["command"] === "string") {
            const blocked = detectBlockedMergeCommand(call.arguments["command"], meta?.baseBranch ?? "main");
            if (blocked) return { block: blocked };
          }
          return undefined;
        },
        afterTool: (call, result, api) => {
          let changed = false;
          const parts: string[] = [];
          const nextOutput = (result.output ?? []).map((b) => {
            if (b.type !== "text") return b;
            const res = scrubber.scrub(b.text);
            parts.push(res.text);
            if (res.redacted > 0) { changed = true; return { ...b, text: res.text }; }
            return b;
          });
          callbacks.onToolEnd?.(String(api.conversationId), { id: call.id, name: call.name, output: parts.join("\n").slice(0, 8000), isError: Boolean(result.isError) });
          return changed ? { ...result, output: nextOutput } : undefined;
        },
      }),
      hook(GenerationTask, {
        beforeRequest: (req) => ({ messages: req.messages.map((m) => ({ ...m, content: scrubContent(scrubber, m.content) })) as unknown as typeof req.messages }),
      }),
    ],
  });
}
