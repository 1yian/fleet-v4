import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync, type WriteStream } from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { defineTool, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import { ExecutionError } from "@earendil-works/pi-durable/env";
import { bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import type { HostConfig } from "../config/schema.ts";
import { buildHostShellInvocation, resolveRemotePathExpr } from "../runner/hosts.ts";

export const DEFAULT_BASH_TIMEOUT_SECONDS = 120;
export const MAX_BASH_TIMEOUT_SECONDS = 86_400;
export const DEFAULT_IDLE_YIELD_SECONDS = 60;
export const DEFAULT_ANTHROPIC_CACHE_YIELD_SECONDS = 260;
export const DEFAULT_OTHER_CACHE_YIELD_SECONDS = 270;
export const DEFAULT_LEASE_RESERVE_SECONDS = 60;

const DEFAULT_MAX_LINES = 2_000;
const DEFAULT_MAX_BYTES = 50 * 1024;
const EXIT_STDIO_GRACE_MS = 150;
const MAX_JOBS_PER_CONV = 16;
const EXITED_JOB_TTL_MS = 10 * 60_000;

export interface BashPolicyConfig {
  readonly defaultTimeoutSeconds: number;
  readonly maxTimeoutSeconds: number;
  readonly idleYieldSeconds: number;
  readonly anthropicCacheYieldSeconds: number;
  readonly otherCacheYieldSeconds: number;
  readonly leaseReserveSeconds: number;
}

export const DEFAULT_BASH_POLICY: BashPolicyConfig = {
  defaultTimeoutSeconds: DEFAULT_BASH_TIMEOUT_SECONDS,
  maxTimeoutSeconds: MAX_BASH_TIMEOUT_SECONDS,
  idleYieldSeconds: DEFAULT_IDLE_YIELD_SECONDS,
  anthropicCacheYieldSeconds: DEFAULT_ANTHROPIC_CACHE_YIELD_SECONDS,
  otherCacheYieldSeconds: DEFAULT_OTHER_CACHE_YIELD_SECONDS,
  leaseReserveSeconds: DEFAULT_LEASE_RESERVE_SECONDS,
};

export type BashYieldReason = "idle" | "cache_window" | "lease_budget" | "wait_slice" | "poll";

export interface ResolvedBashPlan {
  readonly hardTimeoutSeconds: number;
  readonly waitSliceSeconds: number;
  readonly waitSliceReason: "cache_window" | "lease_budget" | "wait_slice";
  readonly idleYieldSeconds: number | null;
  readonly clampedByLease: boolean;
}

export interface BashExecutionContext {
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly sshHost?: HostConfig;
  readonly remainingLeaseMs?: number;
  readonly onProgress?: () => void;
}

const NON_INTERACTIVE_ENV_DEFAULTS: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: "0",
  DEBIAN_FRONTEND: "noninteractive",
  PIP_NO_INPUT: "1",
};

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(27)}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${String.fromCharCode(7)}${String.fromCharCode(27)}]*(?:${String.fromCharCode(7)}|${String.fromCharCode(27)}\\\\))`, "gu");
const PROMPT_PATTERNS: readonly RegExp[] = [
  /\[(y\/n|n\/y|yes\/no|no\/yes)\]\s*[:?]?\s*$/iu,
  /\((y\/n|n\/y|yes\/no|no\/yes)\)\s*[:?]?\s*$/iu,
  /(?:^|\s)(?:password|passphrase|pin|otp|verification code|enter .*(?:password|passphrase|token|key))\s*:\s*$/iu,
  /(?:press (?:enter|return|any key)|continue\?|proceed\?|are you sure\?|do you want to continue|overwrite .*\?)\s*(?:\[[^\]]*\])?\s*[:?]?\s*$/iu,
  /are you sure you want to continue connecting/iu,
];

export function detectInteractivePrompt(text: string): string | null {
  if (!text) return null;
  const cleaned = text.replaceAll(ANSI_ESCAPE_RE, "").replaceAll("\r", "\n");
  const lines = cleaned.split("\n").map((l) => l.trim()).filter(Boolean);
  for (const line of lines.slice(-3).reverse()) {
    if (line.length > 240) continue;
    if (PROMPT_PATTERNS.some((re) => re.test(line))) return line;
  }
  return null;
}

function inspectLocalProcessWaitState(pgid: number): string | null {
  if (process.platform === "win32" || !Number.isInteger(pgid) || pgid <= 0) return null;
  try {
    const res = Bun.spawnSync(["ps", "-o", "state=,wchan=", "-g", String(pgid)], { stdout: "pipe", stderr: "ignore" });
    if (res.exitCode !== 0) return null;
    const lines = new TextDecoder().decode(res.stdout).split("\n").map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      const [state = "", wchan = ""] = line.split(/\s+/u);
      if (state.startsWith("T")) return `Process group ${pgid} is stopped (state=${state}, likely waiting on terminal input SIGTTIN/SIGTTOU).`;
      if (/ttyin|ttyout|n_tty_read/iu.test(wchan)) return `Process group ${pgid} is blocked waiting on TTY I/O (wchan=${wchan}).`;
    }
  } catch {}
  return null;
}

export function killProcessGroup(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try { Bun.spawnSync(["taskkill", "/F", "/T", "/PID", String(pid)], { stdout: "ignore", stderr: "ignore" }); } catch {}
    return;
  }
  if (process.platform === "darwin") {
    try { process.kill(-pid, "SIGSTOP"); } catch {}
  }
  try { process.kill(-pid, "SIGKILL"); } catch {
    try { process.kill(pid, "SIGKILL"); } catch {}
  }
}

function resolveLocalBash(): string {
  if (existsSync("/bin/bash")) return "/bin/bash";
  return Bun.which("bash") ?? "/bin/sh";
}

function isAnthropicProvider(provider: string | undefined): boolean {
  if (!provider) return false;
  const lower = provider.toLowerCase();
  return lower.includes("anthropic") || lower.includes("claude");
}

function validatePositiveSeconds(value: number | undefined, label: string, maxSeconds: number): void {
  if (value === undefined) return;
  if (!Number.isFinite(value) || value <= 0) throw new Error(`Invalid ${label}: must be a finite positive number of seconds`);
  if (value > maxSeconds) throw new Error(`Invalid ${label}: maximum is ${maxSeconds} seconds`);
}

function validateNonNegativeSeconds(value: number | undefined, label: string, maxSeconds: number): void {
  if (value === undefined) return;
  if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid ${label}: must be a finite non-negative number of seconds`);
  if (value > maxSeconds) throw new Error(`Invalid ${label}: maximum is ${maxSeconds} seconds`);
}

export function resolveBashPolicy(input: {
  readonly explicitTimeout?: number;
  readonly explicitWait?: number;
  readonly provider?: string;
  readonly remainingLeaseMs?: number;
  readonly config?: Partial<BashPolicyConfig>;
}): ResolvedBashPlan {
  const cfg: BashPolicyConfig = { ...DEFAULT_BASH_POLICY, ...input.config };
  validatePositiveSeconds(input.explicitTimeout, "timeout", cfg.maxTimeoutSeconds);
  validateNonNegativeSeconds(input.explicitWait, "wait", cfg.maxTimeoutSeconds);

  const hardTimeoutSeconds = input.explicitTimeout ?? cfg.defaultTimeoutSeconds;
  const cacheYieldSeconds = isAnthropicProvider(input.provider) ? cfg.anthropicCacheYieldSeconds : cfg.otherCacheYieldSeconds;
  const desiredWait = input.explicitWait !== undefined ? Math.min(input.explicitWait, cacheYieldSeconds) : cacheYieldSeconds;
  let waitSliceSeconds = desiredWait;
  let waitSliceReason: ResolvedBashPlan["waitSliceReason"] =
    input.explicitWait !== undefined && input.explicitWait < cacheYieldSeconds ? "wait_slice" : "cache_window";
  let clampedByLease = false;

  if (input.remainingLeaseMs !== undefined && Number.isFinite(input.remainingLeaseMs)) {
    const remainingSec = Math.max(0.05, input.remainingLeaseMs / 1000);
    const reserve = Math.min(cfg.leaseReserveSeconds, remainingSec / 3);
    const leaseBudget = Math.max(0.05, remainingSec - reserve);
    if (waitSliceSeconds > leaseBudget) {
      waitSliceSeconds = leaseBudget;
      waitSliceReason = "lease_budget";
      clampedByLease = true;
    }
  }

  const shouldIdleYield = input.explicitTimeout === undefined || input.explicitTimeout <= cfg.defaultTimeoutSeconds;
  const idleCandidate = shouldIdleYield && cfg.idleYieldSeconds > 0 ? cfg.idleYieldSeconds : null;
  const idleYieldSeconds = idleCandidate !== null && idleCandidate < Math.min(hardTimeoutSeconds, waitSliceSeconds) ? idleCandidate : null;

  return { hardTimeoutSeconds, waitSliceSeconds, waitSliceReason, idleYieldSeconds, clampedByLease };
}

class TailBuffer {
  private chunks: string[] = [];
  private bytes = 0;
  private lines = 0;
  truncated = false;

  push(text: string): void {
    if (!text) return;
    this.chunks.push(text);
    this.bytes += Buffer.byteLength(text, "utf8");
    for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) this.lines++;
    while (this.chunks.length > 1 && (this.bytes > DEFAULT_MAX_BYTES || this.lines > DEFAULT_MAX_LINES)) {
      const removed = this.chunks.shift()!;
      this.bytes -= Buffer.byteLength(removed, "utf8");
      for (let i = removed.indexOf("\n"); i !== -1; i = removed.indexOf("\n", i + 1)) this.lines--;
      this.truncated = true;
    }
    if (this.chunks.length === 1 && this.bytes > DEFAULT_MAX_BYTES) {
      const only = this.chunks[0]!;
      const buf = Buffer.from(only, "utf8");
      this.chunks[0] = buf.subarray(Math.max(0, buf.byteLength - DEFAULT_MAX_BYTES)).toString("utf8");
      this.bytes = Buffer.byteLength(this.chunks[0], "utf8");
      this.truncated = true;
    }
  }

  drain(): string {
    if (!this.chunks.length) return "";
    const out = this.chunks.join("");
    this.chunks = [];
    this.bytes = 0;
    this.lines = 0;
    return out;
  }

  peek(): string {
    return this.chunks.join("");
  }
}

interface Waiter {
  onChunk: (text: string) => void;
  onExit: () => void;
}

class ShellJob {
  readonly id: string;
  readonly convId: string;
  readonly command: string;
  readonly isRemote: boolean;
  readonly startedAt: number;
  lastOutputAt: number;
  hardDeadlineAt: number;
  status: "running" | "exited" | "timed_out" | "killed" = "running";
  exitCode: number | null = null;
  exitedAt: number | null = null;
  spillPath: string | undefined;
  timeoutMessage: string | undefined;
  spawnError: Error | undefined;
  pipesHeldOpenAfterExit = false;

  private child: ChildProcess | null = null;
  private hardTimer: ReturnType<typeof setTimeout> | null = null;
  private exitGraceTimer: ReturnType<typeof setTimeout> | null = null;
  private waiter: Waiter | null = null;
  private readonly unread = new TailBuffer();
  private readonly recentTail = new TailBuffer();
  private readonly spillPrefix: Buffer[] = [];
  private spillStream: WriteStream | null = null;
  private spillBytes = 0;
  private spillLines = 0;
  private settled = false;
  private exited = false;
  private stdoutEnded = false;
  private stderrEnded = false;
  private rawExitCode: number | null = null;
  private rawExitSignal: NodeJS.Signals | null = null;
  private exitResolvers: Array<() => void> = [];
  private onProgress?: () => void;

  constructor(opts: {
    readonly id: string;
    readonly convId: string;
    readonly command: string;
    readonly execCtx: BashExecutionContext;
    readonly hardTimeoutSeconds: number;
  }) {
    this.id = opts.id;
    this.convId = opts.convId;
    this.command = opts.command;
    this.isRemote = Boolean(opts.execCtx.sshHost?.sshTarget);
    this.startedAt = Date.now();
    this.lastOutputAt = this.startedAt;
    this.hardDeadlineAt = this.startedAt + Math.round(opts.hardTimeoutSeconds * 1000);
    this.onProgress = opts.execCtx.onProgress;

    const mergedEnv: Record<string, string> = { ...NON_INTERACTIVE_ENV_DEFAULTS, ...opts.execCtx.env };
    let program: string;
    let args: string[];
    let spawnCwd: string | undefined;
    let spawnEnv: NodeJS.ProcessEnv;

    if (opts.execCtx.sshHost?.sshTarget) {
      const shimsExpr = `${resolveRemotePathExpr(opts.execCtx.sshHost.fleetHome)}/shims/worker`;
      const wrapped = `export PATH=${shimsExpr}:"$PATH"; ${opts.command}`;
      const inv = buildHostShellInvocation(opts.execCtx.sshHost, wrapped, { cwd: opts.execCtx.cwd, env: mergedEnv });
      program = inv.argv[0]!;
      args = inv.argv.slice(1);
      spawnCwd = undefined;
      spawnEnv = process.env;
    } else {
      program = resolveLocalBash();
      args = ["-c", opts.command];
      spawnCwd = opts.execCtx.cwd;
      spawnEnv = mergedEnv;
    }

    try {
      this.child = spawn(program, args, {
        cwd: spawnCwd,
        env: spawnEnv,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      this.spawnError = error instanceof Error ? error : new Error(String(error));
      this.finishProcess(1, null);
      return;
    }

    this.armHardTimer();

    const onData = (buf: Buffer) => {
      if (!buf.length) return;
      this.lastOutputAt = Date.now();
      this.onProgress?.();
      this.recordSpill(buf);
      const text = buf.toString("utf8");
      this.recentTail.push(text);
      if (this.waiter) this.waiter.onChunk(text);
      else this.unread.push(text);
    };

    this.child.stdout?.on("data", onData);
    this.child.stderr?.on("data", onData);
    this.child.stdout?.once("end", () => { this.stdoutEnded = true; this.maybeFinalizeAfterExit(); });
    this.child.stderr?.once("end", () => { this.stderrEnded = true; this.maybeFinalizeAfterExit(); });
    this.child.once("error", (err) => {
      this.spawnError = err;
      this.finishProcess(1, null);
    });
    this.child.once("exit", (code, signal) => {
      this.exited = true;
      this.rawExitCode = code;
      this.rawExitSignal = signal;
      this.maybeFinalizeAfterExit();
      if (!this.settled && !this.exitGraceTimer) {
        this.exitGraceTimer = setTimeout(() => {
          this.pipesHeldOpenAfterExit = !this.stdoutEnded || !this.stderrEnded;
          this.finishProcess(this.rawExitCode, this.rawExitSignal);
        }, EXIT_STDIO_GRACE_MS);
      }
    });
    this.child.once("close", (code, signal) => {
      this.finishProcess(code ?? this.rawExitCode, signal ?? this.rawExitSignal);
    });
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get recentOutput(): string {
    return this.recentTail.peek();
  }

  get remainingTimeoutSeconds(): number {
    return Math.max(0, (this.hardDeadlineAt - Date.now()) / 1000);
  }

  get elapsedSeconds(): number {
    return Math.max(0, (Date.now() - this.startedAt) / 1000);
  }

  get idleSeconds(): number {
    return Math.max(0, (Date.now() - this.lastOutputAt) / 1000);
  }

  setProgressCallback(cb?: () => void): void {
    this.onProgress = cb;
  }

  updateHardDeadline(timeoutSecondsFromNow: number): void {
    if (this.status !== "running") return;
    this.hardDeadlineAt = Date.now() + Math.round(timeoutSecondsFromNow * 1000);
    this.armHardTimer();
  }

  private armHardTimer(): void {
    if (this.hardTimer) clearTimeout(this.hardTimer);
    const delayMs = Math.max(1, this.hardDeadlineAt - Date.now());
    this.hardTimer = setTimeout(() => {
      if (this.settled || this.status !== "running") return;
      this.status = "timed_out";
      const totalSec = Math.max(1, Math.round((Date.now() - this.startedAt) / 1000));
      this.timeoutMessage = `Command timed out after ${totalSec} seconds`;
      if (this.child?.pid) killProcessGroup(this.child.pid);
    }, delayMs);
  }

  private recordSpill(buf: Buffer): void {
    if (this.spillStream) {
      this.spillStream.write(buf);
      return;
    }
    this.spillBytes += buf.byteLength;
    for (let i = buf.indexOf(0x0a); i !== -1; i = buf.indexOf(0x0a, i + 1)) this.spillLines++;
    if (this.spillBytes <= DEFAULT_MAX_BYTES && this.spillLines <= DEFAULT_MAX_LINES) {
      this.spillPrefix.push(buf);
      return;
    }
    this.spillPath = join(tmpdir(), `fleet-bash-${randomUUID()}.log`);
    this.spillStream = createWriteStream(this.spillPath, { flags: "a" });
    this.spillStream.on("error", () => {});
    for (const prefix of this.spillPrefix) this.spillStream.write(prefix);
    this.spillPrefix.length = 0;
    this.spillStream.write(buf);
  }

  private maybeFinalizeAfterExit(): void {
    if (this.exited && this.stdoutEnded && this.stderrEnded) {
      this.finishProcess(this.rawExitCode, this.rawExitSignal);
    }
  }

  private finishProcess(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.settled) return;
    this.settled = true;
    if (this.hardTimer) { clearTimeout(this.hardTimer); this.hardTimer = null; }
    if (this.exitGraceTimer) { clearTimeout(this.exitGraceTimer); this.exitGraceTimer = null; }
    if (this.spillStream) {
      try { this.spillStream.end(); } catch {}
      this.spillStream = null;
    }
    this.exitedAt = Date.now();
    const resolvedExit = code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 1);
    this.exitCode = resolvedExit;
    if (this.status === "running") this.status = "exited";
    this.waiter?.onExit();
    for (const resolve of this.exitResolvers) resolve();
    this.exitResolvers = [];
  }

  flushUnread(onChunk: (text: string) => void): void {
    const buffered = this.unread.drain();
    if (buffered) onChunk(buffered);
  }

  async kill(reason: "killed" | "aborted" = "killed"): Promise<void> {
    if (!this.settled) {
      if (this.status === "running") this.status = reason === "killed" ? "killed" : "exited";
      if (this.child?.pid) killProcessGroup(this.child.pid);
      await Promise.race([
        new Promise<void>((resolve) => {
          if (this.settled) resolve();
          else this.exitResolvers.push(resolve);
        }),
        new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
      ]);
      if (!this.settled) this.finishProcess(null, "SIGKILL");
    }
  }

  async waitForSlice(opts: {
    readonly waitSliceSeconds: number;
    readonly waitSliceReason: "cache_window" | "lease_budget" | "wait_slice";
    readonly idleYieldSeconds: number | null;
    readonly onChunk: (text: string) => void;
    readonly abortSignal?: AbortSignal;
  }): Promise<{ readonly kind: "settled" } | { readonly kind: "yield"; readonly reason: BashYieldReason } | { readonly kind: "aborted" }> {
    this.flushUnread(opts.onChunk);
    if (this.settled) return { kind: "settled" };
    if (opts.abortSignal?.aborted) {
      await this.kill("aborted");
      return { kind: "aborted" };
    }
    if (opts.waitSliceSeconds === 0) return { kind: "yield", reason: "poll" };

    return await new Promise((resolve) => {
      let done = false;
      let sliceTimer: ReturnType<typeof setTimeout> | null = null;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = (outcome: { readonly kind: "settled" } | { readonly kind: "yield"; readonly reason: BashYieldReason } | { readonly kind: "aborted" }) => {
        if (done) return;
        done = true;
        this.waiter = null;
        if (sliceTimer) clearTimeout(sliceTimer);
        if (idleTimer) clearTimeout(idleTimer);
        opts.abortSignal?.removeEventListener("abort", onAbort);
        resolve(outcome);
      };

      const resetIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        if (opts.idleYieldSeconds === null) return;
        idleTimer = setTimeout(() => finish({ kind: "yield", reason: "idle" }), Math.max(1, Math.round(opts.idleYieldSeconds * 1000)));
      };

      const onAbort = () => {
        void this.kill("aborted").finally(() => finish({ kind: "aborted" }));
      };

      this.waiter = {
        onChunk: (text) => {
          opts.onChunk(text);
          resetIdle();
        },
        onExit: () => finish({ kind: "settled" }),
      };

      sliceTimer = setTimeout(() => finish({ kind: "yield", reason: opts.waitSliceReason }), Math.max(1, Math.round(opts.waitSliceSeconds * 1000)));
      resetIdle();
      opts.abortSignal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

export class ShellJobManager {
  private readonly byConv = new Map<string, Map<string, ShellJob>>();
  private seq = 0;

  private pruneExpired(convId: string): Map<string, ShellJob> {
    let map = this.byConv.get(convId);
    if (!map) {
      map = new Map();
      this.byConv.set(convId, map);
      return map;
    }
    const now = Date.now();
    for (const [id, job] of map) {
      if (job.exitedAt !== null && now - job.exitedAt > EXITED_JOB_TTL_MS) map.delete(id);
    }
    return map;
  }

  start(convId: string, command: string, execCtx: BashExecutionContext, hardTimeoutSeconds: number): ShellJob {
    const map = this.pruneExpired(convId);
    let runningCount = 0;
    for (const j of map.values()) if (j.status === "running") runningCount++;
    if (runningCount >= MAX_JOBS_PER_CONV) {
      throw new Error(`Too many active background bash jobs (${runningCount}). Wait on or kill an existing jobId first.`);
    }
    const id = `bg-${++this.seq}`;
    const job = new ShellJob({ id, convId, command, execCtx, hardTimeoutSeconds });
    map.set(id, job);
    return job;
  }

  get(convId: string, jobId: string): ShellJob | undefined {
    return this.pruneExpired(convId).get(jobId);
  }

  delete(convId: string, jobId: string): void {
    const map = this.byConv.get(convId);
    if (!map) return;
    map.delete(jobId);
    if (map.size === 0) this.byConv.delete(convId);
  }

  async killConversation(convId: string): Promise<void> {
    const map = this.byConv.get(convId);
    if (!map) return;
    const jobs = [...map.values()];
    this.byConv.delete(convId);
    await Promise.allSettled(jobs.map((j) => j.kill("aborted")));
  }

  async killAll(): Promise<void> {
    const convIds = [...this.byConv.keys()];
    await Promise.allSettled(convIds.map((id) => this.killConversation(id)));
  }

  activeJobCount(convId?: string): number {
    if (convId !== undefined) {
      const map = this.byConv.get(convId);
      if (!map) return 0;
      let count = 0;
      for (const j of map.values()) if (j.status === "running") count++;
      return count;
    }
    let total = 0;
    for (const map of this.byConv.values()) for (const j of map.values()) if (j.status === "running") total++;
    return total;
  }
}

const bashSchema = obj({
  command: opt(str({ description: "Bash command to execute. Omit when waiting on or killing an already-running job via jobId." })),
  timeout: opt(num({ description: `Hard kill timeout in seconds (default: ${DEFAULT_BASH_TIMEOUT_SECONDS}, max: ${MAX_BASH_TIMEOUT_SECONDS}). Pass a larger timeout for known-long builds, tests, or E2E runs; on a jobId call, resets the job's hard kill deadline from now.` })),
  jobId: opt(str({ description: "Job ID returned by a previous non-destructive yield (e.g. bg-1) to continue waiting, inspect new output, or stop." })),
  wait: opt(num({ description: "Optional max seconds to wait in this call before yielding non-destructively (0 to poll immediately; always clamped to the prompt-cache window and remaining worker lease)." })),
  kill: opt(bool({ description: "With jobId, terminate the running job's process group immediately and return its final output." })),
}, { open: true });

const shellStructuredOutputSchema = obj({
  output: str({ description: "Combined stdout and stderr: the retained tail for this call" }),
  truncated: bool({ description: "Whether earlier output was dropped" }),
  fullOutputPath: opt(str({ description: "File with the complete output, when it was spilled" })),
  exitCode: opt(num({ description: "Process exit code once exited" })),
  status: opt(str({ description: "Execution state: exited, running (non-destructive yield), or killed" })),
  jobId: opt(str({ description: "Job ID when the command yielded while still running" })),
  yieldReason: opt(str({ description: "Reason for non-destructive yield: idle, cache_window, lease_budget, wait_slice, or poll" })),
  elapsedSeconds: opt(num()),
  remainingTimeoutSeconds: opt(num()),
  clampedByLease: opt(bool()),
  stdinHint: opt(str()),
}, { open: true });

function computeStdinHint(job: ShellJob, textForPromptCheck: string, checkWaitState: boolean): string | undefined {
  const hints: string[] = [];
  if (checkWaitState && !job.isRemote && job.pid) {
    const waitState = inspectLocalProcessWaitState(job.pid);
    if (waitState) hints.push(waitState);
  }
  const promptLine = detectInteractivePrompt(textForPromptCheck);
  if (promptLine) {
    hints.push(`Output ends with an interactive prompt ("${promptLine}") while stdin is closed (/dev/null). Verify whether the command acted or re-run with non-interactive flags (e.g. --yes, --force, -f).`);
  }
  return hints.length ? hints.join(" ") : undefined;
}

function finalizeSettledJob(
  manager: ShellJobManager,
  convId: string,
  job: ShellJob,
  api: ToolExecutionApi,
  deleteAfter = true,
) {
  if (deleteAfter) manager.delete(convId, job.id);
  if (job.spillPath) api.diagnostic({ severity: "info", code: "full_output", message: `Full output: ${job.spillPath}` });
  if (job.pipesHeldOpenAfterExit) {
    api.diagnostic({ severity: "warn", code: "open_pipes", message: "Shell exited while background child processes kept stdout/stderr open." });
  }
  if (job.spawnError) throw job.spawnError;

  const retained = api.retainedOutput();
  const promptText = retained.text || job.recentOutput;

  if (job.status === "timed_out") {
    const stdinHint = computeStdinHint(job, promptText, false);
    if (stdinHint) api.diagnostic({ severity: "warn", code: "stdin_prompt", message: stdinHint });
    throw new Error(job.timeoutMessage ?? `Command timed out after ${Math.max(1, Math.round(job.elapsedSeconds))} seconds`);
  }

  const exitCode = job.exitCode ?? 1;
  const elapsedSeconds = Math.round(job.elapsedSeconds * 10) / 10;
  const stdinHint = computeStdinHint(job, promptText, false);
  const diagnostics: Array<{ severity: "info" | "warn" | "error"; code: string; message: string }> = [];
  if (stdinHint) diagnostics.push({ severity: "warn", code: "stdin_prompt", message: stdinHint });

  const status = job.status === "killed" ? "killed" : "exited";
  const structuredOutput = {
    output: retained.text,
    truncated: retained.truncated,
    ...(job.spillPath ? { fullOutputPath: job.spillPath } : {}),
    exitCode,
    status,
    elapsedSeconds,
    ...(stdinHint ? { stdinHint } : {}),
  };

  if (status === "killed") {
    diagnostics.push({ severity: "info", code: "job_killed", message: `Terminated job ${job.id} after ${elapsedSeconds}s (exit code ${exitCode}).` });
    return { structuredOutput, diagnostics };
  }
  if (exitCode === 0) return diagnostics.length ? { structuredOutput, diagnostics } : { structuredOutput };
  diagnostics.push({ severity: "error", code: "exit_code", message: `Command exited with code ${exitCode}` });
  return { structuredOutput, isError: true, diagnostics };
}

export function createFleetBashTool(opts: {
  readonly jobs: ShellJobManager;
  readonly resolveContext: (convId: string, api: ToolExecutionApi) => BashExecutionContext;
  readonly policy?: Partial<BashPolicyConfig>;
}): ToolRegistration<typeof bashSchema> {
  const cfg: BashPolicyConfig = { ...DEFAULT_BASH_POLICY, ...opts.policy };
  return defineTool({
    name: "bash",
    description: `Execute a bash command in the current working directory, or wait on / stop a yielded background job via jobId. Returns combined stdout and stderr truncated to the last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (full output is saved to a temp file when truncated). Default hard kill timeout is ${cfg.defaultTimeoutSeconds}s (max ${cfg.maxTimeoutSeconds}s); pass an explicit timeout for known-long builds, tests, or E2E suites instead of polling in short loops. Commands still running at the prompt-cache window, worker lease boundary, or after silent idle yield non-destructively with a jobId so you can inspect output and continue waiting (bash({ jobId })) or stop them (bash({ jobId, kill: true })). Stdin is closed (/dev/null); pass non-interactive flags for commands that prompt.`,
    parameters: bashSchema,
    structuredOutputSchema: shellStructuredOutputSchema,
    outputLimits: { retain: "tail" },
    async execute(args, api, context: Context) {
      const convId = String(api.conversationId);
      const hasCommand = typeof args.command === "string" && args.command.trim().length > 0;
      const hasJobId = typeof args.jobId === "string" && args.jobId.trim().length > 0;
      if (hasCommand && hasJobId) throw new Error("Provide either command or jobId, not both.");
      if (!hasCommand && !hasJobId) throw new Error("Provide command to start a shell command, or jobId to check/wait/kill a yielded job.");

      const agent = await api.agent(context).catch(() => undefined);
      const provider = agent?.model?.provider;
      const execCtx = opts.resolveContext(convId, api);
      const plan = resolveBashPolicy({
        explicitTimeout: args.timeout,
        explicitWait: args.wait,
        provider,
        remainingLeaseMs: execCtx.remainingLeaseMs,
        config: opts.policy,
      });

      let job: ShellJob;
      if (hasJobId) {
        const found = opts.jobs.get(convId, args.jobId!.trim());
        if (!found) throw new Error(`Unknown or expired bash jobId: ${args.jobId}`);
        job = found;
        job.setProgressCallback(execCtx.onProgress);
        if (args.kill) {
          await job.kill("killed");
          job.flushUnread((chunk) => api.output(chunk));
          return finalizeSettledJob(opts.jobs, convId, job, api, true);
        }
        if (args.timeout !== undefined && job.status === "running") {
          job.updateHardDeadline(args.timeout);
        }
      } else {
        if (args.kill) throw new Error("kill requires jobId.");
        job = opts.jobs.start(convId, args.command!, execCtx, plan.hardTimeoutSeconds);
      }

      const waitIdleSeconds = hasJobId ? null : plan.idleYieldSeconds;
      const outcome = await job.waitForSlice({
        waitSliceSeconds: plan.waitSliceSeconds,
        waitSliceReason: plan.waitSliceReason,
        idleYieldSeconds: waitIdleSeconds,
        onChunk: (chunk) => api.output(chunk),
        abortSignal: context.abortSignal,
      });

      if (outcome.kind === "aborted") {
        opts.jobs.delete(convId, job.id);
        if (context.abortSignal?.aborted) throw new ExecutionError("aborted", "Command aborted");
        throw new Error("Command aborted");
      }

      if (outcome.kind === "settled") {
        return finalizeSettledJob(opts.jobs, convId, job, api, true);
      }

      if (job.spillPath) api.diagnostic({ severity: "info", code: "full_output", message: `Full output: ${job.spillPath}` });
      const retained = api.retainedOutput();
      const elapsedSeconds = Math.round(job.elapsedSeconds * 10) / 10;
      const remainingTimeoutSeconds = Math.max(0, Math.round(job.remainingTimeoutSeconds * 10) / 10);
      const stdinHint = computeStdinHint(job, retained.text || job.recentOutput, outcome.reason === "idle");
      const diagnostics: Array<{ severity: "info" | "warn" | "error"; code: string; message: string }> = [];
      if (stdinHint) diagnostics.push({ severity: "warn", code: "stdin_prompt", message: stdinHint });

      const reasonNote =
        outcome.reason === "idle" ? `idle for ${Math.round(job.idleSeconds)}s with no output`
        : outcome.reason === "lease_budget" ? "worker lease budget window"
        : outcome.reason === "cache_window" ? "prompt-cache window"
        : outcome.reason === "poll" ? "status check"
        : "wait slice elapsed";

      diagnostics.push({
        severity: "info",
        code: "job_running",
        message: `Command still running (${reasonNote}; jobId=${job.id}, elapsed=${elapsedSeconds}s, hard kill in ${remainingTimeoutSeconds}s${plan.clampedByLease ? ", clamped to worker lease" : ""}).${retained.text ? "" : " (no new output since last check)"} Call bash({ jobId: "${job.id}" }) to keep waiting, bash({ jobId: "${job.id}", timeout: N }) to extend deadline, or bash({ jobId: "${job.id}", kill: true }) to stop it.`,
      });

      return {
        structuredOutput: {
          output: retained.text,
          truncated: retained.truncated,
          ...(job.spillPath ? { fullOutputPath: job.spillPath } : {}),
          status: "running",
          jobId: job.id,
          yieldReason: outcome.reason,
          elapsedSeconds,
          remainingTimeoutSeconds,
          clampedByLease: plan.clampedByLease,
          ...(stdinHint ? { stdinHint } : {}),
        },
        diagnostics,
      };
    },
  });
}
