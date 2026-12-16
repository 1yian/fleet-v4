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
  let result = "", cursor = 0, commandEnd = 0;
  const commandTail = /(?:[\t ]|\\\r?\n)+card\b(?:\\\r?\n|[^\r\n])*/y;
  function visit(node: MarkdownNode) {
    if (node.type === "linkReference" && node.referenceType !== "full") return;
    if (node.type !== "text") {
      node.children?.forEach(visit);
      return;
    }
    const start = node.position?.start.offset, end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    result += text.slice(cursor, start) + text.slice(start, end).replace(
      /\bfleet(?:-worker)?\b|(?:https?:\/\/|www\.)\S+|(?<![\w./#-])#?[cC]-(\d+)(?![\w/-]|\.\w)/gu,
      (token: string, number: string | undefined, offset: number) => {
        if (start + offset < commandEnd) return token;
        if (number) return `#${number}`;
        if (token === "fleet" || token === "fleet-worker") {
          commandTail.lastIndex = start + offset + token.length;
          if (commandTail.test(text)) commandEnd = commandTail.lastIndex;
        }
        return token;
      },
    );
    cursor = end;
  }
  visit(fromMarkdown(text));
  return result + text.slice(cursor);
}

const externalContext = /(?:\b(?:prs?|pull[ -]?requests?|issues?|github|gh|repos?|repositor(?:y|ies)|fix(?:es|ed)?|clos(?:e[sd]?|ing)|resolv(?:e[sd]?|ing)|(?:chat|dispatch) anchor|captain message|captain_msg)\b(?:\s+no\.?)?|[\w.-]+\/[\w.-]+)[\s:=([*,`-]*$/iu;
const listSeparator = /^(?:[\s,;&/`*()[\]]|\band\b|\bor\b)*$/iu;
const githubDestination = /^\]\(https?:\/\/(?:www\.)?github\.com\/[^\s)]+\)/iu;

export function referencedCards(text: string) {
  const ids = new Set<string>();
  let externalEnd: number | undefined;
  for (const match of text.matchAll(/(?<![\w/#-])c-\d+(?:-[a-z0-9]+)?(?![\w/-])|(?<![/#-])#\d+(?![\w/-])/giu)) {
    if (externalEnd !== undefined && match.index < externalEnd) continue;
    const token = match[0], end = match.index + token.length;
    if (token.startsWith("#")) {
      const prefix = text.slice(Math.max(0, match.index - 200), match.index);
      const inList = externalEnd !== undefined && listSeparator.test(text.slice(externalEnd, match.index));
      const destination = githubDestination.exec(text.slice(end));
      if (inList || externalContext.test(prefix) || destination) {
        externalEnd = end + (destination?.[0].length ?? 0);
        continue;
      }
      if (/\w$/u.test(prefix)) continue;
    }
    ids.add(cardKey(token.toLowerCase()));
  }
  return [...ids];
}
