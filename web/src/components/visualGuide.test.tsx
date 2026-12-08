import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { checkVisualRefs, VisualBlock, VisualSpec, visualError } from "../../../src/board/visualCatalog.ts";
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
test('native references and graphs reject dangling or executable inputs', () => {
  expect(visualError({blocks:[{type:'diagram',nodes:['a'],edges:[{from:'a',to:'b'}]}]})).toContain('known edge endpoints');
  expect(visualError({blocks:[{type:'entity',kind:'card',id:'https://elsewhere'}]})).toBeTruthy();
  const spec = examples.find(s => s.blocks[0]?.type === 'screenshots')!;
  expect(() => checkVisualRefs(spec.blocks,{entity:()=>true,attachment:()=>false})).toThrow('Unavailable attachment');
  const html = renderToStaticMarkup(<GenerativeUI spec={spec}/>);
  expect(html).toContain('Image unavailable'); expect(html).not.toContain('<img');
});
test("stored guide aliases and extra fields render without weakening the write catalog", () => {
  const blocks = [
    { type:"metric", label:"Tests", value:"12 passed" },
    { type:"kv", items:[{ key:"Branch",value:"main",obsolete:true }] },
    { type:"diff", patch:"-before\\n+after" },
    { type:"options", items:[{ id:"go",label:"Explore" }] },
    { type:"tabs", tabs:[{ id:"one",label:"Details",blocks:[
      { type:"code",filename:"retry.ts",code:"retry();",extra:true },
      { type:"archived", label:"Older note" },
    ] }] },
  ];
  const html = renderToStaticMarkup(<GenerativeUI spec={{blocks}}/>);
  for (const value of ["12 passed","Branch","main","-before","+after","Explore","retry.ts","retry();","Older note"]) expect(html).toContain(value);
  expect(html).not.toContain("Unsupported visual");
  expect(html).not.toContain("obsolete"); expect(html).not.toContain("filename");
  for (const block of blocks) expect(visualError({blocks:[block]})).toBeTruthy();
});
test("invalid type and nested props identify the location", () => {
  expect(visualError({blocks:[{type:"metric"}]})).toContain("blocks.0.type");
  expect(visualError({blocks:[{type:"metrics",items:[{label:"x",value:1,action:"merge"}]}]})).toContain("blocks.0.items.0");
});
