import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CardStore } from "../board/store.ts";
import { readInstanceLock, readServiceManager, serviceUrl } from "../daemon.ts";
import { availableBytes, warnBytes } from "./storage.ts";

type Restart = { at: number; pid: number; reason: string; recovered?: boolean };
const marker = (home: string) => join(home, "watchdog.json");
function lastRestart(home: string): Restart | undefined {
  const path = marker(home);
  if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
}
function saveRestart(home: string, restart: Restart) {
  const path = marker(home);
  writeFileSync(`${path}.tmp`, JSON.stringify(restart), { mode: 0o600, flush: true });
  renameSync(`${path}.tmp`, path);
}

export function notifyRecovery(home: string, cards: CardStore) {
  const restart = lastRestart(home);
  if (!restart || restart.recovered) return;
  const { pid, at, reason } = restart;
  cards.wakeAfterRestart(at, `Fleet is ready again. The readiness monitor requested a restart of PID ${pid} at ${new Date(at).toISOString()} (${reason}). Check interrupted workers and the queue.`);
  saveRestart(home, { ...restart, recovered: true });
}

const policy = { interval: 15_000, timeout: 5_000, bootGrace: 120_000, unhealthyFor: 90_000, cooldown: 30 * 60_000 };
export async function monitorDaemon(home: string, timing = policy) {
  const lock = readInstanceLock(home), pid = process.ppid;
  if (!lock || !lock.port || lock.pid !== pid) return;
  const ownsLock = () => {
    const live = readInstanceLock(home);
    return process.ppid === pid && live?.pid === pid && live.startedAt === lock.startedAt;
  };
  let supervised = false, failures = 0, since = 0;
  for (;;) {
    await Bun.sleep(timing.interval);
    if (!ownsLock()) return;
    if (!supervised) {
      if (readServiceManager(process.platform).pid !== pid) return;
      supervised = true;
    }
    let reason = "readiness endpoint unreachable";
    try {
      const res = await fetch(`${serviceUrl(lock.host, lock.port)}/api/ready`, { signal: AbortSignal.timeout(timing.timeout) });
      const status = await res.json() as { pid: number; phase: string; storage: { level: string } };
      if (status.pid !== pid || status.phase === "draining" || status.phase === "manual") return;
      reason = res.ok || status.storage.level !== "normal" ? "" : `scheduler ${status.phase}`;
    } catch {}
    if (!reason || Date.now() - lock.startedAt < timing.bootGrace || availableBytes(home) < warnBytes) {
      failures = 0;
      continue;
    }
    if (!failures++) since = Date.now();
    if (failures < 3 || Date.now() - since < timing.unhealthyFor) continue;
    const previous = lastRestart(home);
    if (previous && (!previous.recovered || Date.now() - previous.at < timing.cooldown)) continue;
    if (readServiceManager(process.platform).pid !== pid || !ownsLock()) return;
    const at = Date.now();
    saveRestart(home, { pid, at, reason });
    console.error(new Date(at).toISOString(), `Fleet watchdog: ${reason} for ${failures} checks. Restarting supervised PID ${pid}.`);
    if (ownsLock()) process.kill(pid, "SIGKILL");
    return;
  }
}

if (import.meta.main) await monitorDaemon(process.argv[2]!);
