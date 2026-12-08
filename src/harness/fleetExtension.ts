import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import { routedCompaction } from './routedCompaction.ts';
import type { ModelRouter } from '../router/modelRouter.ts';
import { defineExtension, defineTool, GenerationTask, hook, section, ToolTask, type Extension } from "@earendil-works/pi-durable";
import { skillPrompt, type Skill } from "../axi/skills.ts";
import type { SecretScrubber } from "../security/secretScrubber.ts";
import { hasFleetInvocation } from "../axi/chatActions.ts";
import type { ChatToolTrace } from "./runtime.ts";
import type { OptChatArchive } from "./optchat.ts";

const PI_PREAMBLE =
  "You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.";

const ROLE_TOOLS: Record<"mate" | "worker" | "dreamer", string> = {
  mate: [
    "- read: Read file contents",
    "- write: Create or overwrite files",
    "- edit: Make precise file edits with exact text replacement",
    "- bash: Execute bash commands (ls, grep, find, etc.)",
    "- web_fetch: Fetch a public HTTP(S) URL as readable text",
    "- zoom: Open folded conversation history",
    "- codemode: Run JavaScript in a sandbox that composes tool calls",
  ].join("\n"),
  worker: [
    "- read: Read file contents",
    "- write: Create or overwrite files",
    "- edit: Make precise file edits with exact text replacement",
    "- bash: Execute bash commands (ls, grep, find, etc.)",
    "- web_fetch: Fetch a public HTTP(S) URL as readable text",
    "- codemode: Run JavaScript in a sandbox that composes tool calls",
  ].join("\n"),
  dreamer: [
    "- read: Read file contents",
    "- bash: Execute read-only bash commands (ls, rg, find, etc.)",
    "- web_fetch: Fetch a public HTTP(S) URL as readable text",
    "- codemode: Run JavaScript in a sandbox that composes tool calls",
  ].join("\n"),
};

const FULL_RULES = [
  "- Use bash for file operations like ls, rg, find",
  "- Use read to examine files instead of cat or sed.",
  "- Use write only for new files or complete rewrites.",
  "- Use edit for targeted changes. Batch changes to one file in a single call.",
  "- Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.",
  "- Be concise in your responses",
  "- Show file paths clearly when working with files",
].join("\n");

const READONLY_RULES = [
  "- Use bash for read-only inspection (ls, rg, find, git log, etc.)",
  "- Use read to examine files instead of cat or sed.",
  "- Be concise in your responses",
  "- Show file paths clearly when working with files",
].join("\n");

export interface ConversationMeta {
  readonly role: "mate" | "worker" | "dreamer";
  readonly skills?: Skill[];
  readonly mateId: string;
  readonly parentId: string;
  readonly cardId?: string;
  readonly repoId?: string;
  readonly worktreePath?: string;
  readonly branchName?: string;
  readonly charter: string;
  readonly memorySummary: string;
}

export interface FleetHarnessCallbacks {
  readonly getMeta: (id: string) => ConversationMeta | undefined;
  readonly getEcosystemSnapshot: () => string;
  readonly onToolStart?: (id: string, info: { readonly id: string; readonly name: string; readonly args: Record<string, unknown>; readonly parentCallId?: string }) => void;
  readonly onToolEnd?: (id: string, info: { readonly id: string; readonly name: string; readonly output: string; readonly isError: boolean }) => void;
  readonly consumeTerminateTurn?: (id: string) => boolean;
}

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

const resolvedWritePath = (path: string): string => existsSync(path) ? realpathSync(path) : join(resolvedWritePath(dirname(path)), basename(path));

const readAgentsFile = (filePath: string, scrubber: SecretScrubber): string | undefined => {
  if (!existsSync(filePath)) return undefined;
  try {
    const text = scrubber.scrubText(readFileSync(filePath, "utf8")).trim();
    return text ? text.slice(0, 8_000) : undefined;
  } catch {
    return undefined;
  }
};

const loadAgentInstructions = (worktreePath: string | undefined, scrubber: SecretScrubber): string | undefined => {
  const parts: string[] = [];
  const globalPath = join(homedir(), ".pi", "agent", "AGENTS.md");
  const globalText = readAgentsFile(globalPath, scrubber);
  if (globalText) parts.push(`Global instructions (${globalPath}):\n${globalText}`);
  if (worktreePath) {
    const repoPath = join(worktreePath, "AGENTS.md");
    if (resolve(repoPath) !== resolve(globalPath)) {
      const repoText = readAgentsFile(repoPath, scrubber);
      if (repoText) parts.push(`Repository instructions (${repoPath}):\n${repoText}`);
    }
  }
  return parts.length ? parts.join("\n\n") : undefined;
};

export function createPiBaseExtension(opts: {
  readonly router?: ModelRouter;
  readonly fleetHome: string;
  readonly scrubber: SecretScrubber;
  readonly callbacks: FleetHarnessCallbacks;
  readonly matePrompt: string;
  readonly workerPrompt: string;
  readonly dreamerPrompt: string;
}): Extension {
  const { fleetHome, scrubber, callbacks } = opts;
  type NestedTrace = Pick<ChatToolTrace, "id" | "name" | "input" | "output" | "summary" | "startedAt" | "status"> & { parentCallId: string };
  const workerNestedFleet = new Map<string, Map<string, NestedTrace>>();
  const secretDirs = [resolve(fleetHome, "secrets"), resolve(homedir(), ".fleet-secrets"), resolve(homedir(), ".ssh"), resolve(homedir(), ".aws"), resolve(homedir(), ".gnupg")];

  const sections = [
    section("preamble", () => PI_PREAMBLE, { tag: false }),
    section("tools", (i) => ROLE_TOOLS[callbacks.getMeta(String(i.conversationId))?.role ?? "mate"]),
    section("rules", (i) => (callbacks.getMeta(String(i.conversationId))?.role === "dreamer" ? READONLY_RULES : FULL_RULES)),
    section("cwd", (i) => (callbacks.getMeta(String(i.conversationId))?.worktreePath ?? homedir()).replaceAll("\\", "/")),
    section("role", (i) => {
      const m = callbacks.getMeta(String(i.conversationId));
      if (!m) return opts.matePrompt;
      if (m.role === "dreamer") return opts.dreamerPrompt;
      return m.role === "worker"
        ? opts.workerPrompt.replaceAll("$FLEET_CARD", m.cardId ?? "").replaceAll("$FLEET_WORKTREE", m.worktreePath ?? "").replaceAll("$FLEET_BRANCH", m.branchName ?? "")
        : opts.matePrompt.replaceAll("$FLEET_MATE", m.mateId).replaceAll("$FLEET_PARENT", m.parentId);
    }),
    section("skills", (i) => skillPrompt(callbacks.getMeta(String(i.conversationId))?.skills ?? [])),
    section("agents", (i) => {
      const m = callbacks.getMeta(String(i.conversationId));
      if (!m || m.role === "dreamer") return undefined;
      return loadAgentInstructions(m.worktreePath, scrubber);
    }),
    section("ecosystem", (i) => {
      if (callbacks.getMeta(String(i.conversationId))?.role !== "mate") return undefined;
      const snap = callbacks.getEcosystemSnapshot().trim();
      return snap ? `Live Fleet Ecosystem:\n${snap}` : undefined;
    }),
    section("charter", (i) => {
      const m = callbacks.getMeta(String(i.conversationId));
      return m?.role === "mate" ? m.charter.trim() || undefined : undefined;
    }),
    section("memory", (i) => {
      const m = callbacks.getMeta(String(i.conversationId));
      return m?.role === "mate" ? m.memorySummary.trim() || undefined : undefined;
    }),
  ];

  return defineExtension({
    name: "fleet-base",
    sections,
    hooks: [
      routedCompaction(() => opts.router),
      hook(ToolTask, {
        beforeTool: (call, api) => {
          const k = String(api.conversationId);
          const meta = callbacks.getMeta(k);
          callbacks.onToolStart?.(k, { id: call.id, name: call.name, args: call.arguments, parentCallId: call.parent?.callId });
          if (meta?.role === "dreamer" && (call.name === "write" || call.name === "edit")) {
            return { block: "Blocked: read-only session cannot edit or write files." };
          }
          if (meta?.role === "worker" && meta.worktreePath && typeof call.arguments["path"] === "string") {
            const raw = call.arguments["path"].replace(/^@/, "");
            const expanded = raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw === "~" ? homedir() : raw;
            const abs = resolve(meta.worktreePath, expanded);
            if ((call.name === "write" || call.name === "edit") && meta.skills?.length) {
              const path = resolvedWritePath(abs);
              if (meta.skills.some(s => isInside(path, s.dir))) return { block: "Blocked: skills are read-only." };
            }
            if ((call.name === "write" || call.name === "edit") && !isInside(abs, meta.worktreePath) && !isInside(abs, tmpdir()) && !isInside(abs, "/tmp")) {
              return { block: `Blocked: only edit files inside ${meta.worktreePath}.` };
            }
            if (call.name === "read" && secretDirs.some((d) => isInside(abs, d))) {
              return { block: "Blocked: cannot read secret files." };
            }
          }
          return undefined;
        },
        afterTool: (call, result, api) => {
          const k = String(api.conversationId);
          let changed = false;
          const parts: string[] = [];
          const nextOutput = (result.output ?? []).map((b) => {
            if (b.type !== "text") return b;
            const res = scrubber.scrub(b.text);
            parts.push(res.text);
            if (res.redacted > 0) { changed = true; return { ...b, text: res.text }; }
            return b;
          });
          const diagnostics = result.diagnostics?.filter((d) => d.severity === "error").map((d) => `[error] ${scrubber.scrubText(d.message)}`).join("\n");
          const output = parts.join("\n").slice(0, 8000) || (diagnostics ? `<harness>\n${diagnostics}\n</harness>` : "");
          callbacks.onToolEnd?.(k, { id: call.id, name: call.name, output, isError: Boolean(result.isError) });
          // Nested tools have no transcript entry of their own. Keep the scrubbed
          // Fleet calls in the worker codemode result so history can render them.
          const key = (id: string) => `${k}:${id}`;
          if (callbacks.getMeta(k)?.role === "worker" && call.parent && call.name === "bash" && typeof call.arguments.command === "string") {
            const input = scrubber.scrubText(call.arguments.command);
            if (hasFleetInvocation(input)) {
              const parentKey = key(call.parent.callId);
              const traces = workerNestedFleet.get(parentKey) ?? new Map<string, NestedTrace>();
              traces.set(call.id, { id: call.id, name: "bash", summary: "Shell command", input, output, status: result.isError ? "error" : "done", startedAt: Date.now(), parentCallId: call.parent.callId });
              workerNestedFleet.set(parentKey, traces);
            }
          }
          const nested = workerNestedFleet.get(key(call.id));
          workerNestedFleet.delete(key(call.id));
          const terminate = callbacks.consumeTerminateTurn?.(k) ?? false;
          if (!changed && !terminate && !nested) return undefined;
          return {
            ...result,
            ...(changed ? { output: nextOutput } : {}),
            ...(nested ? { details: { ...(result.details && typeof result.details === "object" && !Array.isArray(result.details) ? result.details : {}), fleetTools: [...nested.values()] } } : {}),
            ...(terminate ? { control: { ...result.control, terminate: true } } : {}),
          };
        },
      }),
      hook(GenerationTask, {
        beforeRequest: (req) => ({ messages: req.messages.map((m) => ({ ...m, content: scrubContent(scrubber, m.content) })) as unknown as typeof req.messages }),
      }),
    ],
  });
}

export function createWebFetchExtension(scrubber: SecretScrubber): Extension {
  return defineExtension({
    name: "web",
    tools: [
      defineTool({
        name: "web_fetch",
        description: "Fetch a public HTTP(S) URL as readable text.",
        parameters: obj({ url: str({ description: "HTTP or HTTPS URL" }) }),
        replay: "safe",
        execute: async (a) => {
          if (!/^https?:\/\//iu.test(a.url)) return textOut("Only http:// and https:// URLs are allowed.", true);
          const res = await fetch(a.url, { signal: AbortSignal.timeout(15_000) });
          const txt = (await res.text()).replaceAll(/<(?:script|style)[\s\S]*?<\/(?:script|style)>/giu, " ").replaceAll(/<[^>]+>/gu, " ").replaceAll(/\s+/gu, " ").trim().slice(0, 12_000);
          return textOut(scrubber.scrubText(`HTTP ${res.status}\n\n${txt}`));
        },
      }),
    ],
  });
}

export function createHistoryExtension(opts: {
  readonly optchat: OptChatArchive;
  readonly scrubber: SecretScrubber;
  readonly getMeta: (id: string) => ConversationMeta | undefined;
}): Extension {
  return defineExtension({
    name: "history",
    tools: [
      defineTool({
        name: "zoom",
        description: "Inspect an archived history entry or summarized range.",
        parameters: obj({ id: num(), n: opt(num()) }),
        replay: "safe",
        execute: async (a, api) => {
          const k = String(api.conversationId);
          const m = opts.getMeta(k);
          return textOut(opts.scrubber.scrubText(opts.optchat.zoom(m?.role === "mate" ? m.mateId : k, Math.floor(a.id), Math.floor(a.n ?? 1))));
        },
      }),
    ],
    sections: [
      section("history", (i) => {
        const m = opts.getMeta(String(i.conversationId));
        if (m?.role !== "mate") return undefined;
        const view = opts.optchat.renderCompactView(m.mateId);
        return view ? `Folded conversation history (use zoom(id, n) to inspect):\n${view}` : undefined;
      }),
    ],
  });
}
