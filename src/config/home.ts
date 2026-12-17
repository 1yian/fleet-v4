import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const expandHome = (raw: string) => (raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : resolve(raw));
export const resolveFleetHome = (explicitHome?: string) => expandHome(explicitHome ?? process.env["FLEET_HOME"] ?? "~/.fleet-v4");
