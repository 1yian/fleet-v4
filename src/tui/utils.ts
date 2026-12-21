import type { CardSnapshot, ChatMessage } from "./types.ts";

export { cardLabel as cardNumber } from "../board/cardIds.ts";

export function formatTime(ts?: number): string {
  if (!ts) return "";
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function formatRelativeAge(ts?: number, now = Date.now()): string {
  if (!ts) return "";
  const sec = Math.max(0, Math.floor((now - ts) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

export function truncateText(input: string, max: number): string {
  const clean = input.replace(/\s+/gu, " ").trim();
  if (max <= 1) return clean.slice(0, Math.max(0, max));
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}

export function isDecision(card: CardSnapshot): boolean {
  return card.state === "held" && card.holder === "captain";
}

export function cardStatusLabel(card: CardSnapshot): string {
  if (card.state === "held" && card.holder === "captain") return "needs you";
  if (card.state === "running") return "running";
  if (card.state === "watching") return "watching";
  if (card.state === "held") return card.holder ? `held (${card.holder})` : "held";
  if (card.state === "queued") return "queued";
  if (card.state === "waiting") return "waiting";
  if (card.state === "done") return "done";
  return card.state;
}

export function isVisibleChatMessage(msg: ChatMessage): boolean {
  if (msg.role === "system" || msg.delivery === "withdrawn" || msg.fleetWake) return false;
  const text = (msg.text ?? "").trim();
  if (!text && !msg.attachments?.length && !msg.ui?.openui && (!msg.tools || msg.tools.length === 0)) return false;
  if (msg.role === "user" && /^\[(?:worker|system|wake|pulse|card-event|timer)/iu.test(text)) return false;
  return true;
}

export function cleanToolLabel(name: string, input?: unknown): string {
  const base = name.replace(/^fleet_/u, "").replaceAll("_", " ");
  if (typeof input === "string") {
    const cleaned = input
      .replace(/--openui\s+[\s\S]*/u, "")
      .replace(/--summary\s+[\s\S]*/u, "")
      .replace(/\s+/gu, " ")
      .trim();
    return cleaned ? `${base}  ${truncateText(cleaned, 56)}` : base;
  }
  if (input && typeof input === "object") {
    const rec = input as Record<string, unknown>;
    const hint = rec["command"] ?? rec["cardId"] ?? rec["id"] ?? rec["path"] ?? rec["title"] ?? rec["query"];
    if (typeof hint === "string" && hint.trim()) {
      const cleaned = hint
        .replace(/--openui\s+[\s\S]*/u, "")
        .replace(/--summary\s+[\s\S]*/u, "")
        .replace(/\s+/gu, " ")
        .trim();
      if (cleaned) return `${base}  ${truncateText(cleaned, 56)}`;
    }
  }
  return base;
}

export function copyToClipboard(text: string): void {
  const b64 = Buffer.from(text, "utf8").toString("base64");
  try {
    process.stdout.write(`\x1b]52;c;${b64}\x07`);
  } catch {}
  try {
    if (process.platform === "darwin") {
      const proc = Bun.spawn(["pbcopy"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
      proc.stdin.write(text);
      proc.stdin.end();
    } else if (process.platform === "linux") {
      const cmd = process.env["WAYLAND_DISPLAY"] ? ["wl-copy"] : ["xclip", "-selection", "clipboard"];
      const proc = Bun.spawn(cmd, { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
      proc.stdin.write(text);
      proc.stdin.end();
    }
  } catch {}
}

export function openExternalUrl(url: string): boolean {
  try {
    const cmd = process.platform === "darwin" ? ["open", url] : ["xdg-open", url];
    Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
    return true;
  } catch {
    return false;
  }
}
