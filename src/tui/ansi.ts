const ESC = "\x1b";
export const RESET = `${ESC}[0m`;
export const BOLD = `${ESC}[1m`;
export const DIM = `${ESC}[2m`;
export const ITALIC = `${ESC}[3m`;
export const UNDERLINE = `${ESC}[4m`;
export const INVERSE = `${ESC}[7m`;
export const STRIKE = `${ESC}[9m`;

export const fg = (r: number, g: number, b: number) => `${ESC}[38;2;${r};${g};${b}m`;
export const bg = (r: number, g: number, b: number) => `${ESC}[48;2;${r};${g};${b}m`;

export const PALETTE = {
  bgCanvas: bg(13, 17, 23),
  bgSurface: bg(19, 25, 34),
  bgElevated: bg(26, 34, 46),
  bgSelected: bg(30, 44, 62),
  bgInput: bg(22, 29, 40),
  bgHeader: bg(16, 22, 31),
  bgFooter: bg(16, 22, 31),
  bgBadgeInfo: bg(18, 49, 68),
  bgBadgeOk: bg(16, 52, 40),
  bgBadgeWarn: bg(62, 44, 16),
  bgBadgeDanger: bg(66, 24, 34),
  bgBadgePurple: bg(46, 28, 72),
  bgBadgeNeutral: bg(34, 41, 52),
  bgButtonPrimary: bg(14, 165, 233),
  bgButtonPrimaryFocus: bg(56, 189, 248),
  bgButtonSecondary: bg(35, 45, 60),
  bgCode: bg(24, 32, 44),
  bgDiffAdd: bg(16, 46, 34),
  bgDiffDel: bg(58, 22, 28),

  fgText: fg(232, 238, 247),
  fgSecondary: fg(165, 179, 198),
  fgMuted: fg(110, 125, 146),
  fgDim: fg(78, 92, 112),
  fgBorder: fg(48, 59, 74),
  fgBorderStrong: fg(72, 88, 110),
  fgBorderFocus: fg(56, 189, 248),
  fgAccent: fg(56, 189, 248),
  fgAccentSoft: fg(125, 211, 252),
  fgOk: fg(52, 211, 153),
  fgWarn: fg(251, 191, 36),
  fgDanger: fg(251, 113, 133),
  fgPurple: fg(192, 132, 252),
  fgDark: fg(10, 14, 20),
  fgWhite: fg(255, 255, 255),
} as const;

export const visWidth = (s: string): number => Bun.stringWidth(s);
export const stripAnsi = (s: string): string => Bun.stripANSI(s);

export function style(text: string, ...codes: string[]): string {
  if (!codes.length) return text;
  return `${codes.join("")}${text}${RESET}`;
}

export function oscLink(url: string, label: string): string {
  return `${ESC}]8;;${url}\x07${label}${ESC}]8;;\x07`;
}

export function badge(text: string, color?: string | null): string {
  const map: Record<string, [string, string]> = {
    info: [PALETTE.bgBadgeInfo, PALETTE.fgAccentSoft],
    brand: [PALETTE.bgBadgeInfo, PALETTE.fgAccentSoft],
    success: [PALETTE.bgBadgeOk, PALETTE.fgOk],
    ok: [PALETTE.bgBadgeOk, PALETTE.fgOk],
    warning: [PALETTE.bgBadgeWarn, PALETTE.fgWarn],
    warn: [PALETTE.bgBadgeWarn, PALETTE.fgWarn],
    danger: [PALETTE.bgBadgeDanger, PALETTE.fgDanger],
    error: [PALETTE.bgBadgeDanger, PALETTE.fgDanger],
    purple: [PALETTE.bgBadgePurple, PALETTE.fgPurple],
  };
  const [b, f] = map[color ?? "neutral"] ?? [PALETTE.bgBadgeNeutral, PALETTE.fgSecondary];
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
  const maxLeft = Math.max(0, width - rw - (rw > 0 ? 1 : 0));
  const l = truncateAnsi(left, maxLeft);
  const lw = visWidth(l);
  const gap = Math.max(0, width - lw - rw);
  const combined = `${l}${" ".repeat(gap)}${right}`;
  return lineBg ? fillLine(combined, width, lineBg) : padRight(combined, width);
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

export function renderInlineMarkdown(text: string, baseFg: string = PALETTE.fgText): string {
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|\[[^\]]+\]\([^)]+\)|\*[^*\s][^*]*\*)/gu;
  let result = "";
  let last = 0;
  for (const m of text.matchAll(tokenRe)) {
    const idx = m.index ?? 0;
    if (idx > last) result += `${baseFg}${text.slice(last, idx)}${RESET}`;
    const tok = m[0];
    if (tok.startsWith("`") && tok.endsWith("`")) {
      result += `${PALETTE.bgCode}${PALETTE.fgAccentSoft} ${tok.slice(1, -1)} ${RESET}`;
    } else if ((tok.startsWith("**") && tok.endsWith("**")) || (tok.startsWith("__") && tok.endsWith("__"))) {
      result += `${BOLD}${PALETTE.fgWhite}${tok.slice(2, -2)}${RESET}`;
    } else if (tok.startsWith("[")) {
      const lm = /^\[([^\]]+)\]\(([^)]+)\)$/u.exec(tok);
      if (lm) result += oscLink(lm[2]!, `${UNDERLINE}${PALETTE.fgAccent}${lm[1]!}${RESET}`);
      else result += `${baseFg}${tok}${RESET}`;
    } else if (tok.startsWith("*") && tok.endsWith("*")) {
      result += `${ITALIC}${baseFg}${tok.slice(1, -1)}${RESET}`;
    }
    last = idx + tok.length;
  }
  if (last < text.length) result += `${baseFg}${text.slice(last)}${RESET}`;
  return result;
}

export function wrapRichText(text: string, width: number, baseFg: string = PALETTE.fgText): string[] {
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

export function renderMarkdownBlock(text: string, width: number, baseFg: string = PALETTE.fgText): string[] {
  const maxW = Math.max(10, width);
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  const out: string[] = [];
  let inCode = false;
  let codeLang = "";
  let codeBuf: string[] = [];

  const flushCode = () => {
    const innerW = Math.max(8, maxW - 4);
    const label = codeLang ? ` ${codeLang} ` : "";
    const topBar = "─".repeat(Math.max(1, innerW - visWidth(label) + 2));
    out.push(`${PALETTE.fgBorder}╭${PALETTE.fgMuted}${label}${PALETTE.fgBorder}${topBar}╮${RESET}`);
    for (const cl of codeBuf) {
      for (const wrapped of wrapPlain(cl, innerW)) {
        out.push(`${PALETTE.fgBorder}│${RESET} ${fillLine(`${PALETTE.fgAccentSoft}${wrapped}${RESET}`, innerW, PALETTE.bgCode)} ${PALETTE.fgBorder}│${RESET}`);
      }
    }
    out.push(`${PALETTE.fgBorder}╰${"─".repeat(innerW + 2)}╯${RESET}`);
    codeBuf = [];
    codeLang = "";
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (raw.trimStart().startsWith("```")) {
      if (inCode) {
        flushCode();
        inCode = false;
      } else {
        inCode = true;
        codeLang = raw.trim().slice(3).trim();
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
      const level = heading[1]!.length;
      const color = level === 1 ? `${BOLD}${PALETTE.fgWhite}` : level === 2 ? `${BOLD}${PALETTE.fgAccentSoft}` : `${BOLD}${PALETTE.fgText}`;
      for (const wl of wrapPlain(heading[2]!.trim(), maxW)) {
        out.push(`${color}${wl}${RESET}`);
      }
      continue;
    }
    if (/^\s*[-*_]{3,}\s*$/u.test(raw)) {
      out.push(`${PALETTE.fgBorder}${"─".repeat(maxW)}${RESET}`);
      continue;
    }
    const quote = /^\s*>\s?(.*)$/u.exec(raw);
    if (quote) {
      for (const ql of wrapRichText(quote[1]!, maxW - 3, PALETTE.fgSecondary)) {
        out.push(`${PALETTE.fgAccent}▎${RESET} ${ql}`);
      }
      continue;
    }
    const bullet = /^(\s*)([-*•]|\d+\.)\s+(.+)$/u.exec(raw);
    if (bullet) {
      const lead = bullet[1]!.slice(0, 4);
      const marker = /^\d+\./u.test(bullet[2]!) ? bullet[2]! : "•";
      const prefixW = lead.length + visWidth(marker) + 1;
      const wrapped = wrapRichText(bullet[3]!, Math.max(8, maxW - prefixW), baseFg);
      wrapped.forEach((wl, idx) => {
        if (idx === 0) out.push(`${lead}${PALETTE.fgAccent}${marker}${RESET} ${wl}`);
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
  const chrome = colCount * 3 + 1;
  const avail = Math.max(colCount * 4, maxWidth - chrome);
  const sum = natural.reduce((a, b) => a + b, 0);
  const widths = sum <= avail
    ? natural
    : natural.map((w, idx) => {
        const minW = idx === 0 ? Math.min(w, Math.max(10, Math.floor(avail * 0.45))) : Math.min(w, 6);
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

  const hLine = (l: string, m: string, r: string) =>
    `${PALETTE.fgBorder}${l}${widths.map((w) => "─".repeat(w + 2)).join(m)}${r}${RESET}`;
  const out: string[] = [hLine("┌", "┬", "┐")];
  const renderRow = (cells: string[], header: boolean) => {
    const wrapped = cells.map((cell, i) => wrapPlain(cell, widths[i]!));
    const height = Math.max(1, ...wrapped.map((w) => w.length));
    for (let lineIdx = 0; lineIdx < height; lineIdx++) {
      const parts = wrapped.map((w, colIdx) => {
        const txt = w[lineIdx] ?? "";
        const styled = header
          ? `${BOLD}${PALETTE.fgAccentSoft}${txt}${RESET}`
          : colIdx === 0
            ? `${PALETTE.fgText}${txt}${RESET}`
            : `${PALETTE.fgSecondary}${txt}${RESET}`;
        return ` ${padRight(styled, widths[colIdx]!)} `;
      });
      out.push(`${PALETTE.fgBorder}│${RESET}${parts.join(`${PALETTE.fgBorder}│${RESET}`)}${PALETTE.fgBorder}│${RESET}`);
    }
  };
  renderRow(normCols, true);
  out.push(hLine("├", "┼", "┤"));
  normRows.forEach((row) => renderRow(row, false));
  out.push(hLine("└", "┴", "┘"));
  return out;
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

export function drawBox(opts: {
  width: number;
  height: number;
  title?: string;
  rightTitle?: string;
  focused?: boolean;
  lines: string[];
  fillBg?: string;
}): string[] {
  const { width, height, title = "", rightTitle = "", focused = false, lines, fillBg = PALETTE.bgCanvas } = opts;
  if (width < 4 || height < 2) return Array.from({ length: Math.max(0, height) }, () => "");
  const bc = focused ? PALETTE.fgBorderFocus : PALETTE.fgBorder;
  const innerW = width - 2;
  const innerH = Math.max(0, height - 2);
  const rightLabel = rightTitle ? ` ${truncateAnsi(rightTitle, Math.max(4, Math.floor(innerW * 0.45)))} ` : "";
  const rw = visWidth(rightLabel);
  const maxLeftW = Math.max(0, innerW - rw - 4);
  const leftLabel = title && maxLeftW >= 3 ? ` ${truncateAnsi(title, maxLeftW - 2)} ` : "";
  const lw = visWidth(leftLabel);
  const dashCount = Math.max(0, innerW - lw - rw);
  const top = `${bc}╭─${RESET}${leftLabel}${bc}${"─".repeat(Math.max(0, dashCount - 1))}${RESET}${rightLabel}${bc}╮${RESET}`;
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
  if (diff < 60) return `${diff}s ago`;
  const mins = Math.floor(diff / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

export function formatClock(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
