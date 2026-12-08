import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { VisualBlock, VisualSpec, visualError } from "../../../src/board/visualCatalog.ts";
import { GenerativeUI } from "./GenerativeUI.tsx";

const guide = readFileSync(new URL("../../../prompts/ui-compose.md", import.meta.url), "utf8");
const examples = guide.split("```jsonl\n")[1]!.split("```")[0]!.trim().split("\n").map(line => VisualSpec.parse(JSON.parse(line)));
test("guide covers the catalog", () => {
  expect(examples.map(spec => spec.blocks[0]!.type).sort()).toEqual(VisualBlock.options.map(s => s.shape.type.value).sort());
});
for (const spec of examples) test(`renders guide ${spec.blocks[0]!.type}`, () => {
  const html = renderToStaticMarkup(<GenerativeUI spec={spec}/>);
  expect(html).not.toContain("Unsupported visual");
  expect(html.replace(/<[^>]+>/g, "").trim().length).toBeGreaterThan(0);
});
test("invalid type and nested props identify the location", () => {
  expect(visualError({blocks:[{type:"metric"}]})).toContain("blocks.0.type");
  expect(visualError({blocks:[{type:"metrics",items:[{label:"x",value:1,action:"merge"}]}]})).toContain("blocks.0.items.0");
});
