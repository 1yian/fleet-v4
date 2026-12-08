import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { arr, bool, num, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import {
  defineExtension,
  defineTool,
  GenerationTask,
  hook,
  section,
  ToolTask,
  type Extension,
} from "@earendil-works/pi-durable";
import { createBashTool } from "@earendil-works/pi-durable/tools";
import type { CardAction, GenerativeUiSpec } from "../board/types.ts";
import { detectBlockedMergeCommand } from "../runner/sandbox.ts";
import type { SecretScrubber } from "../security/secretScrubber.ts";
import type { OptChatArchive } from "./optchat.ts";

const UI_GUIDE_PATH = resolve(import.meta.dirname, "../../prompts/ui-compose.md");

export interface ConversationMeta {
  readonly role: "mate" | "worker";
  readonly mateId: string;
  readonly parentId: string;
  readonly cardId?: string;
  readonly repoId?: string;
  readonly baseBranch?: string;
  readonly worktreePath?: string;
  readonly branchName?: string;
  readonly charter: string;
  readonly memorySummary: string;
}

export interface FleetSetupArgs {
  readonly action: string;
  readonly id?: string;
  readonly name?: string;
  readonly source?: string;
  readonly sshTarget?: string;
  readonly hostId?: string;
  readonly baseBranch?: string;
  readonly mergePolicy?: string;
  readonly sandbox?: boolean;
  readonly verifyCommands?: readonly string[];
  readonly cowPaths?: readonly string[];
  readonly startupScript?: string;
  readonly description?: string;
  readonly allowedRepos?: readonly string[];
  readonly charter?: string;
  readonly searchPath?: string;
  readonly maxConcurrentWorkers?: number;
}

export interface FleetToolCallbacks {
  readonly getMeta: (conversationId: string) => ConversationMeta | undefined;
  readonly getEcosystemSnapshot: () => string;
  readonly onContextEdit: (conversationId: string, note: string) => void;
  readonly getContextNotes: (conversationId: string) => string;
  readonly onEmitUi: (conversationId: string, payload: { readonly spec?: GenerativeUiSpec; readonly html?: string }) => void;
  readonly onToolStart?: (
    conversationId: string,
    info: { readonly id: string; readonly name: string; readonly args: Record<string, unknown> },
  ) => void;
  readonly onToolEnd?: (
    conversationId: string,
    info: { readonly id: string; readonly name: string; readonly output: string; readonly isError: boolean },
  ) => void;
  readonly onStatusCheck: (conversationId: string, probeMachines: boolean) => Promise<string>;
  readonly onSetupAction: (conversationId: string, args: FleetSetupArgs) => Promise<string>;
  readonly onDispatchCard: (
    conversationId: string,
    args: {
      readonly title?: string;
      readonly body: string;
      readonly project?: string;
      readonly mate?: string;
      readonly branchFrom?: string;
      readonly needs?: readonly string[];
    },
  ) => Promise<string>;
  readonly onAddNeeds: (conversationId: string, cardId: string, needs: readonly string[]) => Promise<string>;
  readonly onEmitCard: (
    conversationId: string,
    args: {
      readonly cardId?: string;
      readonly title: string;
      readonly summary: string;
      readonly recommendation?: string;
      readonly consequences?: string;
      readonly actions?: readonly CardAction[];
      readonly spec?: GenerativeUiSpec;
      readonly html?: string;
      readonly holder?: string;
      readonly forceAsk?: boolean;
    },
  ) => Promise<string>;
  readonly onListCards: (conversationId: string, holder?: string) => string;
  readonly onViewCard: (conversationId: string, cardId: string) => string;
  readonly onCloseCard: (conversationId: string, cardId: string, result: string) => Promise<string>;
  readonly onCancelCard: (
    conversationId: string,
    cardId: string,
    reason: string,
    cancelExclusiveNeeds?: boolean,
  ) => Promise<string>;
  readonly onHandoff: (
    conversationId: string,
    args: {
      readonly summary: string;
      readonly recommendation?: string;
      readonly actions?: readonly CardAction[];
      readonly spec?: GenerativeUiSpec;
      readonly html?: string;
    },
  ) => Promise<string>;
  readonly onMergeRequest: (conversationId: string, cardId: string) => Promise<string>;
}

function scrubMessageContent(scrubber: SecretScrubber, content: unknown): unknown {
  if (typeof content === "string") return scrubber.scrubText(content);
  if (Array.isArray(content)) {
    return content.map((item) => {
      if (item && typeof item === "object" && "type" in item && (item as { type: unknown }).type === "text" && "text" in item) {
        const textVal = (item as { text: unknown }).text;
        if (typeof textVal === "string") {
          return { ...item, text: scrubber.scrubText(textVal) };
        }
      }
      return item;
    });
  }
  return content;
}

export function createFreehandExtension(opts: {
  readonly scrubber: SecretScrubber;
  readonly optchat: OptChatArchive;
  readonly callbacks: FleetToolCallbacks;
  readonly matePrompt: string;
  readonly workerPrompt: string;
}): Extension {
  const bashTool = createBashTool();

  const statusTool = defineTool({
    name: "fleet_status",
    description: "Mates only: inspect live Fleet health, machines, projects, lanes, model accounts, and active setup issues.",
    parameters: obj({
      probe_machines: opt(bool({ description: "Set true to live-probe remote SSH machines." })),
    }),
    replay: "safe",
    execute: async (args, api) => {
      const convKey = String(api.conversationId);
      const meta = opts.callbacks.getMeta(convKey);
      if (meta?.role === "worker") {
        return { output: [{ type: "text", text: "Workers cannot run fleet_status." }], isError: true };
      }
      const res = await opts.callbacks.onStatusCheck(convKey, Boolean(args.probe_machines));
      return { output: [{ type: "text", text: opts.scrubber.scrubText(res) }] };
    },
  });

  const setupTool = defineTool({
    name: "fleet_setup",
    description:
      "Mates only: configure Fleet cleanly without editing YAML. Supports scan_machines, scan_repos, add_machine, remove_machine, add_repo (clones into Fleet's own workspace), update_repo, remove_repo, add_lane, remove_lane, update_charter.",
    parameters: obj({
      action: str({
        description:
          "One of: scan_machines, scan_repos, add_machine, remove_machine, add_repo, update_repo, remove_repo, add_lane, remove_lane, update_charter.",
      }),
      id: opt(str({ description: "Slug identifier for the project, machine, or lane." })),
      name: opt(str({ description: "Display name for the project, machine, or lane." })),
      source: opt(str({ description: "Git URL or local path of the repo to clone into Fleet." })),
      ssh_target: opt(str({ description: "SSH target or Tailscale hostname (e.g. frontera or user@host)." })),
      host_id: opt(str({ description: "Target machine ID (defaults to local machine)." })),
      base_branch: opt(str({ description: "Default git branch (auto-detected if omitted)." })),
      merge_policy: opt(str({ description: "One of: auto, ask_on_breaking, ask_always." })),
      sandbox: opt(bool({ description: "Whether worker OS sandbox is enabled." })),
      verify_commands: opt(arr(str(), { description: "Verification commands to run before landing." })),
      cow_paths: opt(arr(str(), { description: "Relative dependency/cache paths to CoW-clone into worktrees." })),
      startup_script: opt(str({ description: "Shell script run per worktree before the Worker starts." })),
      description: opt(str({ description: "Lane description." })),
      allowed_repos: opt(arr(str(), { description: "Repo IDs a Lane is allowed to work in." })),
      charter: opt(str({ description: "Markdown charter content for a Lane or First Mate." })),
      search_path: opt(str({ description: "Optional directory to scan for git repos (for scan_repos)." })),
      max_concurrent_workers: opt(num({ description: "Optional worker concurrency limit for a machine." })),
    }),
    execute: async (args, api) => {
      const convKey = String(api.conversationId);
      const meta = opts.callbacks.getMeta(convKey);
      if (meta?.role === "worker") {
        return { output: [{ type: "text", text: "Workers cannot modify Fleet setup." }], isError: true };
      }
      const res = await opts.callbacks.onSetupAction(convKey, {
        action: args.action,
        id: args.id,
        name: args.name,
        source: args.source,
        sshTarget: args.ssh_target,
        hostId: args.host_id,
        baseBranch: args.base_branch,
        mergePolicy: args.merge_policy,
        sandbox: args.sandbox,
        verifyCommands: args.verify_commands,
        cowPaths: args.cow_paths,
        startupScript: args.startup_script,
        description: args.description,
        allowedRepos: args.allowed_repos,
        charter: args.charter,
        searchPath: args.search_path,
        maxConcurrentWorkers: args.max_concurrent_workers,
      });
      return { output: [{ type: "text", text: opts.scrubber.scrubText(res) }] };
    },
  });

  const contextEditTool = defineTool({
    name: "context_edit",
    description: "Update your pinned working-context scratchpad to retain crisp findings and prune noisy output.",
    parameters: obj({
      note: str({ description: "Replacement working-context notes to keep pinned for subsequent turns." }),
    }),
    execute: async (args, api) => {
      opts.callbacks.onContextEdit(String(api.conversationId), opts.scrubber.scrubText(args.note));
      return { output: [{ type: "text", text: "Working context updated." }] };
    },
  });

  const optchatZoomTool = defineTool({
    name: "optchat_zoom",
    description: "Zoom into folded OptChat episodic history by record id and block size n (n=1 reads full record).",
    parameters: obj({
      id: num({ description: "0-indexed record id from the folded OptChat summary." }),
      n: opt(num({ description: "Block size power of 2; use 1 for full message text." })),
    }),
    execute: async (args, api) => {
      const convKey = String(api.conversationId);
      const meta = opts.callbacks.getMeta(convKey);
      const profile = meta ? (meta.role === "mate" ? meta.mateId : convKey) : convKey;
      const text = opts.optchat.zoom(profile, Math.floor(args.id), Math.floor(args.n ?? 1));
      return { output: [{ type: "text", text: opts.scrubber.scrubText(text) }] };
    },
  });

  const webFetchTool = defineTool({
    name: "web_fetch",
    description: "Fetch a public HTTP(S) URL and return scrubbed readable text.",
    parameters: obj({
      url: str({ description: "HTTP or HTTPS URL to fetch." }),
    }),
    replay: "safe",
    execute: async (args) => {
      if (!/^https?:\/\//iu.test(args.url)) {
        return { output: [{ type: "text", text: "Only http:// and https:// URLs are allowed." }], isError: true };
      }
      const res = await fetch(args.url, { signal: AbortSignal.timeout(15_000) });
      const raw = await res.text();
      const stripped = raw
        .replaceAll(/<script[\s\S]*?<\/script>/giu, " ")
        .replaceAll(/<style[\s\S]*?<\/style>/giu, " ")
        .replaceAll(/<[^>]+>/gu, " ")
        .replaceAll(/\s+/gu, " ")
        .trim()
        .slice(0, 12_000);
      return { output: [{ type: "text", text: opts.scrubber.scrubText(`HTTP ${res.status}\n\n${stripped}`) }] };
    },
  });

  const uiGuideTool = defineTool({
    name: "load_ui_guide",
    description: "Load the Generative UI component catalog and schema on demand before calling emit_ui.",
    parameters: obj({}),
    replay: "safe",
    execute: async () => {
      return { output: [{ type: "text", text: readFileSync(UI_GUIDE_PATH, "utf8") }] };
    },
  });

  const emitUiTool = defineTool({
    name: "emit_ui",
    description: "Attach a declarative Generative UI component tree (`spec`) or sandboxed HTML/SVG (`html`) to this chat turn or card.",
    parameters: obj({
      spec: opt(unknown({ description: "Declarative UI object { title?, subtitle?, layout?, blocks: [...] }." })),
      html: opt(str({ description: "Self-contained HTML/SVG/CSS/JS string rendered in a sandboxed iframe." })),
    }),
    execute: async (args, api) => {
      let parsedSpec: GenerativeUiSpec | undefined;
      if (args.spec !== undefined && args.spec !== null) {
        let candidate: unknown = args.spec;
        if (typeof candidate === "string") {
          try {
            candidate = JSON.parse(candidate);
          } catch {
            return { output: [{ type: "text", text: "Invalid emit_ui spec JSON string. Pass a valid JSON object with a blocks array." }] };
          }
        }
        if (typeof candidate === "object" && candidate !== null && Array.isArray((candidate as { blocks?: unknown }).blocks)) {
          const scrubbedJson = opts.scrubber.scrubText(JSON.stringify(candidate));
          parsedSpec = JSON.parse(scrubbedJson) as GenerativeUiSpec;
        } else {
          return { output: [{ type: "text", text: "Invalid emit_ui spec: expected an object with a blocks array." }] };
        }
      }
      opts.callbacks.onEmitUi(String(api.conversationId), {
        spec: parsedSpec,
        html: args.html ? opts.scrubber.scrubText(args.html) : undefined,
      });
      return { output: [{ type: "text", text: "Generative UI attached to this turn." }] };
    },
  });

  const dispatchTool = defineTool({
    name: "fleet_dispatch",
    description: "Mates only: create a flat Card and dispatch an isolated Worker (with project) or delegate to a child Lane. Use needs for real prerequisites.",
    parameters: obj({
      title: opt(str({ description: "Optional short title (<=36 chars). Omit to auto-title." })),
      body: str({ description: "Clear task goal, acceptance criteria, and constraints." }),
      project: opt(str({ description: "Project ID to run an isolated worker in." })),
      mate: opt(str({ description: "Target Lane ID (omit to own it yourself)." })),
      branch_from: opt(str({ description: "Optional Card ID to branch worktree commits from." })),
      needs: opt(arr(str(), { description: "Optional dependency Card IDs that must finish before this card runs or wakes." })),
    }),
    execute: async (args, api) => {
      const convKey = String(api.conversationId);
      const meta = opts.callbacks.getMeta(convKey);
      if (meta?.role === "worker") {
        return { output: [{ type: "text", text: "Workers cannot create cards. Use fleet_handoff instead." }], isError: true };
      }
      const res = await opts.callbacks.onDispatchCard(convKey, {
        title: args.title,
        body: args.body,
        project: args.project,
        mate: args.mate,
        branchFrom: args.branch_from,
        needs: args.needs,
      });
      return { output: [{ type: "text", text: res }] };
    },
  });

  const addNeedsTool = defineTool({
    name: "fleet_add_needs",
    description: "Mates only: attach prerequisite Card IDs to an existing open Card (cycle-checked; puts queued/held cards into waiting until needs finish).",
    parameters: obj({
      card_id: str({ description: "Card ID that should wait on the dependencies." }),
      needs: arr(str(), { description: "Prerequisite Card IDs that must complete first." }),
    }),
    execute: async (args, api) => {
      const convKey = String(api.conversationId);
      const meta = opts.callbacks.getMeta(convKey);
      if (meta?.role === "worker") {
        return { output: [{ type: "text", text: "Workers cannot edit card dependencies." }], isError: true };
      }
      const res = await opts.callbacks.onAddNeeds(convKey, args.card_id, args.needs);
      return { output: [{ type: "text", text: res }] };
    },
  });

  const emitCardTool = defineTool({
    name: "fleet_emit_card",
    description: "Surface a decision card (2-3 actions, one default) or milestone proof card to the captain or update an existing card.",
    parameters: obj({
      card_id: opt(str({ description: "Existing card ID to update in place." })),
      title: str({ description: "Short card title (<=36 chars)." }),
      summary: str({ description: "Plain summary of the decision or outcome." }),
      recommendation: opt(str({ description: "Your recommended choice and why." })),
      consequences: opt(str({ description: "Concrete impact of acting vs not acting." })),
      actions: opt(
        arr(
          obj({
            id: str(),
            label: str(),
            style: opt(str()),
            isDefault: opt(bool()),
            declines: opt(bool()),
            effect: opt(str({ description: "Use merge for an explicit verify-and-land choice; ordinary choices are reply." })),
          }),
          { description: "2-3 decision choices with one isDefault: true." },
        ),
      ),
      spec: opt(unknown({ description: "Optional declarative Generative UI spec for the card." })),
      html: opt(str({ description: "Optional sandboxed HTML/SVG preview for the card." })),
      force_ask: opt(bool({ description: "Set true only if underlying facts changed after a repeat-decision bounce." })),
    }),
    execute: async (args, api) => {
      const actions: CardAction[] = (args.actions ?? []).map((a) => ({
        id: a.id,
        label: a.label,
        style: a.style === "primary" || a.style === "danger" ? a.style : "secondary",
        isDefault: Boolean(a.isDefault),
        declines: Boolean(a.declines),
        effect:
          a.effect === "merge" || a.effect === "approve" || a.effect === "decline" || a.effect === "cancel"
            ? a.effect
            : "reply",
      }));
      const res = await opts.callbacks.onEmitCard(String(api.conversationId), {
        cardId: args.card_id,
        title: args.title,
        summary: args.summary,
        recommendation: args.recommendation,
        consequences: args.consequences,
        actions,
        spec: args.spec as GenerativeUiSpec | undefined,
        html: args.html ? opts.scrubber.scrubText(args.html) : undefined,
        holder: "captain",
        forceAsk: Boolean(args.force_ask),
      });
      return { output: [{ type: "text", text: res }] };
    },
  });

  const listCardsTool = defineTool({
    name: "fleet_cards",
    description: "List current Fleet cards, optionally filtered by holder (e.g. captain, firstmate, or lane id).",
    parameters: obj({
      holder: opt(str({ description: "Optional holder filter." })),
    }),
    replay: "safe",
    execute: async (args, api) => {
      return { output: [{ type: "text", text: opts.callbacks.onListCards(String(api.conversationId), args.holder) }] };
    },
  });

  const viewCardTool = defineTool({
    name: "fleet_card_view",
    description: "Read a Card's full details, entries, and verification status.",
    parameters: obj({
      card_id: str({ description: "Card ID to inspect." }),
    }),
    replay: "safe",
    execute: async (args, api) => {
      return { output: [{ type: "text", text: opts.callbacks.onViewCard(String(api.conversationId), args.card_id) }] };
    },
  });

  const closeCardTool = defineTool({
    name: "fleet_close",
    description: "Mates only: mark a finished card done with a concise result.",
    parameters: obj({
      card_id: str(),
      result: str(),
    }),
    execute: async (args, api) => {
      const res = await opts.callbacks.onCloseCard(String(api.conversationId), args.card_id, args.result);
      return { output: [{ type: "text", text: res }] };
    },
  });

  const cancelCardTool = defineTool({
    name: "fleet_cancel",
    description: "Mates only: cancel an obsolete card (wakes any waiting dependents; optionally cancels exclusive unmet needs).",
    parameters: obj({
      card_id: str(),
      reason: str(),
      cancel_exclusive_needs: opt(bool({ description: "Also cancel unmet prerequisite cards not needed by any other open card." })),
    }),
    execute: async (args, api) => {
      const res = await opts.callbacks.onCancelCard(
        String(api.conversationId),
        args.card_id,
        args.reason,
        args.cancel_exclusive_needs,
      );
      return { output: [{ type: "text", text: res }] };
    },
  });

  const handoffTool = defineTool({
    name: "fleet_handoff",
    description: "Workers only: hand your card back to your Mate with concrete evidence, recommendation, and options.",
    parameters: obj({
      summary: str(),
      recommendation: opt(str()),
      actions: opt(
        arr(
          obj({
            id: str(),
            label: str(),
            style: opt(str()),
            isDefault: opt(bool()),
            declines: opt(bool()),
            effect: opt(str({ description: "Use merge for an explicit verify-and-land choice; ordinary choices are reply." })),
          }),
        ),
      ),
      spec: opt(unknown()),
      html: opt(str()),
    }),
    execute: async (args, api) => {
      const actions: CardAction[] = (args.actions ?? []).map((a) => ({
        id: a.id,
        label: a.label,
        style: a.style === "primary" || a.style === "danger" ? a.style : "secondary",
        isDefault: Boolean(a.isDefault),
        declines: Boolean(a.declines),
        effect:
          a.effect === "merge" || a.effect === "approve" || a.effect === "decline" || a.effect === "cancel"
            ? a.effect
            : "reply",
      }));
      const res = await opts.callbacks.onHandoff(String(api.conversationId), {
        summary: args.summary,
        recommendation: args.recommendation,
        actions,
        spec: args.spec as GenerativeUiSpec | undefined,
        html: args.html ? opts.scrubber.scrubText(args.html) : undefined,
      });
      return { output: [{ type: "text", text: res }], control: { terminate: true } };
    },
  });

  const mergeTool = defineTool({
    name: "fleet_merge",
    description: "Request Fleet's verification & merge gate to land a completed card branch according to repo merge_policy.",
    parameters: obj({
      card_id: str({ description: "Card ID whose verified branch should land." }),
    }),
    execute: async (args, api) => {
      const res = await opts.callbacks.onMergeRequest(String(api.conversationId), args.card_id);
      return { output: [{ type: "text", text: res }] };
    },
  });

  const roleSection = section("fleet-role", (input) => {
    const meta = opts.callbacks.getMeta(String(input.conversationId));
    if (!meta) return opts.matePrompt;
    if (meta.role === "worker") {
      return opts.workerPrompt
        .replaceAll("$FLEET_CARD", meta.cardId ?? "")
        .replaceAll("$FLEET_WORKTREE", meta.worktreePath ?? "")
        .replaceAll("$FLEET_BRANCH", meta.branchName ?? "");
    }
    return opts.matePrompt
      .replaceAll("$FLEET_MATE", meta.mateId)
      .replaceAll("$FLEET_PARENT", meta.parentId);
  });

  const ecosystemSection = section("fleet-ecosystem", (input) => {
    const meta = opts.callbacks.getMeta(String(input.conversationId));
    if (meta?.role === "worker") return undefined;
    const snap = opts.callbacks.getEcosystemSnapshot();
    return snap.trim() ? `Live Fleet Ecosystem:\n${snap}` : undefined;
  });

  const charterSection = section("charter", (input) => {
    const meta = opts.callbacks.getMeta(String(input.conversationId));
    return meta?.charter.trim() ? meta.charter : undefined;
  });

  const memorySection = section("memory-summary", (input) => {
    const meta = opts.callbacks.getMeta(String(input.conversationId));
    return meta?.memorySummary.trim() ? meta.memorySummary : undefined;
  });

  const optchatSection = section("optchat-archive", (input) => {
    const meta = opts.callbacks.getMeta(String(input.conversationId));
    if (!meta || meta.role !== "mate") return undefined;
    const view = opts.optchat.renderCompactView(meta.mateId);
    return view ? `Folded conversation archive (use optchat_zoom(id, n) to inspect):\n${view}` : undefined;
  });

  const workingContextSection = section("working-context", (input) => {
    const note = opts.callbacks.getContextNotes(String(input.conversationId));
    return note.trim() ? note : undefined;
  });

  return defineExtension({
    name: "fleet-freehand",
    tools: [
      bashTool,
      statusTool,
      setupTool,
      contextEditTool,
      optchatZoomTool,
      webFetchTool,
      uiGuideTool,
      emitUiTool,
      dispatchTool,
      addNeedsTool,
      emitCardTool,
      listCardsTool,
      viewCardTool,
      closeCardTool,
      cancelCardTool,
      handoffTool,
      mergeTool,
    ],
    sections: [roleSection, ecosystemSection, charterSection, memorySection, optchatSection, workingContextSection],
    hooks: [
      hook(ToolTask, {
        beforeTool: (call, api) => {
          const convKey = String(api.conversationId);
          opts.callbacks.onToolStart?.(convKey, {
            id: call.id,
            name: call.name,
            args: call.arguments,
          });
          if (call.name === "bash") {
            const cmd = typeof call.arguments["command"] === "string" ? call.arguments["command"] : "";
            const meta = opts.callbacks.getMeta(convKey);
            const blocked = detectBlockedMergeCommand(cmd, meta?.baseBranch ?? "main");
            if (blocked) {
              return { block: blocked };
            }
          }
          return undefined;
        },
        afterTool: (call, result, api) => {
          const convKey = String(api.conversationId);
          let changed = false;
          const textParts: string[] = [];
          const nextOutput = (result.output ?? []).map((block) => {
            if (block.type === "text") {
              const res = opts.scrubber.scrub(block.text);
              textParts.push(res.text);
              if (res.redacted > 0) {
                changed = true;
                return { ...block, text: res.text };
              }
            }
            return block;
          });
          opts.callbacks.onToolEnd?.(convKey, {
            id: call.id,
            name: call.name,
            output: textParts.join("\n").slice(0, 8000),
            isError: Boolean(result.isError),
          });
          return changed ? { ...result, output: nextOutput } : undefined;
        },
      }),
      hook(GenerationTask, {
        beforeRequest: (req) => {
          const scrubbed = req.messages.map((m) => ({
            ...m,
            content: scrubMessageContent(opts.scrubber, m.content),
          })) as unknown as typeof req.messages;
          return { messages: scrubbed };
        },
      }),
    ],
  });
}
