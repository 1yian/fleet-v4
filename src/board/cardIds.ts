export const cardKey = (input: string | number) => String(input).trim().replace(/^(?:#|c-)?(\d+)$/iu, "c-$1");
export const cardLabel = (id: string) => id.replace(/^c-(\d+)$/u, "#$1");

export const displayCardRefs = (text: string) => text.replace(/`[^`]*`|https?:\/\/\S+|(?<![\w./#-])#?c-(\d+)(?![\w/-]|\.\w)/giu, (token, number) => number ? `#${number}` : token);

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
