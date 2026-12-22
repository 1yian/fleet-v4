import { existsSync, statfsSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

export const GiB = 1024 ** 3;
export const warnBytes = 20 * GiB;
export const pauseBytes = 10 * GiB;

export function availableBytes(home: string) {
  const { bavail, bsize } = statfsSync(home);
  return bavail * bsize;
}

const reserve = (home: string) => join(home, ".fleet-emergency-reserve");
export function releaseReserve(home: string) {
  try { unlinkSync(reserve(home)); return true; } catch { return false; }
}

export function ensureReserve(home: string) {
  const path = reserve(home);
  if (existsSync(path)) return;
  try { writeFileSync(path, randomBytes(16 * 1024 ** 2), { mode: 0o600, flag: "wx", flush: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
    releaseReserve(home);
    throw error;
  }
}

export function storageFull(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "SQLITE_FULL" || code === "ENOSPC" || /database or disk is full|no space left on device/u.test(String(error));
}
