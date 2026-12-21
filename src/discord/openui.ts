import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import type { ElementNode } from "@openuidev/lang-core";
import { cardKey, cardLabel, displayCardRefs } from "../board/cardIds.ts";
import type { Card } from "../board/types.ts";
import { chatCopyText } from "../harness/chatTranscript.ts";
import type { ChatMessage } from "../harness/runtime.ts";
import { evaluateOpenUi } from "../ui/openIntelligentUi.tsx";

const DISCORD_MSG_LIMIT = 1950;
const DISCORD_EMBED_DESC_LIMIT = 3800;
const DISCORD_MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const UPLOADABLE_EXT = /\.(?:png|jpe?g|gif|webp|bmp|mp4|mov|webm|ogg|mp3|m4a|wav|pdf|txt|csv|json|md|zip)$/iu;

export interface ExtractedSelect {
  readonly stateVar: string;
  readonly label: string;
  readonly placeholder: string;
  readonly options: readonly { readonly value: string; readonly label: string; readonly description?: string }[];
  readonly currentValue: string | undefined;
}

export interface ExtractedButton {
  readonly index: number;
  readonly label: string;
  readonly style: 1 | 2 | 4;
  readonly message: string;
  readonly context?: unknown;
  readonly disabled?: boolean;
}

export interface ExtractedLinkButton {
  readonly label: string;
  readonly url: string;
}

export interface ExtractedTextField {
  readonly stateVar: string;
  readonly label: string;
  readonly placeholder?: string;
  readonly multiline: boolean;
  readonly currentValue: string;
}

export interface ParsedCardUi {
  readonly markdown: string;
  readonly selects: readonly ExtractedSelect[];
  readonly buttons: readonly ExtractedButton[];
  readonly links: readonly ExtractedLinkButton[];
  readonly textFields: readonly ExtractedTextField[];
  readonly webOnlyNotes: readonly string[];
}

function isInsideDir(target: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function bindingTarget(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const target = (value as { target?: unknown }).target;
  return typeof target === "string" && target.startsWith("$") ? target : null;
}

function normalizeOptions(raw: unknown): Array<{ value: string; label: string; description?: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ value: string; label: string; description?: string }> = [];
  const seen = new Set<string>();
  for (const item of raw) {
    let value: string;
    let label: string;
    let desc: string | undefined;
    if (typeof item === "string" || typeof item === "number") {
      const text = String(item).trim();
      value = text.slice(0, 100);
      label = displayCardRefs(text).trim().slice(0, 100);
    } else if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      const rawVal = rec["value"] ?? rec["id"] ?? rec["label"];
      const rawLabel = rec["label"] ?? rec["title"] ?? rec["value"];
      if (rawVal === undefined || rawLabel === undefined) continue;
      value = String(rawVal).slice(0, 100);
      label = displayCardRefs(String(rawLabel)).trim().slice(0, 100);
      desc = typeof rec["description"] === "string" ? displayCardRefs(rec["description"]).trim().slice(0, 100) : undefined;
    } else {
      continue;
    }
    if (!value || !label || seen.has(value)) continue;
    seen.add(value);
    out.push({ value, label, ...(desc ? { description: desc } : {}) });
    if (out.length >= 25) break;
  }
  return out;
}

function buttonStyle(variant: unknown, color: unknown): 1 | 2 | 4 {
  const v = typeof variant === "string" ? variant.toLowerCase() : "";
  const c = typeof color === "string" ? color.toLowerCase() : "";
  if (v === "destructive" || v === "danger" || c === "danger" || c === "red" || c === "destructive") return 4;
  if (v === "primary" || v === "solid" || (!v && !c)) return 1;
  return 2;
}

function inlineText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return displayCardRefs(String(node));
  if (Array.isArray(node)) return node.map(inlineText).filter(Boolean).join(" ");
  if (!node || typeof node !== "object") return "";
  const el = node as ElementNode;
  if (el.type !== "element") return "";
  const p = el.props ?? {};
  if (typeof p["text"] === "string") return displayCardRefs(p["text"]);
  if (typeof p["label"] === "string") return displayCardRefs(p["label"]);
  if (p["children"]) return inlineText(p["children"]);
  return "";
}

export function extractCardUi(card: Card, stateOverride?: Record<string, unknown>): ParsedCardUi {
  const lines: string[] = [];
  const selects: ExtractedSelect[] = [];
  const buttons: ExtractedButton[] = [];
  const links: ExtractedLinkButton[] = [];
  const textFields: ExtractedTextField[] = [];
  const webNotes = new Set<string>();

  if (card.cardUi?.browserHandoff) {
    return {
      markdown: displayCardRefs(card.body || card.cardUi.summary || "Browser takeover requested."),
      selects: [],
      buttons: [],
      links: [],
      textFields: [],
      webOnlyNotes: ["Browser takeover - open in Fleet Web UI to interact with the live browser."],
    };
  }

  const openui = card.cardUi?.openui?.trim();
  if (!openui) {
    const fallback = displayCardRefs((card.cardUi?.summary || card.body || "").trim());
    if (card.attachments.length > 0) webNotes.add(`${card.attachments.length} attachment(s) - open in Fleet Web UI to inspect.`);
    return { markdown: fallback, selects: [], buttons: [], links: [], textFields: [], webOnlyNotes: [...webNotes] };
  }

  const state = { ...card.cardUi?.uiState, ...stateOverride };
  const { root, values } = evaluateOpenUi(openui, state);

  const visit = (node: unknown) => {
    if (!node) return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (typeof node === "string" || typeof node === "number") {
      const t = displayCardRefs(String(node)).trim();
      if (t) lines.push(t);
      return;
    }
    if (typeof node !== "object") return;
    const el = node as ElementNode;
    if (el.type !== "element") return;
    const p = el.props ?? {};

    switch (el.typeName) {
      case "Title": {
        const t = typeof p["text"] === "string" ? displayCardRefs(p["text"]).trim() : "";
        if (t) lines.push(`**${t}**`);
        return;
      }
      case "Markdown":
      case "Text":
      case "Caption":
      case "Label": {
        const t = typeof p["text"] === "string" ? displayCardRefs(p["text"]).trim() : "";
        if (t) lines.push(t);
        return;
      }
      case "Quote": {
        const t = typeof p["text"] === "string" ? displayCardRefs(p["text"]).trim() : "";
        if (t) lines.push(t.split("\n").map((line) => `> ${line}`).join("\n"));
        return;
      }
      case "Code": {
        const code = typeof p["code"] === "string" ? p["code"] : "";
        const lang = typeof p["language"] === "string" ? p["language"] : "";
        if (code.trim()) lines.push(`\`\`\`${lang}\n${code.slice(0, 800)}\n\`\`\``);
        return;
      }
      case "Diff": {
        const filename = typeof p["filename"] === "string" ? p["filename"] : "diff";
        webNotes.add(`Code diff (${filename}) - open in Fleet Web UI for full view.`);
        const hunks = typeof p["hunks"] === "string" ? p["hunks"].slice(0, 500) : "";
        if (hunks.trim()) lines.push(`\`\`\`diff\n${hunks}\n\`\`\``);
        return;
      }
      case "Table": {
        const cols = Array.isArray(p["columns"]) ? p["columns"].map((c) => inlineText(c).trim()) : [];
        const rows = Array.isArray(p["rows"]) ? p["rows"] : [];
        const rendered: string[] = [];
        if (cols.some(Boolean)) rendered.push(cols.join(" | "));
        for (const row of rows.slice(0, 12)) {
          const cells = (Array.isArray(row) ? row : [row]).map((c) => inlineText(c).trim());
          if (cells.some(Boolean)) rendered.push(cells.join(" | "));
        }
        if (rendered.length) lines.push(rendered.join("\n"));
        return;
      }
      case "ListItem": {
        const marker = typeof p["marker"] === "string" && p["marker"].trim() ? p["marker"].trim() : "-";
        const title = typeof p["title"] === "string" ? displayCardRefs(p["title"]).trim() : inlineText(p["title"]).trim();
        const description = typeof p["description"] === "string" ? displayCardRefs(p["description"]).trim() : inlineText(p["description"]).trim();
        if (title && description) lines.push(`${marker} **${title}**: ${description}`);
        else if (title) lines.push(`${marker} **${title}**`);
        else if (description) lines.push(`${marker} ${description}`);
        if (p["children"] !== undefined) visit(p["children"]);
        return;
      }
      case "Badge": {
        const t = typeof p["text"] === "string" ? displayCardRefs(p["text"]).trim() : "";
        if (t) lines.push(`[${t}]`);
        return;
      }
      case "Link": {
        const label = typeof p["text"] === "string" && p["text"].trim() ? displayCardRefs(p["text"]).trim() : "Open link";
        const url = typeof p["url"] === "string" ? p["url"].trim() : "";
        if (/^https?:\/\//iu.test(url)) {
          links.push({ label: label.slice(0, 80), url });
          lines.push(`[${label}](${url})`);
        }
        return;
      }
      case "Image":
        webNotes.add("Screenshots/images - open in Fleet Web UI for full resolution.");
        return;
      case "Video":
        webNotes.add("Video walkthrough - open in Fleet Web UI to watch.");
        return;
      case "SecretInput":
        webNotes.add("Secret input required - open in Fleet Web UI to save securely.");
        return;
      case "SecretLink":
        webNotes.add("Secret link - open in Fleet Web UI to launch.");
        return;
      case "CardEmbed":
        if (p["id"] !== undefined) lines.push(`Card ${cardLabel(cardKey(String(p["id"])))}`);
        return;
      case "RadioGroup":
      case "Select":
      case "SegmentedControl": {
        const stateVar = bindingTarget(p["value"]);
        const options = normalizeOptions(p["options"]);
        if (!stateVar || !options.length) return;
        const label = typeof p["label"] === "string" && p["label"].trim()
          ? displayCardRefs(p["label"]).trim()
          : typeof p["placeholder"] === "string" && p["placeholder"].trim()
            ? displayCardRefs(p["placeholder"]).trim()
            : stateVar.replace(/^\$/u, "");
        const currentRaw = values[stateVar];
        const currentValue = currentRaw === undefined || currentRaw === null ? undefined : String(currentRaw);
        const currentLabel = options.find((opt) => opt.value === currentValue)?.label;
        lines.push(`**${label}**: ${currentLabel ?? "(choose below)"}`);
        selects.push({ stateVar, label, placeholder: label.slice(0, 150), options, currentValue });
        return;
      }
      case "Checkbox": {
        const stateVar = bindingTarget(p["checked"]);
        const label = typeof p["label"] === "string" ? displayCardRefs(p["label"]).trim() : stateVar ?? "Option";
        const checked = stateVar ? Boolean(values[stateVar]) : Boolean(p["checked"]);
        lines.push(`${checked ? "[x]" : "[ ]"} ${label}`);
        return;
      }
      case "Input":
      case "TextArea": {
        const stateVar = bindingTarget(p["value"]);
        const label = typeof p["label"] === "string" && p["label"].trim()
          ? displayCardRefs(p["label"]).trim()
          : typeof p["placeholder"] === "string" && p["placeholder"].trim()
            ? displayCardRefs(p["placeholder"]).trim()
            : (stateVar ?? "Note").replace(/^\$/u, "");
        const currentValue = stateVar && typeof values[stateVar] === "string" ? values[stateVar] : "";
        if (stateVar) {
          textFields.push({
            stateVar,
            label: label.slice(0, 45),
            placeholder: typeof p["placeholder"] === "string" ? p["placeholder"].slice(0, 100) : undefined,
            multiline: el.typeName === "TextArea",
            currentValue,
          });
        }
        return;
      }
      case "Button": {
        const label = typeof p["label"] === "string" && p["label"].trim() ? displayCardRefs(p["label"]).trim().slice(0, 80) : "Submit";
        const action = p["action"] as { steps?: Array<Record<string, unknown>> } | undefined;
        const steps = Array.isArray(action?.steps) ? action.steps : [];
        const openUrlStep = steps.find((step) => step["type"] === "open_url" && typeof step["url"] === "string");
        if (openUrlStep && /^https?:\/\//iu.test(String(openUrlStep["url"]))) {
          links.push({ label, url: String(openUrlStep["url"]) });
          return;
        }
        const replyStep = steps.find((step) => step["type"] === "continue_conversation");
        if (replyStep) {
          const message = typeof replyStep["message"] === "string" && replyStep["message"].trim() ? replyStep["message"].trim() : label;
          buttons.push({
            index: buttons.length,
            label,
            style: buttonStyle(p["variant"], p["color"]),
            message,
            context: replyStep["context"],
            disabled: Boolean(p["disabled"]),
          });
        }
        return;
      }
      default:
        if (p["children"] !== undefined) visit(p["children"]);
        if (p["items"] !== undefined) visit(p["items"]);
    }
  };

  visit(root);
  if (card.attachments.length > 0 && !webNotes.size) {
    webNotes.add(`${card.attachments.length} attachment(s) - open in Fleet Web UI to inspect.`);
  }
  return {
    markdown: lines.join("\n\n").replace(/\n{3,}/gu, "\n\n").trim(),
    selects,
    buttons,
    links,
    textFields,
    webOnlyNotes: [...webNotes],
  };
}

export function renderCardForDiscord(
  card: Card,
  fleetBaseUrl: string | null,
  opts?: { readonly stateOverride?: Record<string, unknown>; readonly resolvedNote?: string },
): { readonly embeds: Record<string, unknown>[]; readonly components: Record<string, unknown>[] } {
  const parsed = extractCardUi(card, opts?.stateOverride);
  const promptId = card.cardUi?.promptId ?? "none";
  const now = Date.now();
  const isArchived = Boolean(opts?.resolvedNote);
  const isHeldByCaptain = !isArchived && card.state === "held" && card.holder === "captain";
  const isSnoozed = isHeldByCaptain && card.snoozeUntil !== null && card.snoozeUntil > now;
  const isActive = isHeldByCaptain && !isSnoozed;
  const isSuperseded = isArchived && card.state === "held";
  const cardUrl = fleetBaseUrl
    ? `${fleetBaseUrl.replace(/\/+$/u, "")}/${card.cardUi?.browserHandoff ? "#browser" : `#card/${encodeURIComponent(card.id)}`}`
    : null;

  const statusTag = isActive
    ? "Action needed"
    : isSnoozed
      ? `Snoozed until ${new Date(card.snoozeUntil!).toLocaleString()}`
      : opts?.resolvedNote ?? (card.state === "done" ? "Done" : card.state === "canceled" ? "Canceled" : "Handled");

  const color = isActive ? 0x3b82f6 : isSnoozed ? 0xf59e0b : card.state === "canceled" || isSuperseded ? 0x64748b : 0x22c55e;

  const uniqueLinks: ExtractedLinkButton[] = [];
  const seenUrls = new Set<string>(cardUrl ? [cardUrl] : []);
  for (const link of parsed.links) {
    if (seenUrls.has(link.url)) continue;
    seenUrls.add(link.url);
    uniqueLinks.push(link);
  }
  const toLinkButton = (link: ExtractedLinkButton): Record<string, unknown> => ({
    type: 2,
    style: 5,
    label: link.label.slice(0, 80),
    url: link.url,
  });

  const components: Record<string, unknown>[] = [];
  const placedLinkUrls = new Set<string>();
  const appendButtonRows = (rows: Record<string, unknown>[][], extraLinks: readonly ExtractedLinkButton[]) => {
    for (const row of rows) {
      if (row.length > 0 && components.length < 5) {
        components.push({ type: 1, components: row.slice(0, 5) });
      }
    }
    const remaining = [...extraLinks];
    while (remaining.length > 0) {
      const last = components.at(-1);
      const lastList = last && Array.isArray(last["components"]) && last["components"][0] && (last["components"][0] as Record<string, unknown>)["type"] === 2
        ? (last["components"] as Record<string, unknown>[])
        : null;
      if (lastList && lastList.length < 5) {
        const next = remaining.shift()!;
        lastList.push(toLinkButton(next));
        placedLinkUrls.add(next.url);
        continue;
      }
      if (components.length >= 5) break;
      const batch = remaining.splice(0, 5);
      for (const item of batch) placedLinkUrls.add(item.url);
      components.push({ type: 1, components: batch.map(toLinkButton) });
    }
  };

  if (isActive && !card.cardUi?.browserHandoff) {
    for (const sel of parsed.selects.slice(0, 3)) {
      components.push({
        type: 1,
        components: [{
          type: 3,
          custom_id: `fleet:sel:${card.id}:${promptId}:${sel.stateVar}`.slice(0, 100),
          placeholder: sel.placeholder,
          options: sel.options.map((opt) => ({
            label: opt.label,
            value: opt.value,
            ...(opt.description ? { description: opt.description } : {}),
            default: opt.value === sel.currentValue,
          })),
        }],
      });
    }

    const actionButtons: Record<string, unknown>[] = parsed.buttons.slice(0, 5).map((btn) => ({
      type: 2,
      style: btn.style,
      label: btn.label,
      custom_id: `fleet:btn:${card.id}:${promptId}:${btn.index}`.slice(0, 100),
      ...(btn.disabled ? { disabled: true } : {}),
    }));

    const utilityButtons: Record<string, unknown>[] = [
      { type: 2, style: 2, label: parsed.textFields.length ? "Reply / Fill note" : "Reply", custom_id: `fleet:reply:${card.id}:${promptId}`.slice(0, 100) },
      { type: 2, style: 2, label: "Snooze", custom_id: `fleet:snooze:${card.id}`.slice(0, 100) },
      ...(cardUrl ? [{ type: 2, style: 5, label: "Open in Fleet", url: cardUrl }] : []),
    ];

    if (actionButtons.length > 0 && actionButtons.length + utilityButtons.length <= 5) {
      appendButtonRows([[...actionButtons, ...utilityButtons]], uniqueLinks);
    } else {
      appendButtonRows([actionButtons, utilityButtons], uniqueLinks);
    }
  } else if (isSnoozed) {
    const row: Record<string, unknown>[] = [
      { type: 2, style: 1, label: "Unsnooze", custom_id: `fleet:unsnooze:${card.id}`.slice(0, 100) },
      ...(cardUrl ? [{ type: 2, style: 5, label: "Open in Fleet", url: cardUrl }] : []),
    ];
    appendButtonRows([row], uniqueLinks);
  } else if (isSuperseded) {
    if (cardUrl) components.push({ type: 1, components: [{ type: 2, style: 5, label: "Open in Fleet", url: cardUrl }] });
  } else {
    const row: Record<string, unknown>[] = cardUrl ? [{ type: 2, style: 5, label: "Open in Fleet", url: cardUrl }] : [];
    appendButtonRows(row.length ? [row] : [], uniqueLinks);
  }

  const extraParts: string[] = [];
  if (card.prUrl) extraParts.push(`PR: ${card.prUrl}`);
  if (parsed.webOnlyNotes.length) extraParts.push(parsed.webOnlyNotes.map((n) => `- ${n}`).join("\n"));
  if (parsed.selects.length > 3) extraParts.push(`- ${parsed.selects.length - 3} more choice(s) available in Fleet Web UI.`);
  if (!isSuperseded) {
    const overflowLinks = uniqueLinks.filter((l) => !placedLinkUrls.has(l.url) && !parsed.markdown.includes(l.url));
    if (overflowLinks.length) extraParts.push(overflowLinks.map((l) => `- [${l.label}](${l.url})`).join("\n"));
  }

  let description = [parsed.markdown, ...extraParts].filter(Boolean).join("\n\n").trim();
  if (description.length > DISCORD_EMBED_DESC_LIMIT) {
    description = `${description.slice(0, DISCORD_EMBED_DESC_LIMIT - 40).trimEnd()}\n\n... (open in Fleet Web UI for full card)`;
  }

  const embed: Record<string, unknown> = {
    title: `${cardLabel(card.id)} - ${displayCardRefs(card.title)}`.slice(0, 256),
    description: description || displayCardRefs(card.body || "(no details)").slice(0, DISCORD_EMBED_DESC_LIMIT),
    color,
    footer: { text: isActive ? `${statusTag} - Use the controls below or reply to this message` : statusTag },
  };
  if (cardUrl) embed["url"] = cardUrl;

  return { embeds: [embed], components };
}

export function buildCardReplyModal(card: Card): Record<string, unknown> {
  const promptId = card.cardUi?.promptId ?? "none";
  const parsed = extractCardUi(card);
  const rows: Record<string, unknown>[] = [];
  for (const field of parsed.textFields.slice(0, 4)) {
    rows.push({
      type: 1,
      components: [{
        type: 4,
        custom_id: `state:${field.stateVar}`.slice(0, 100),
        label: field.label.slice(0, 45),
        style: field.multiline ? 2 : 1,
        required: false,
        value: field.currentValue.slice(0, 4000),
        ...(field.placeholder ? { placeholder: field.placeholder.slice(0, 100) } : {}),
      }],
    });
  }
  rows.push({
    type: 1,
    components: [{
      type: 4,
      custom_id: "reply",
      label: parsed.textFields.length ? "Reply / decision note (optional)" : "Reply to First Mate",
      style: 2,
      required: parsed.textFields.length === 0,
      placeholder: "Type your answer or feedback...",
    }],
  });
  return {
    title: `Reply to ${cardLabel(card.id)}`.slice(0, 45),
    custom_id: `fleet:modal:${card.id}:${promptId}`.slice(0, 100),
    components: rows.slice(0, 5),
  };
}

export function chunkDiscordText(raw: string, max = DISCORD_MSG_LIMIT): string[] {
  const text = raw.trim();
  if (!text) return [];
  if (text.length <= max) return [text];

  const chunks: string[] = [];
  let buf: string[] = [];
  let bufLen = 0;
  let openFence: string | null = null;

  const pushChunk = (body: string) => {
    if (body.trim()) chunks.push(body);
  };

  const flush = () => {
    if (!buf.length) return;
    pushChunk(openFence ? `${buf.join("\n")}\n\`\`\`` : buf.join("\n"));
    buf = [];
    bufLen = 0;
  };

  const startBuf = () => {
    if (buf.length === 0 && openFence) {
      buf.push(openFence);
      bufLen = openFence.length;
    }
  };

  for (const line of text.split("\n")) {
    const fenceMatch = /^```([^\s`]*)/u.exec(line.trim());
    const isClosingFence = Boolean(openFence && fenceMatch);
    const isOpeningFence = Boolean(!openFence && fenceMatch);

    if (isClosingFence) {
      const addLen = buf.length ? 1 + line.length : line.length;
      if (buf.length > 0 && bufLen + addLen <= max) {
        buf.push(line);
        bufLen += addLen;
      } else {
        flush();
      }
      openFence = null;
      continue;
    }

    const closeReserve = openFence || isOpeningFence ? 4 : 0;
    startBuf();
    const addLen = buf.length ? 1 + line.length : line.length;
    if (bufLen + addLen + closeReserve <= max) {
      buf.push(line);
      bufLen += addLen;
      if (isOpeningFence) openFence = `\`\`\`${fenceMatch![1] ?? ""}`;
      continue;
    }

    if (buf.length > (openFence ? 1 : 0)) {
      flush();
      startBuf();
    }

    const prefixLen = openFence ? openFence.length + 1 : 0;
    const step = Math.max(1, max - prefixLen - closeReserve);
    if (line.length <= step) {
      startBuf();
      const nextAddLen = buf.length ? 1 + line.length : line.length;
      buf.push(line);
      bufLen += nextAddLen;
      if (isOpeningFence) openFence = `\`\`\`${fenceMatch![1] ?? ""}`;
      continue;
    }

    buf = [];
    bufLen = 0;
    const lineFence = isOpeningFence ? `\`\`\`${fenceMatch![1] ?? ""}` : null;
    for (let i = 0; i < line.length; i += step) {
      const slice = line.slice(i, i + step);
      pushChunk(openFence ? `${openFence}\n${slice}\n\`\`\`` : slice);
    }
    if (lineFence) openFence = lineFence;
  }

  if (buf.length > (openFence ? 1 : 0)) flush();
  return chunks;
}

export function extractLocalMediaPaths(text: string, fleetHome: string): { readonly clean: string; readonly files: readonly string[] } {
  const blockedDirs = [
    resolve(fleetHome, "secrets"),
    resolve(homedir(), ".ssh"),
    resolve(homedir(), ".aws"),
    resolve(homedir(), ".gnupg"),
  ];
  const files: string[] = [];
  const seen = new Set<string>();

  const consider = (candidate: string | undefined): boolean => {
    if (!candidate) return false;
    const p = candidate.trim();
    if (!p.startsWith("/") || !UPLOADABLE_EXT.test(p)) return false;
    if (blockedDirs.some((dir) => isInsideDir(p, dir))) return false;
    if (seen.has(p)) return true;
    try {
      if (!existsSync(p)) return false;
      const st = statSync(p);
      if (!st.isFile() || st.size <= 0 || st.size > DISCORD_MAX_UPLOAD_BYTES) return false;
    } catch { return false; }
    seen.add(p);
    files.push(p);
    return true;
  };

  const lines = text.split("\n").map((line) => {
    const media = /^\s*MEDIA:\s*(\/\S+)\s*$/u.exec(line);
    if (media && consider(media[1])) return null;
    return line.replace(/!\[[^\]]*\]\((\/[^)\s]+)\)/gu, (whole, p: string) => (consider(p) ? "" : whole));
  });

  const clean = lines
    .filter((line): line is string => line !== null)
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
  return { clean, files: files.slice(0, 4) };
}

export function formatAssistantMessageForDiscord(msg: ChatMessage, fleetHome: string): { readonly text: string; readonly files: readonly string[] } {
  const raw = displayCardRefs(chatCopyText(msg)).trim();
  const { clean, files } = extractLocalMediaPaths(raw, fleetHome);
  return { text: clean, files };
}
