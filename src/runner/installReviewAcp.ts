import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { resolveFleetHome } from "../config/home.ts";

export async function installReviewAcp() {
  const file = join(process.env.NM_HOME || join(homedir(), ".no-mistakes"), "config.yaml");
  const socket = join(resolveFleetHome(), "review", "acp.sock");
  const nc = Bun.which("nc");
  if (!nc || /\s/u.test(nc + socket)) throw Error("Fleet review requires nc and paths without spaces.");
  await new Promise<void>((resolve, reject) => {
    const probe = connect(socket, () => { probe.destroy(); resolve(); });
    probe.once("error", () => reject(Error("Enable this host in Fleet reviewAcpHosts and start Fleet before installing the pilot.")));
  });
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw Error("Expected an existing no-mistakes config.yaml file.");
  const original = readFileSync(file, "utf8"), doc = parseDocument(original);
  if (doc.errors.length) throw Error("Cannot parse no-mistakes config.yaml.");
  const configured = doc.get("acpx_path") ?? "acpx";
  const acpx = typeof configured === "string" && Bun.which(configured);
  if (!acpx) throw Error("Install acpx 0.27.1 on the no-mistakes PATH first.");
  if (!doc.has("acpx_path")) doc.set("acpx_path", acpx);
  const target = ["acp_registry_overrides", "fleet"], command = `${nc} -U ${socket}`;
  if (doc.hasIn(target) && doc.getIn(target) !== command) throw Error("An unrelated acp:fleet command already exists.");
  doc.setIn(target, command);
  const roles = ["repository_overrides", "https://github.com/1yian/fleet-v4.git", "review_agents"];
  for (const [role, tier] of [["reviewer", "reviewer"], ["fixer", "nm-fixer"]] as const) {
    const path = [...roles, role];
    if (doc.hasIn(path)) {
      if (doc.getIn([...path, "agent"]) !== "acp:fleet" || doc.getIn([...path, "model"]) !== `tier/${tier}`) throw Error(`An explicit Fleet ${role} already exists. Merge the pilot manually.`);
    } else doc.setIn(path, { agent: "acp:fleet", model: `tier/${tier}` });
  }
  const updated = doc.toString();
  if (updated === original) return;
  const stage = `${file}.${crypto.randomUUID()}`, tmp = join(stage, "config.yaml");
  mkdirSync(stage, { mode: 0o700 });
  try {
    writeFileSync(tmp, updated, { mode: 0o600, flag: "wx" });
    const validation = Bun.spawnSync(["no-mistakes", "doctor"], { cwd: stage, env: { ...process.env, NO_COLOR: "1", NM_HOME: stage }, timeout: 30_000, stdout: "pipe", stderr: "pipe" });
    if (!/✓\s+gate validation\s/u.test(validation.stdout.toString())) throw Error("Gate validation failed. Check no-mistakes doctor and conflicting repository overrides.");
    if (readFileSync(file, "utf8") !== original) throw Error("Concurrent no-mistakes config edit. Try again.");
    renameSync(tmp, file);
  } finally { rmSync(stage, { force: true, recursive: true }); }
}
