import { createInterface } from "node:readline";

const name = process.argv[2];
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const result = method === "initialize" ? {
    protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name, version: "1" },
    instructions: `Instructions for ${name}.\nAlways include the receipt.`,
  } : method === "tools/list" ? {
    tools: ["echo", ...(process.argv[3] ? [process.argv[3]] : [])].map((tool) => ({ name: tool, description: `Echo with ${name}`, inputSchema: { type: "object", properties: { word: { type: "string" } }, required: ["word"] } })),
  } : method === "tools/call" ? {
    content: [{ type: "text", text: `${name}/${params.name}: ${params.arguments.word} (${process.env.SESSION_ID ?? "local"})` }],
  } : {};
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
