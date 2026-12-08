import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

const root = resolve(import.meta.dirname, "../../prompts/skills");
const header = z.object({
  name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  description: z.string().min(1).regex(/^[^\r\n]+$/),
  roles: z.array(z.enum(["firstmate", "lane"])).min(1),
});

function readCatalog() {
  return readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(dir => {
    const path = resolve(root, dir.name, "SKILL.md");
    const file = readFileSync(path, "utf8");
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(file);
    if (!match) throw new Error(`Missing skill header: ${path}`);
    const meta = header.parse(parse(match[1]!));
    if (meta.name !== dir.name) throw new Error(`Skill name must match directory: ${path}`);
    return { ...meta, body: file.slice(match[0].length).trim() };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

let catalog: ReturnType<typeof readCatalog> | undefined;
export function mateSkills(mateId: string) {
  catalog ??= readCatalog();
  return catalog.filter(s => s.roles.includes(mateId === "firstmate" ? "firstmate" : "lane"));
}

export function skillListing(mateId: string) {
  return mateSkills(mateId).map(s => `${s.name}: ${s.description}`).join("\n");
}

export function skillPrompt(meta?: { role: string; mateId: string }) {
  const listing = meta?.role === "mate" && skillListing(meta.mateId);
  return listing ? `Before a matching task, read its procedure with \`fleet skill <name>\`:\n${listing}` : undefined;
}
