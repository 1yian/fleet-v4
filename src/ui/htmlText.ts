export const nonDisplayTags = ["head", "script", "style", "template", "noscript", "defs", "metadata", "title"];

export const hidesText = (style: string) => /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important\s*)?(?:;|$)/iu.test(style);

export function htmlText(source: string): string {
  const visible = new HTMLRewriter()
    .on([...nonDisplayTags, "[hidden]"].join(","), { element: (el) => { el.remove(); } })
    .on("[style]", { element: (el) => { if (hidesText(el.getAttribute("style") ?? "")) el.remove(); } })
    .transform(source);
  const parts: string[] = [];
  let node = "";
  new HTMLRewriter().onDocument({ text(chunk) {
    node += chunk.text;
    if (chunk.lastInTextNode) {
      const text = node.replace(/\s+/gu, " ").trim();
      if (text) parts.push(text);
      node = "";
    }
  } }).transform(visible);
  return parts.join("\n");
}
