import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { expandHome } from "../config/store.ts";

const root = resolve(import.meta.dirname, "../../prompts/skills");
const roles = ["firstmate", "lane", "worker", "reviewer"] as const;
export type SkillRole = typeof roles[number];
const header = z.object({
  name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  description: z.string().min(1).regex(/^[^\r\n]+$/),
  roles: z.array(z.enum(roles)).min(1).default([...roles]),
});
export interface Skill { name: string; description: string; dir: string }

export function skillsFor(role: SkillRole, sources: readonly string[]): Skill[] {
  const dirs = readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => join(root, e.name));
  const seen = new Set<string>();
  return [...dirs, ...sources.map(expandHome).filter(dir => existsSync(dir))].flatMap(dir => {
    const path = join(dir, "SKILL.md");
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(readFileSync(path, "utf8"));
    if (!match) throw new Error(`Missing skill header: ${path}`);
    const meta = header.parse(parse(match[1]!));
    if (meta.name !== basename(dir)) throw new Error(`Skill name must match directory: ${path}`);
    if (seen.has(meta.name)) throw new Error(`Duplicate skill name: ${meta.name}`);
    seen.add(meta.name);
    return meta.roles.includes(role) ? [{ name: meta.name, description: meta.description, dir: realpathSync(dir) }] : [];
  }).sort((a, b) => a.name.localeCompare(b.name));
}

export function readSkill(skill: Skill, file = "SKILL.md") {
  const path = resolve(skill.dir, file);
  if (!existsSync(path) || !realpathSync(path).startsWith(skill.dir + "/") || !statSync(path).isFile()) return undefined;
  return readFileSync(path, "utf8");
}

export function skillPrompt(skills: readonly Skill[]) {
  return skills.length ? `Before a matching task, read its SKILL.md and follow its instructions:\n${skills.map(s => `${s.name}: ${s.description}\n  ${join(s.dir, "SKILL.md")}`).join("\n")}` : undefined;
}
