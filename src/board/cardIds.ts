import { fromMarkdown } from "mdast-util-from-markdown";

export const cardKey = (input: string | number) => String(input).trim().replace(/^(?:#|c-)?(\d+)$/iu, "c-$1");
export const cardLabel = (id: string) => id.replace(/^c-(\d+)$/u, "#$1");

type MarkdownRoot = ReturnType<typeof fromMarkdown>;
type MarkdownNode = MarkdownRoot | MarkdownRoot["children"][number];

export function displayCardRefs(text: string) {
  if (!/c-\d/iu.test(text)) return text;
  let result = "", cursor = 0, commandEnd = 0;
  const commandTail = /(?:[\t ]|\\\r?\n)+(?:card\b|"card"|'card')(?:\\\r?\n|[^\r\n])*/y;
  function visit(node: MarkdownNode) {
    if (node.type === "linkReference" && node.referenceType !== "full") return;
    if (node.type !== "text") {
      if ("children" in node) node.children.forEach(visit);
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
const listSeparator = /^(?:\]\[[^\]\n]*\])?(?:[\s,;&/`*()[\]]|\band\b|\bor\b)*$/iu;

function githubLinks(text: string) {
  if (!text.includes("[") || !/github\.com\//iu.test(text)) return [];
  const definitions = new Set<string>(), links: { start: number; end: number; reference?: string }[] = [];
  function visit(node: MarkdownNode) {
    if (node.type === "linkReference" || node.type === "link" || node.type === "definition") {
      if (node.type !== "linkReference" && !/^https?:\/\/(?:www\.)?github\.com\//iu.test(node.url)) return;
      if (node.type === "definition") definitions.add(node.identifier);
      const start = node.position?.start.offset, end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) links.push({ start, end, reference: node.type === "linkReference" ? node.identifier : undefined });
    } else if ("children" in node) node.children.forEach(visit);
  }
  visit(fromMarkdown(text));
  return links.filter(({ reference }) => !reference || definitions.has(reference));
}

export function referencedCards(text: string) {
  const ids = new Set<string>(), links = githubLinks(text);
  let externalEnd: number | undefined, linkIndex = 0;
  for (const match of text.matchAll(/(?<![\w/#-])c-\d+(?:-[a-z0-9]+)?(?![\w/-])|(?<![/#-])#\d+(?![\w/-])/giu)) {
    if (externalEnd !== undefined && match.index < externalEnd) continue;
    while (linkIndex < links.length && links[linkIndex]!.end <= match.index) linkIndex++;
    const link = links[linkIndex];
    if (link && link.start <= match.index) { externalEnd = link.end; continue; }
    const token = match[0], end = match.index + token.length;
    if (token.startsWith("#")) {
      const prefix = text.slice(Math.max(0, match.index - 200), match.index);
      const inList = externalEnd !== undefined && listSeparator.test(text.slice(externalEnd, match.index));
      if (inList || externalContext.test(prefix)) {
        externalEnd = end;
        continue;
      }
      if (/\w$/u.test(prefix)) continue;
    }
    ids.add(cardKey(token.toLowerCase()));
  }
  return [...ids];
}
