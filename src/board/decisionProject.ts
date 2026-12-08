import type { Card, Initiative } from "./types.ts";

type Project = { readonly id: string; readonly name: string };

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const phrase = (text: string) => ` ${words(text).join(" ")} `;
const mentions = (text: string, name: string) => {
  const term = phrase(name);
  return term.length > 2 && text.includes(term);
};

export function mentionsTaskTitle(text: string, title: string): boolean {
  return words(title).filter(word => word.length >= 4).length >= 2 && mentions(phrase(text), title);
}

function unique(values: readonly (string | null | undefined)[]): string | null {
  const distinct = [...new Set(values.filter((v): v is string => !!v))];
  return distinct.length === 1 ? distinct[0]! : null;
}

export const referencedCards = (text: string): string[] => [...new Set(text.match(/(?<![\w-])c-\d+(?:-[a-z0-9]+)?(?![\w-])/giu)?.map(id => id.toLowerCase()))];

export function decisionProject(input: {
  readonly text: string;
  readonly projects: readonly Project[];
  readonly parent?: Card | null;
  readonly related?: readonly Card[];
  readonly initiative?: Initiative | null;
  readonly initiativeCards?: readonly Card[];
  readonly recent?: readonly Card[];
}): string | null {
  if (input.parent?.project) return input.parent.project;
  const text = phrase(input.text);
  const linked = (input.related ?? []).map(card => card.project).filter(Boolean);
  const named = input.projects.filter(({ id, name }) => {
    if (mentions(text, id) || mentions(text, name)) return true;
    // A versioned product is sometimes mentioned without its version in release decisions.
    const shortName = name.replace(/\s+v\d+$/iu, "");
    return shortName !== name && mentions(text, `landed ${shortName} changes`);
  }).map(p => p.id);
  if (linked.length || named.length) return unique([...linked, ...named]);

  const initiative = input.initiative;
  if (initiative) {
    const scope = phrase(`${initiative.title}\n${initiative.summary}`);
    const namedByInitiative = input.projects.filter(({ id, name }) => mentions(scope, id) || mentions(scope, name)).map(p => p.id);
    const peers = (input.initiativeCards ?? []).filter(card => card.project);
    const candidates = [...namedByInitiative, ...peers.map(card => card.project)];
    if (candidates.length) {
      const recentPeer = input.recent?.find(card => card.project && candidates.includes(card.project) && card.initiativeId === initiative.id);
      return unique(candidates) ?? recentPeer?.project ?? null;
    }
  }

  // A recent touch is not itself evidence. Require a shared phrase from the
  // task title so an unrelated/global question doesn't inherit the last repo.
  return input.recent?.find(card => {
    if (!card.project) return false;
    const title = words(card.title);
    return title.some((word, i) => word.length >= 4 && (title[i + 1]?.length ?? 0) >= 4 && mentions(text, `${word} ${title[i + 1]}`));
  })?.project ?? null;
}

export function mentionedInitiative(text: string, initiatives: readonly Initiative[]): string | null {
  const normalized = phrase(text);
  return unique(initiatives.filter(i => mentions(normalized, i.id) || mentions(normalized, i.title)).map(i => i.id));
}
