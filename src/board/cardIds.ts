import { fromMarkdown } from "mdast-util-from-markdown";

export const cardKey = (input: string | number) => String(input).trim().replace(/^(?:#|c-)?(\d+)$/iu, "c-$1");
export const cardLabel = (id: string) => id.replace(/^c-(\d+)$/u, "#$1");

type MarkdownNode = {
  type: string;
  children?: readonly MarkdownNode[];
  position?: ReturnType<typeof fromMarkdown>["position"];
  referenceType?: "shortcut" | "collapsed" | "full";
};

export function displayCardRefs(text: string) {
  if (!/c-\d/iu.test(text)) return text;
  let result = "", cursor = 0;
  function visit(node: MarkdownNode) {
    if (node.type === "linkReference" && node.referenceType !== "full") return;
    if (node.type !== "text") {
      node.children?.forEach(visit);
      return;
    }
    const start = node.position?.start.offset, end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    result += text.slice(cursor, start) + text.slice(start, end).replace(
      /\bfleet(?:-worker)?[\t ]+card\b(?:\\\r?\n|[^\r\n])*|(?:https?:\/\/|www\.)\S+|(?<![\w./#-])#?[cC]-(\d+)(?![\w/-]|\.\w)/gu,
      (token, number) => number ? `#${number}` : token,
    );
    cursor = end;
  }
  visit(fromMarkdown(text));
  return result + text.slice(cursor);
}

const externalContext = /(?:\b(?:prs?|pull[ -]?requests?|issues?|github|gh|repos?|repositor(?:y|ies)|fix(?:es|ed)?|clos(?:e[sd]?|ing)|resolv(?:e[sd]?|ing)|(?:chat|dispatch) anchor|captain message|captain_msg)\b(?:\s+no\.?)?|[\w.-]+\/[\w.-]+)[\s:=([*,`-]*$/iu;
const listSeparator = /^(?:[\s,;&/`*]|and|or)*$/iu;

export function referencedCards(text: string) {
  const ids = new Set<string>();
  let externalEnd: number | undefined;
  for (const match of text.matchAll(/(?<![\w/#-])(?:c-\d+(?:-[a-z0-9]+)?|#\d+)(?![\w/-])/giu)) {
    const token = match[0], end = match.index + token.length;
    if (token.startsWith("#")) {
      const prefix = text.slice(Math.max(0, match.index - 200), match.index);
      const inList = externalEnd !== undefined && listSeparator.test(text.slice(externalEnd, match.index));
      if (inList || externalContext.test(prefix) || /^\]\(https?:\/\/(?:www\.)?github\.com\//iu.test(text.slice(end))) {
        externalEnd = end;
        continue;
      }
    }
    ids.add(cardKey(token.toLowerCase()));
  }
  return [...ids];
}
