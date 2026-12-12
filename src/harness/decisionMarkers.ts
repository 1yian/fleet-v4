import type { Heading, Paragraph } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

const markdown = unified().use(remarkParse).use(remarkGfm);
const markerLine = /(?<=^|[\r\n])\[\[card:(c-[a-z0-9]+(?:-[a-z0-9]+)*)\]\](?=$|[\r\n])/gu;
const candidates = (text: string) => [...text.matchAll(markerLine)].map((m) => ({ start: m.index, end: m.index + m[0].length, cardId: m[1]! }));
type Marker = ReturnType<typeof candidates>[number];
const containsMarker = (block: Heading | Paragraph, { start, end }: Marker) => block.children.some((node) => node.type === "text" && node.position && start >= node.position.start.offset! && end <= node.position.end.offset!);

export function parseDecisionMarkers(text: string) {
  let markers = candidates(text);
  if (!markers.length) return { text, markers };

  let blocks = markdown.parse(text).children;
  const separators = markers.filter((marker) => blocks.some((block) => block.type === "heading" && block.depth === 2
    && block.position && /^\r?\n {0,3}-{3,}[ \t]*$/u.test(text.slice(marker.end, block.position.end.offset)) && containsMarker(block, marker)));
  if (separators.length) {
    for (const { end } of separators.reverse()) text = text.slice(0, end) + "\n" + text.slice(end);
    markers = candidates(text);
    blocks = markdown.parse(text).children;
  }
  return { text, markers: markers.filter((marker) => blocks.some((block) => block.type === "paragraph" && containsMarker(block, marker))) };
}
