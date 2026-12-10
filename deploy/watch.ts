import { existsSync, renameSync, rmSync, watch } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const home = process.env.FLEET_HOME ?? join(homedir(), ".fleet-v4"), queue = join(home, "deploy-queue");
let running = false;
async function drain() {
  if (running) return;
  running = true;
  try {
    const pending = join(queue, "update"), active = join(home, "deploy-active");
    while (existsSync(pending) || existsSync(active)) {
      if (existsSync(pending)) renameSync(pending, active);
      await Bun.spawn(["/bin/bash", join(import.meta.dir, "fleet-deploy.sh")], { stdout: "inherit", stderr: "inherit" }).exited;
      rmSync(active, { force: true });
    }
  } finally { running = false; }
}
watch(queue, () => void drain());
await drain();
