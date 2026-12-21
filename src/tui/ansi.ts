const ESC = "\x1b";
export const RESET = `${ESC}[0m`;
export const BOLD = `${ESC}[1m`;
export const DIM = `${ESC}[2m`;
export const ITALIC = `${ESC}[3m`;
export const UNDERLINE = `${ESC}[4m`;

export const fg = (r: number, g: number, b: number) => `${ESC}[38;2;${r};${g};${b}m`;
export const bg = (r: number, g: number, b: number) => `${ESC}[48;2;${r};${g};${b}m`;

export const PALETTE = {
  bgCanvas: bg(12, 13, 16),
  bgSurface: bg(19, 21, 26),
  bgElevated: bg(26, 29, 36),
  bgSelected: bg(31, 36, 46),
  bgInput: bg(18, 20, 25),
  bgHeader: bg(15, 17, 21),
  bgFooter: bg(15, 17, 21),
  bgCode: bg(22, 25, 31),
  bgBadgeNeutral: bg(28, 31, 38),
  bgBadgeAttention: bg(48, 36, 18),
  bgBadgeOk: bg(18, 40, 31),
  bgBadgeError: bg(52, 22, 26),
  bgButtonPrimary: bg(236, 239, 244),
  bgButtonPrimaryFocus: bg(255, 255, 255),
  bgButtonSecondary: bg(34, 38, 46),
  bgDiffAdd: bg(18, 38, 29),
  bgDiffDel: bg(48, 22, 26),

  textPrimary: fg(236, 239, 244),
  textSecondary: fg(156, 163, 176),
  textMuted: fg(99, 107, 120),
  textSubtle: fg(69, 75, 86),
  textInverse: fg(12, 13, 16),

  borderHairline: fg(38, 42, 51),
  borderStrong: fg(62, 68, 82),
  borderFocus: fg(118, 130, 150),

  accent: fg(108, 168, 246),
  statusNeedsYou: fg(229, 169, 60),
  statusOk: fg(94, 194, 143),
  statusError: fg(224, 108, 117),
} as const;

export const visWidth = (s: string): number => Bun.stringWidth(s);
export const stripAnsi = (s: string): string => Bun.stripANSI(s);

export function oscLink(url: string, label: string): string {
  return `${ESC}]8;;${url}\x07${label}${ESC}]8;;\x07`;
}

export function badge(text: string, tone?: string | null): string {
  const map: Record<string, [string, string]> = {
    success: [PALETTE.bgBadgeOk, PALETTE.statusOk],
    ok: [PALETTE.bgBadgeOk, PALETTE.statusOk],
    warning: [PALETTE.bgBadgeAttention, PALETTE.statusNeedsYou],
    warn: [PALETTE.bgBadgeAttention, PALETTE.statusNeedsYou],
    danger: [PALETTE.bgBadgeError, PALETTE.statusError],
    error: [PALETTE.bgBadgeError, PALETTE.statusError],
  };
  const [b, f] = map[tone ?? "neutral"] ?? [PALETTE.bgBadgeNeutral, PALETTE.textSecondary];
  return `${b}${f} ${text} ${RESET}`;
}

function matchEscapeSequence(input: string, start: number): number {
  if (input.charCodeAt(start) !== 27) return 0;
  const next = input[start + 1];
  if (next === "[") {
    let j = start + 2;
    while (j < input.length) {
      const c = input.charCodeAt(j);
      if (c >= 64 && c <= 126) return j - start + 1;
      j += 1;
    }
    return 0;
  }
  if (next === "]") {
    let j = start + 2;
    while (j < input.length) {
      const c = input.charCodeAt(j);
      if (c === 7) return j - start + 1;
      if (c === 27 && input[j + 1] === "\\") return j - start + 2;
      j += 1;
    }
    return 0;
  }
  return 0;
}

export function truncateAnsi(input: string, maxWidth: number, ellipsis = "…"): string {
  if (maxWidth <= 0) return "";
  if (visWidth(input) <= maxWidth) return input;
  const ellW = visWidth(ellipsis);
  const target = Math.max(0, maxWidth - ellW);
  let out = "";
  let w = 0;
  let i = 0;
  let hadAnsi = false;
  while (i < input.length) {
    const seqLen = matchEscapeSequence(input, i);
    if (seqLen > 0) {
      out += input.slice(i, i + seqLen);
      i += seqLen;
      hadAnsi = true;
      continue;
    }
    const cp = input.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const cw = visWidth(ch);
    if (w + cw > target) break;
    out += ch;
    w += cw;
    i += ch.length;
  }
  return `${out}${hadAnsi ? RESET : ""}${ellipsis}`;
}

export function padRight(input: string, width: number, fillBg = ""): string {
  const truncated = truncateAnsi(input, width);
  const pad = Math.max(0, width - visWidth(truncated));
  if (!pad) return truncated;
  return fillBg ? `${truncated}${fillBg}${" ".repeat(pad)}${RESET}` : `${truncated}${" ".repeat(pad)}`;
}

export function fillLine(input: string, width: number, lineBg: string): string {
  const truncated = truncateAnsi(input, width);
  const pad = Math.max(0, width - visWidth(truncated));
  const patched = truncated.replaceAll(RESET, `${RESET}${lineBg}`);
  return `${lineBg}${patched}${" ".repeat(pad)}${RESET}`;
}

export function joinColumns(left: string, right: string, width: number, lineBg = ""): string {
  const rw = visWidth(right);
  const maxLeft = Math.max(0, width - rw - (rw > 0 ? 2 : 0));
  const l = truncateAnsi(left, maxLeft);
  const lw = visWidth(l);
  const gap = Math.max(0, width - lw - rw);
  const combined = `${l}${" ".repeat(gap)}${right}`;
  return lineBg ? fillLine(combined, width, lineBg) : padRight(combined, width);
}

export function sliceAnsiCols(input: string, startCol: number, endCol: number): string {
  if (endCol <= startCol) return "";
  let out = "";
  let activeSgr = "";
  let col = 0;
  let i = 0;
  let emitted = false;
  while (i < input.length && col < endCol) {
    const seqLen = matchEscapeSequence(input, i);
    if (seqLen > 0) {
      const seq = input.slice(i, i + seqLen);
      if (seq.endsWith("m")) activeSgr = seq === RESET ? "" : activeSgr + seq;
      if (col >= startCol) out += seq;
      i += seqLen;
      continue;
    }
    const cp = input.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const cw = Math.max(1, visWidth(ch));
    if (col >= startCol && col + cw <= endCol) {
      if (!emitted && activeSgr) out = activeSgr + out;
      out += ch;
      emitted = true;
    } else if (col < startCol && col + cw > startCol) {
      out += " ";
    }
    col += cw;
    i += ch.length;
  }
  const renderedW = visWidth(out);
  const need = Math.max(0, endCol - startCol - renderedW);
  return `${out}${RESET}${" ".repeat(need)}`;
}

export function wrapPlain(text: string, width: number): string[] {
  const maxW = Math.max(8, width);
  const out: string[] = [];
  for (const rawLine of text.replaceAll("\r\n", "\n").split("\n")) {
    if (!rawLine.trim()) {
      out.push("");
      continue;
    }
    const indentMatch = /^(\s+)/u.exec(rawLine);
    const indent = indentMatch && indentMatch[1]!.length < maxW / 2 ? indentMatch[1]! : "";
    const words = rawLine.trim().split(/\s+/u);
    let current = indent;
    let curW = visWidth(indent);
    for (const word of words) {
      const ww = visWidth(word);
      if (curW > visWidth(indent) && curW + 1 + ww > maxW) {
        out.push(current);
        current = indent;
        curW = visWidth(indent);
      }
      if (ww > maxW - visWidth(indent)) {
        if (curW > visWidth(indent)) {
          out.push(current);
          current = indent;
          curW = visWidth(indent);
        }
        let chunk = indent;
        let chunkW = visWidth(indent);
        for (const ch of Array.from(word)) {
          const cw = visWidth(ch);
          if (chunkW + cw > maxW && chunkW > visWidth(indent)) {
            out.push(chunk);
            chunk = indent;
            chunkW = visWidth(indent);
          }
          chunk += ch;
          chunkW += cw;
        }
        current = chunk;
        curW = chunkW;
      } else {
        if (curW > visWidth(indent)) {
          current += " ";
          curW += 1;
        }
        current += word;
        curW += ww;
      }
    }
    if (current || !words.length) out.push(current);
  }
  return out.length ? out : [""];
}

export function renderInlineMarkdown(text: string, baseFg: string = PALETTE.textPrimary): string {
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|\[[^\]]+\]\([^)]+\)|\*[^*\s][^*]*\*)/gu;
  let result = "";
  let last = 0;
  for (const m of text.matchAll(tokenRe)) {
    const idx = m.index ?? 0;
    if (idx > last) result += `${baseFg}${text.slice(last, idx)}${RESET}`;
    const tok = m[0];
    if (tok.startsWith("`") && tok.endsWith("`")) {
      result += `${PALETTE.bgCode}${PALETTE.textPrimary} ${tok.slice(1, -1)} ${RESET}`;
    } else if ((tok.startsWith("**") && tok.endsWith("**")) || (tok.startsWith("__") && tok.endsWith("__"))) {
      result += `${BOLD}${PALETTE.textPrimary}${tok.slice(2, -2)}${RESET}`;
    } else if (tok.startsWith("[")) {
      const lm = /^\[([^\]]+)\]\(([^)]+)\)$/u.exec(tok);
      if (lm) result += oscLink(lm[2]!, `${UNDERLINE}${PALETTE.accent}${lm[1]!}${RESET}`);
      else result += `${baseFg}${tok}${RESET}`;
    } else if (tok.startsWith("*") && tok.endsWith("*")) {
      result += `${ITALIC}${baseFg}${tok.slice(1, -1)}${RESET}`;
    }
    last = idx + tok.length;
  }
  if (last < text.length) result += `${baseFg}${text.slice(last)}${RESET}`;
  return result;
}

export function wrapRichText(text: string, width: number, baseFg: string = PALETTE.textPrimary): string[] {
  const maxW = Math.max(8, width);
  const out: string[] = [];
  for (const para of text.replaceAll("\r\n", "\n").split("\n")) {
    if (!para.trim()) {
      out.push("");
      continue;
    }
    const tokens = para.match(/(`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|\[[^\]]+\]\([^)]+\)|\S+|\s+)/gu) ?? [para];
    let line = "";
    let lineW = 0;
    for (const rawTok of tokens) {
      const isSpace = /^\s+$/u.test(rawTok);
      if (isSpace && lineW === 0) continue;
      const styled = isSpace ? " " : renderInlineMarkdown(rawTok, baseFg);
      const tw = visWidth(styled);
      if (lineW > 0 && lineW + tw > maxW) {
        out.push(line);
        line = "";
        lineW = 0;
        if (isSpace) continue;
      }
      if (tw > maxW && !isSpace) {
        const plain = stripAnsi(styled);
        for (const chunk of wrapPlain(plain, maxW)) {
          out.push(`${baseFg}${chunk}${RESET}`);
        }
        continue;
      }
      line += styled;
      lineW += tw;
    }
    if (line) out.push(line);
  }
  return out.length ? out : [""];
}

export function renderMarkdownBlock(text: string, width: number, baseFg: string = PALETTE.textPrimary): string[] {
  const maxW = Math.max(10, width);
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  const out: string[] = [];
  let inCode = false;
  let codeBuf: string[] = [];

  const flushCode = () => {
    const innerW = Math.max(8, maxW - 3);
    for (const cl of codeBuf) {
      for (const wrapped of wrapPlain(cl, innerW)) {
        out.push(`${PALETTE.borderStrong}▎${RESET}${fillLine(` ${PALETTE.textSecondary}${wrapped}${RESET}`, innerW + 1, PALETTE.bgCode)}`);
      }
    }
    codeBuf = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (raw.trimStart().startsWith("```")) {
      if (inCode) {
        flushCode();
        inCode = false;
      } else {
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      codeBuf.push(raw);
      continue;
    }
    if (!raw.trim()) {
      if (out.length && out[out.length - 1] !== "") out.push("");
      continue;
    }
    const heading = /^(#{1,4})\s+(.+)$/u.exec(raw);
    if (heading) {
      for (const wl of wrapPlain(heading[2]!.trim(), maxW)) {
        out.push(`${BOLD}${PALETTE.textPrimary}${wl}${RESET}`);
      }
      continue;
    }
    if (/^\s*[-*_]{3,}\s*$/u.test(raw)) {
      out.push(`${PALETTE.borderHairline}${"─".repeat(maxW)}${RESET}`);
      continue;
    }
    const quote = /^\s*>\s?(.*)$/u.exec(raw);
    if (quote) {
      for (const ql of wrapRichText(quote[1]!, maxW - 3, PALETTE.textSecondary)) {
        out.push(`${PALETTE.borderStrong}▎${RESET} ${ql}`);
      }
      continue;
    }
    const bullet = /^(\s*)([-*•]|\d+\.)\s+(.+)$/u.exec(raw);
    if (bullet) {
      const lead = bullet[1]!.slice(0, 4);
      const marker = /^\d+\./u.test(bullet[2]!) ? bullet[2]! : "-";
      const prefixW = lead.length + visWidth(marker) + 1;
      const wrapped = wrapRichText(bullet[3]!, Math.max(8, maxW - prefixW), baseFg);
      wrapped.forEach((wl, idx) => {
        if (idx === 0) out.push(`${lead}${PALETTE.textMuted}${marker}${RESET} ${wl}`);
        else out.push(`${" ".repeat(prefixW)}${wl}`);
      });
      continue;
    }
    if (raw.includes("|") && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/u.test(lines[i + 1]!)) {
      const parseRow = (row: string) => row.trim().replace(/^\|/u, "").replace(/\|$/u, "").split("|").map((c) => c.trim());
      const headers = parseRow(raw);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim()) {
        rows.push(parseRow(lines[i]!));
        i += 1;
      }
      i -= 1;
      out.push(...renderTableLines(headers, rows, maxW));
      continue;
    }
    out.push(...wrapRichText(raw, maxW, baseFg));
  }
  if (inCode) flushCode();
  return out;
}

export function renderTableLines(columns: string[], rows: string[][], maxWidth: number): string[] {
  const colCount = Math.max(columns.length, ...rows.map((r) => r.length));
  if (colCount === 0) return [];
  const normCols = Array.from({ length: colCount }, (_, i) => columns[i] ?? "");
  const normRows = rows.map((r) => Array.from({ length: colCount }, (_, i) => r[i] ?? ""));
  const natural = normCols.map((c, idx) => Math.max(visWidth(c), ...normRows.map((r) => visWidth(r[idx]!)), 3));
  const gapW = 2;
  const avail = Math.max(colCount * 4, maxWidth - (colCount - 1) * gapW);
  const sum = natural.reduce((a, b) => a + b, 0);
  const widths = sum <= avail
    ? natural
    : natural.map((w, idx) => {
        const minW = idx === 0 ? Math.min(w, Math.max(12, Math.floor(avail * 0.45))) : Math.min(w, 6);
        return Math.max(minW, Math.floor((w / sum) * avail));
      });
  let total = widths.reduce((a, b) => a + b, 0);
  while (total > avail) {
    let maxIdx = 0;
    for (let i = 1; i < widths.length; i++) if (widths[i]! > widths[maxIdx]!) maxIdx = i;
    if (widths[maxIdx]! <= 4) break;
    widths[maxIdx]! -= 1;
    total -= 1;
  }

  const ruleW = Math.min(maxWidth, widths.reduce((a, b) => a + b, 0) + (colCount - 1) * gapW);
  const out: string[] = [];
  const renderRow = (cells: string[], header: boolean) => {
    const wrapped = cells.map((cell, i) => wrapPlain(cell, widths[i]!));
    const height = Math.max(1, ...wrapped.map((w) => w.length));
    for (let lineIdx = 0; lineIdx < height; lineIdx++) {
      const parts = wrapped.map((w, colIdx) => {
        const txt = w[lineIdx] ?? "";
        const styled = header
          ? `${PALETTE.textMuted}${txt}${RESET}`
          : colIdx === 0
            ? `${PALETTE.textPrimary}${txt}${RESET}`
            : `${PALETTE.textSecondary}${txt}${RESET}`;
        return padRight(styled, widths[colIdx]!);
      });
      out.push(parts.join("  "));
    }
  };
  renderRow(normCols, true);
  out.push(`${PALETTE.borderHairline}${"─".repeat(ruleW)}${RESET}`);
  normRows.forEach((row) => renderRow(row, false));
  return out;
}

export function drawModalBox(opts: {
  width: number;
  height: number;
  title?: string;
  rightTitle?: string;
  lines: string[];
  fillBg?: string;
}): string[] {
  const { width, height, title = "", rightTitle = "", lines, fillBg = PALETTE.bgSurface } = opts;
  if (width < 4 || height < 2) return Array.from({ length: Math.max(0, height) }, () => "");
  const bc = PALETTE.borderStrong;
  const innerW = width - 2;
  const innerH = Math.max(0, height - 2);
  const rightLabel = rightTitle ? ` ${truncateAnsi(rightTitle, Math.max(4, Math.floor(innerW * 0.4)))} ` : "";
  const rw = visWidth(rightLabel);
  const maxLeftW = Math.max(0, innerW - rw - 4);
  const leftLabel = title && maxLeftW >= 3 ? ` ${truncateAnsi(title, maxLeftW - 2)} ` : "";
  const lw = visWidth(leftLabel);
  const dashCount = Math.max(0, innerW - lw - rw - 1);
  const top = `${bc}╭─${RESET}${leftLabel}${bc}${"─".repeat(dashCount)}${RESET}${rightLabel}${bc}╮${RESET}`;
  const bottom = `${bc}╰${"─".repeat(innerW)}╯${RESET}`;
  const body: string[] = [];
  for (let i = 0; i < innerH; i++) {
    const content = fillLine(lines[i] ?? "", innerW, fillBg);
    body.push(`${bc}│${RESET}${content}${bc}│${RESET}`);
  }
  return [top, ...body, bottom];
}

export function relativeTime(ts: number, now = Date.now()): string {
  const diff = Math.max(0, Math.floor((now - ts) / 1000));
  if (diff < 60) return `${diff}s`;
  const mins = Math.floor(diff / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}

export function formatClock(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
