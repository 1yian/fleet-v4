export type KeyEvent =
  | { readonly name: "up" | "down" | "left" | "right" | "tab" | "backtab" | "enter" | "shift-enter" | "escape" | "backspace" | "delete" | "pageup" | "pagedown" | "home" | "end" | "wheel-up" | "wheel-down" }
  | { readonly name: "ctrl"; readonly char: string }
  | { readonly name: "char"; readonly char: string };

export function parseKeys(chunk: Buffer | string): KeyEvent[] {
  const str = typeof chunk === "string" ? chunk : chunk.toString("utf8");
  const events: KeyEvent[] = [];
  let i = 0;

  while (i < str.length) {
    const rest = str.slice(i);

    if (rest.startsWith("\x1b[<")) {
      const sgrMouse = /^<(\d+);(\d+);(\d+)([Mm])/u.exec(rest.slice(2));
      if (sgrMouse) {
        const btn = Number(sgrMouse[1]);
        if (btn === 64) events.push({ name: "wheel-up" });
        else if (btn === 65) events.push({ name: "wheel-down" });
        i += 2 + sgrMouse[0].length;
        continue;
      }
    }

    if (rest.startsWith("\x1b[A") || rest.startsWith("\x1bOA")) { events.push({ name: "up" }); i += 3; continue; }
    if (rest.startsWith("\x1b[B") || rest.startsWith("\x1bOB")) { events.push({ name: "down" }); i += 3; continue; }
    if (rest.startsWith("\x1b[C") || rest.startsWith("\x1bOC")) { events.push({ name: "right" }); i += 3; continue; }
    if (rest.startsWith("\x1b[D") || rest.startsWith("\x1bOD")) { events.push({ name: "left" }); i += 3; continue; }
    if (rest.startsWith("\x1b[Z")) { events.push({ name: "backtab" }); i += 3; continue; }
    if (rest.startsWith("\x1b[5~")) { events.push({ name: "pageup" }); i += 4; continue; }
    if (rest.startsWith("\x1b[6~")) { events.push({ name: "pagedown" }); i += 4; continue; }
    if (rest.startsWith("\x1b[3~")) { events.push({ name: "delete" }); i += 4; continue; }
    if (rest.startsWith("\x1b[H") || rest.startsWith("\x1bOH")) { events.push({ name: "home" }); i += 3; continue; }
    if (rest.startsWith("\x1b[F") || rest.startsWith("\x1bOF")) { events.push({ name: "end" }); i += 3; continue; }
    if (rest.startsWith("\x1b[1~") || rest.startsWith("\x1b[7~")) { events.push({ name: "home" }); i += 4; continue; }
    if (rest.startsWith("\x1b[4~") || rest.startsWith("\x1b[8~")) { events.push({ name: "end" }); i += 4; continue; }
    if (rest.startsWith("\x1b[13;2u") || rest.startsWith("\x1b\r")) { events.push({ name: "shift-enter" }); i += rest.startsWith("\x1b\r") ? 2 : 7; continue; }

    if (rest.startsWith("\x1b[")) {
      const otherCsi = /^[0-9;?]*[ -/]*[@-~]/u.exec(rest.slice(2));
      if (otherCsi) {
        i += 2 + otherCsi[0].length;
        continue;
      }
    }

    const ch = str[i]!;
    const code = ch.charCodeAt(0);
    if (ch === "\x1b") { events.push({ name: "escape" }); i += 1; continue; }
    if (ch === "\r") { events.push({ name: "enter" }); i += 1; continue; }
    if (ch === "\n") { events.push({ name: "ctrl", char: "j" }); i += 1; continue; }
    if (ch === "\t") { events.push({ name: "tab" }); i += 1; continue; }
    if (ch === "\x7f" || ch === "\x08") { events.push({ name: "backspace" }); i += 1; continue; }
    if (code >= 1 && code <= 26) {
      events.push({ name: "ctrl", char: String.fromCharCode(code + 96) });
      i += 1;
      continue;
    }
    if (code >= 32) {
      const cp = str.codePointAt(i)!;
      const glyph = String.fromCodePoint(cp);
      events.push({ name: "char", char: glyph });
      i += glyph.length;
      continue;
    }
    i += 1;
  }

  return events;
}
