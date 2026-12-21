import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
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
export const FIRST_MATE_BASH_TIMEOUT_SECONDS = 20;
export const FIRST_MATE_IDLE_YIELD_SECONDS = 12;
export const DEFAULT_ANTHROPIC_CACHE_YIELD_SECONDS = 260;
export const DEFAULT_OTHER_CACHE_YIELD_SECONDS = 3_600;
export const DEFAULT_LEASE_RESERVE_SECONDS = 60;
export const DEFAULT_NO_MISTAKES_TIMEOUT_SECONDS = 3_600;

const BLOCKING_NO_MISTAKES_RE = /(?:^|[;&|]\s*|\n\s*)no-mistakes\s+axi\s+(?:run|respond|retry|answer)(?:\s|$)/u;

export function isBlockingNoMistakesCommand(command: string): boolean {
  return BLOCKING_NO_MISTAKES_RE.test(command);
}

const DEFAULT_MAX_LINES = 2_000;
const DEFAULT_MAX_BYTES = 50 * 1024;
const EXIT_STDIO_GRACE_MS = 150;
const MAX_JOBS_PER_CONV = 16;
const EXITED_JOB_TTL_MS = 10 * 60_000;

export type BashPolicyConfig = Readonly<typeof DEFAULT_BASH_POLICY>;

export const DEFAULT_BASH_POLICY = {
  defaultTimeoutSeconds: DEFAULT_BASH_TIMEOUT_SECONDS,
  maxTimeoutSeconds: MAX_BASH_TIMEOUT_SECONDS,
  idleYieldSeconds: DEFAULT_IDLE_YIELD_SECONDS,
  anthropicCacheYieldSeconds: DEFAULT_ANTHROPIC_CACHE_YIELD_SECONDS,
  otherCacheYieldSeconds: DEFAULT_OTHER_CACHE_YIELD_SECONDS,
  leaseReserveSeconds: DEFAULT_LEASE_RESERVE_SECONDS,
};

export const FIRST_MATE_BASH_POLICY: Partial<BashPolicyConfig> = {
  defaultTimeoutSeconds: FIRST_MATE_BASH_TIMEOUT_SECONDS,
  idleYieldSeconds: FIRST_MATE_IDLE_YIELD_SECONDS,
};

export type BashYieldReason = "idle" | "cache_window" | "lease_budget" | "wait_slice" | "poll";

export interface ResolvedBashPlan {
  readonly hardTimeoutSeconds: number;
  readonly waitSliceSeconds: number;
  readonly waitSliceReason: "cache_window" | "lease_budget" | "wait_slice";
  readonly idleYieldSeconds: number | null;
  readonly clampedByLease: boolean;
  readonly leaseHeartbeatMs: number | null;
}

export interface BashExecutionContext {
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly sshHost?: HostConfig;
  readonly remainingLeaseMs?: number;
  readonly onProgress?: () => void;
  readonly holdSecrets?: () => () => void;
  readonly scrub?: (text: string) => string;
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

export function resolveLocalBash(): string {
  if (existsSync("/bin/bash")) return "/bin/bash";
  return Bun.which("bash") ?? "/bin/sh";
}

function validateSeconds(value: number | undefined, label: "timeout" | "wait", maxSeconds: number): void {
  if (value === undefined) return;
  if (!Number.isFinite(value) || value < 0 || (label === "timeout" && value === 0)) {
    throw new Error(`Invalid ${label}: must be a finite ${label === "timeout" ? "positive" : "non-negative"} number of seconds`);
  }
  if (value > maxSeconds) throw new Error(`Invalid ${label}: maximum is ${maxSeconds} seconds`);
}

export function resolveBashPolicy(input: {
  readonly explicitTimeout?: number;
  readonly explicitWait?: number;
  readonly provider?: string;
  readonly remainingLeaseMs?: number;
  readonly blockingWait?: boolean;
  readonly config?: Partial<BashPolicyConfig>;
}): ResolvedBashPlan {
  const cfg: BashPolicyConfig = { ...DEFAULT_BASH_POLICY, ...input.config };
  validateSeconds(input.explicitTimeout, "timeout", cfg.maxTimeoutSeconds);
  validateSeconds(input.explicitWait, "wait", cfg.maxTimeoutSeconds);

  const blocking = Boolean(input.blockingWait);
  const hardTimeoutSeconds = input.explicitTimeout ?? (blocking ? Math.max(cfg.defaultTimeoutSeconds, DEFAULT_NO_MISTAKES_TIMEOUT_SECONDS) : cfg.defaultTimeoutSeconds);

  if (blocking) {
    const remaining = input.remainingLeaseMs !== undefined && Number.isFinite(input.remainingLeaseMs) ? input.remainingLeaseMs : 90_000;
    const leaseHeartbeatMs = Math.max(50, Math.min(30_000, Math.floor(remaining / 3)));
    return {
      hardTimeoutSeconds,
      waitSliceSeconds: input.explicitWait ?? hardTimeoutSeconds,
      waitSliceReason: "wait_slice",
      idleYieldSeconds: null,
      clampedByLease: false,
      leaseHeartbeatMs,
    };
  }

  const provider = input.provider?.toLowerCase();
  const cache = provider?.includes("anthropic") || provider?.includes("claude") ? cfg.anthropicCacheYieldSeconds : cfg.otherCacheYieldSeconds;
  const wait = input.explicitWait ?? cache;
  let waitSliceSeconds = Math.min(wait, cache);
  let waitSliceReason: ResolvedBashPlan["waitSliceReason"] = wait < cache ? "wait_slice" : "cache_window";

  if (input.remainingLeaseMs !== undefined && Number.isFinite(input.remainingLeaseMs)) {
    const remaining = Math.max(0.05, input.remainingLeaseMs / 1000);
    const budget = Math.max(0.05, remaining - Math.min(cfg.leaseReserveSeconds, remaining / 3));
    if (waitSliceSeconds > budget) {
      waitSliceSeconds = budget;
      waitSliceReason = "lease_budget";
    }
  }

  const shouldIdleYield = input.explicitTimeout === undefined;
  const idleCandidate = shouldIdleYield && cfg.idleYieldSeconds > 0 ? cfg.idleYieldSeconds : null;
  const idleYieldSeconds = idleCandidate !== null && idleCandidate < Math.min(hardTimeoutSeconds, waitSliceSeconds) ? idleCandidate : null;

  return { hardTimeoutSeconds, waitSliceSeconds, waitSliceReason, idleYieldSeconds, clampedByLease: waitSliceReason === "lease_budget", leaseHeartbeatMs: null };
}

class TailBuffer {
  private chunks: string[] = [];
  private bytes = 0;
  private lines = 0;

  push(text: string): void {
    if (!text) return;
    this.chunks.push(text);
    this.bytes += Buffer.byteLength(text, "utf8");
    for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) this.lines++;
    while (this.chunks.length > 1 && (this.bytes > DEFAULT_MAX_BYTES || this.lines > DEFAULT_MAX_LINES)) {
      const removed = this.chunks.shift()!;
      this.bytes -= Buffer.byteLength(removed, "utf8");
      for (let i = removed.indexOf("\n"); i !== -1; i = removed.indexOf("\n", i + 1)) this.lines--;
    }
    if (this.chunks.length === 1 && this.bytes > DEFAULT_MAX_BYTES) {
      this.chunks[0] = Buffer.from(this.chunks[0]!).subarray(-DEFAULT_MAX_BYTES).toString();
      this.bytes = Buffer.byteLength(this.chunks[0], "utf8");
    }
  }

  drain(): string {
    const out = this.peek();
    this.chunks = [];
    this.bytes = 0;
    this.lines = 0;
    return out;
  }

  peek(): string {
    return this.chunks.join("");
  }
}

type SliceResult = BashYieldReason | "settled" | "aborted";

interface Waiter {
  onChunk: (text: string) => void;
  onExit: () => void;
}

class ShellJob {
  readonly isRemote: boolean;
  readonly blockingWait: boolean;
  readonly startedAt = Date.now();
  lastOutputAt = this.startedAt;
  hardDeadlineAt: number;
  status: "running" | "exited" | "timed_out" | "killed" = "running";
  exitCode: number | null = null;
  exitedAt: number | null = null;
  spillPath: string | undefined;
  timeoutMessage: string | undefined;
  spawnError: Error | undefined;
  pipesHeldOpenAfterExit = false;

  private readonly child?: ChildProcess;
  private hardTimer?: ReturnType<typeof setTimeout>;
  private exitGraceTimer?: ReturnType<typeof setTimeout>;
  private waiter: Waiter | null = null;
  private readonly unread = new TailBuffer();
  private readonly recentTail = new TailBuffer();
  private readonly spillPrefix: Buffer[] = [];
  private spillFd: number | null = null;
  private spillBytes = 0;
  private spillLines = 0;
  private readonly exit = Promise.withResolvers<void>();
  onProgress?: () => void;
  readonly scrub: (text: string) => string;
  private releaseSecrets?: () => void;

  constructor(readonly id: string, command: string, ctx: BashExecutionContext, hardTimeoutSeconds: number, blockingWait = false) {
    const { sshHost, cwd } = ctx;
    this.scrub = ctx.scrub ?? ((text) => text);
    this.releaseSecrets = ctx.holdSecrets?.();
    this.isRemote = Boolean(sshHost?.sshTarget);
    this.blockingWait = blockingWait;
    this.hardDeadlineAt = this.startedAt + Math.round(hardTimeoutSeconds * 1000);
    this.onProgress = ctx.onProgress;

    const env = { ...NON_INTERACTIVE_ENV_DEFAULTS, ...ctx.env };
    const inv: { argv: string[]; cwd?: string; env: NodeJS.ProcessEnv; stdin?: string } = sshHost?.sshTarget
      ? buildHostShellInvocation(sshHost, `export PATH=${resolveRemotePathExpr(sshHost.fleetHome)}/shims/worker:"$PATH"; ${command}`, { cwd, env })
      : { argv: [resolveLocalBash(), "-c", command], cwd, env };

    try {
      this.child = spawn(inv.argv[0]!, inv.argv.slice(1), {
        cwd: inv.cwd,
        env: inv.env,
        detached: process.platform !== "win32",
        stdio: [inv.stdin ? "pipe" : "ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      this.spawnError = error instanceof Error ? error : new Error(String(error));
      this.finishProcess(1, null);
      return;
    }

    if (inv.stdin) {
      this.child.stdin?.on("error", () => {});
      this.child.stdin?.end(inv.stdin);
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

    let openPipes = 2;
    let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    for (const stream of [this.child.stdout, this.child.stderr]) {
      stream?.on("data", onData);
      stream?.once("end", () => {
        if (--openPipes === 0 && exited) this.finishProcess(exited.code, exited.signal);
      });
    }
    this.child.once("error", (err) => {
      this.spawnError = err;
      this.finishProcess(1, null);
    });
    this.child.once("exit", (code, signal) => {
      exited = { code, signal };
      if (!openPipes) this.finishProcess(code, signal);
      else if (!this.settled) {
        this.exitGraceTimer = setTimeout(() => {
          this.pipesHeldOpenAfterExit = openPipes > 0;
          this.finishProcess(code, signal);
        }, EXIT_STDIO_GRACE_MS);
      }
    });
    this.child.once("close", (code, signal) => {
      this.finishProcess(code ?? exited?.code ?? null, signal ?? exited?.signal ?? null);
    });
  }

  private get settled() { return this.exitedAt !== null; }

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

  updateHardDeadline(timeoutSecondsFromNow: number): void {
    if (this.status !== "running") return;
    this.hardDeadlineAt = Date.now() + Math.round(timeoutSecondsFromNow * 1000);
    this.armHardTimer();
  }

  private armHardTimer(): void {
    clearTimeout(this.hardTimer);
    const delayMs = Math.max(1, this.hardDeadlineAt - Date.now());
    this.hardTimer = setTimeout(() => {
      if (this.settled || this.status !== "running") return;
      this.status = "timed_out";
      const totalSec = Math.max(1, Math.round((Date.now() - this.startedAt) / 1000));
      this.timeoutMessage = `Command timed out after ${totalSec} seconds`;
      this.terminate();
    }, delayMs);
  }

  private terminate(): void {
    if (!this.child?.pid) return;
    if (this.isRemote) {
      this.child.stdout?.destroy();
      this.child.stderr?.destroy();
    }
    killProcessGroup(this.child.pid);
  }

  dispose(): void {
    this.releaseSecrets?.();
    this.releaseSecrets = undefined;
  }

  private writeSpill(buf: Buffer): void {
    try { if (this.spillFd !== null) writeSync(this.spillFd, buf); } catch {}
  }

  private redactSpill(): void {
    try {
      const raw = readFileSync(this.spillPath!, "utf8"), clean = this.scrub(raw);
      if (clean !== raw) writeFileSync(this.spillPath!, clean, { mode: 0o600 });
    } catch {}
  }

  private recordSpill(buf: Buffer): void {
    if (this.spillFd !== null) {
      this.writeSpill(buf);
      return;
    }
    this.spillBytes += buf.byteLength;
    for (let i = buf.indexOf(0x0a); i !== -1; i = buf.indexOf(0x0a, i + 1)) this.spillLines++;
    if (this.spillBytes <= DEFAULT_MAX_BYTES && this.spillLines <= DEFAULT_MAX_LINES) {
      this.spillPrefix.push(buf);
      return;
    }
    const path = join(tmpdir(), `fleet-bash-${randomUUID()}.log`);
    try { this.spillFd = openSync(path, "a", 0o600); } catch { return; }
    this.spillPath = path;
    for (const prefix of this.spillPrefix) this.writeSpill(prefix);
    this.spillPrefix.length = 0;
    this.writeSpill(buf);
  }

  private finishProcess(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.settled) return;
    clearTimeout(this.hardTimer);
    clearTimeout(this.exitGraceTimer);
    if (this.spillFd !== null) {
      try { closeSync(this.spillFd); } catch {}
      this.spillFd = null;
      this.redactSpill();
    }
    this.exitedAt = Date.now();
    this.exitCode = code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 1);
    if (this.status === "running") this.status = "exited";
    this.waiter?.onExit();
    this.exit.resolve();
  }

  async kill(reason: "killed" | "aborted" = "killed"): Promise<void> {
    if (this.settled) return;
    if (this.status === "running") this.status = reason === "killed" ? "killed" : "exited";
    this.terminate();
    await Promise.race([this.exit.promise, Bun.sleep(2_000)]);
    if (!this.settled) this.finishProcess(null, "SIGKILL");
  }

  async waitForSlice(plan: ResolvedBashPlan, api: ToolExecutionApi, signal?: AbortSignal): Promise<SliceResult> {
    const buffered = this.unread.drain();
    if (buffered) api.output(this.scrub(buffered));
    if (this.settled) return "settled";
    if (signal?.aborted) {
      await this.kill("aborted");
      return "aborted";
    }
    if (plan.waitSliceSeconds === 0) return "poll";

    return await new Promise((resolve) => {
      let done = false;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const leaseTimer = plan.leaseHeartbeatMs != null ? setInterval(() => { this.onProgress?.(); }, plan.leaseHeartbeatMs) : undefined;
      const finish = (result: SliceResult) => {
        if (done) return;
        done = true;
        this.waiter = null;
        clearTimeout(sliceTimer);
        clearTimeout(idleTimer);
        clearInterval(leaseTimer);
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const onAbort = () => { void this.kill("aborted").finally(() => finish("aborted")); };
      const after = (seconds: number, reason: BashYieldReason) => setTimeout(() => finish(reason), Math.max(1, Math.round(seconds * 1000)));
      const resetIdle = () => {
        clearTimeout(idleTimer);
        if (plan.idleYieldSeconds !== null) idleTimer = after(plan.idleYieldSeconds, "idle");
      };
      this.waiter = {
        onChunk: (text) => { api.output(this.scrub(text)); resetIdle(); },
        onExit: () => finish("settled"),
      };
      const sliceTimer = after(plan.waitSliceSeconds, plan.waitSliceReason);
      resetIdle();
      signal?.addEventListener("abort", onAbort, { once: true });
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
      if (job.exitedAt !== null && now - job.exitedAt > EXITED_JOB_TTL_MS) { job.dispose(); map.delete(id); }
    }
    return map;
  }

  start(convId: string, command: string, execCtx: BashExecutionContext, hardTimeoutSeconds: number, blockingWait = false): ShellJob {
    const map = this.pruneExpired(convId);
    let runningCount = 0;
    for (const j of map.values()) if (j.status === "running") runningCount++;
    if (runningCount >= MAX_JOBS_PER_CONV) {
      throw new Error(`Too many active background bash jobs (${runningCount}). Wait on or kill an existing jobId first.`);
    }
    const id = `bg-${++this.seq}`;
    const job = new ShellJob(id, command, execCtx, hardTimeoutSeconds, blockingWait);
    map.set(id, job);
    return job;
  }

  get(convId: string, jobId: string): ShellJob | undefined {
    return this.pruneExpired(convId).get(jobId);
  }

  delete(convId: string, jobId: string): void {
    const map = this.byConv.get(convId);
    if (!map) return;
    map.get(jobId)?.dispose();
    map.delete(jobId);
    if (map.size === 0) this.byConv.delete(convId);
  }

  async killConversation(convId: string): Promise<void> {
    const map = this.byConv.get(convId);
    if (!map) return;
    const jobs = [...map.values()];
    this.byConv.delete(convId);
    await Promise.allSettled(jobs.map((j) => j.kill("aborted")));
    for (const job of jobs) job.dispose();
  }

  async killAll(): Promise<void> {
    const convIds = [...this.byConv.keys()];
    await Promise.allSettled(convIds.map((id) => this.killConversation(id)));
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

function shellResult(job: ShellJob, api: ToolExecutionApi, reason: BashYieldReason | "settled", clampedByLease: boolean) {
  if (job.spillPath) api.diagnostic({ severity: "info", code: "full_output", message: `Full output: ${job.spillPath}` });
  if (reason === "settled") {
    if (job.pipesHeldOpenAfterExit) api.diagnostic({ severity: "warn", code: "open_pipes", message: "Shell exited while background child processes kept stdout/stderr open." });
    if (job.spawnError) throw job.spawnError;
  }

  const retained = api.retainedOutput(), text = job.scrub(retained.text), truncated = retained.truncated;
  const shown = text ? { output: [{ type: "text" as const, text }] } : {};
  const output = { output: text, truncated, ...(job.spillPath ? { fullOutputPath: job.spillPath } : {}) };
  const elapsedSeconds = Math.round(job.elapsedSeconds * 10) / 10;
  const stdinHint = computeStdinHint(job, text || job.scrub(job.recentOutput), reason === "idle");
  const hint = stdinHint && { stdinHint };
  const diagnostics: Array<{ severity: "info" | "warn" | "error"; code: string; message: string }> = [];
  if (stdinHint) diagnostics.push({ severity: "warn", code: "stdin_prompt", message: stdinHint });

  if (reason === "settled") {
    if (job.status === "timed_out") {
      for (const diagnostic of diagnostics) api.diagnostic(diagnostic);
      throw new Error(job.timeoutMessage ?? `Command timed out after ${Math.max(1, Math.round(job.elapsedSeconds))} seconds`);
    }
    const exitCode = job.exitCode ?? 1;
    const status = job.status === "killed" ? "killed" : "exited";
    const structuredOutput = { ...output, exitCode, status, elapsedSeconds, ...hint };
    if (status === "killed") {
      diagnostics.push({ severity: "info", code: "job_killed", message: `Terminated job ${job.id} after ${elapsedSeconds}s (exit code ${exitCode}).` });
    } else if (exitCode !== 0) {
      diagnostics.push({ severity: "error", code: "exit_code", message: `Command exited with code ${exitCode}` });
      return { ...shown, structuredOutput, isError: true, diagnostics };
    }
    return diagnostics.length ? { ...shown, structuredOutput, diagnostics } : { ...shown, structuredOutput };
  }

  const remainingTimeoutSeconds = Math.round(job.remainingTimeoutSeconds * 10) / 10;
  const reasonNote =
    reason === "idle" ? `idle for ${Math.round(job.idleSeconds)}s with no output`
    : reason === "lease_budget" ? "worker lease budget window"
    : reason === "cache_window" ? "prompt-cache window"
    : reason === "poll" ? "status check"
    : "wait slice elapsed";

  diagnostics.push({
    severity: "info",
    code: "job_running",
    message: `Command still running (${reasonNote}; jobId=${job.id}, elapsed=${elapsedSeconds}s, hard kill in ${remainingTimeoutSeconds}s${clampedByLease ? ", clamped to worker lease" : ""}).${text ? "" : " (no new output since last check)"} Call bash({ jobId: "${job.id}" }) to keep waiting, bash({ jobId: "${job.id}", timeout: N }) to extend deadline, or bash({ jobId: "${job.id}", kill: true }) to stop it.`,
  });

  return {
    ...shown,
    structuredOutput: { ...output, status: "running", jobId: job.id, yieldReason: reason, elapsedSeconds, remainingTimeoutSeconds, clampedByLease, ...hint },
    diagnostics,
  };
}

export function createFleetBashTool(opts: {
  readonly jobs: ShellJobManager;
  readonly resolveContext: (convId: string, api: ToolExecutionApi) => BashExecutionContext;
  readonly policy?: Partial<BashPolicyConfig>;
  readonly resolvePolicy?: (convId: string) => Partial<BashPolicyConfig> | undefined;
}): ToolRegistration<typeof bashSchema> {
  const cfg: BashPolicyConfig = { ...DEFAULT_BASH_POLICY, ...opts.policy };
  return defineTool({
    name: "bash",
    description: `Execute a bash command in the current working directory, or wait on / stop a yielded background job via jobId. Returns combined stdout and stderr truncated to the last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (full output is saved to a temp file when truncated). Default hard kill timeout is ${cfg.defaultTimeoutSeconds}s with ${cfg.idleYieldSeconds}s silent idle yield for workers, or ${FIRST_MATE_BASH_TIMEOUT_SECONDS}s with ${FIRST_MATE_IDLE_YIELD_SECONDS}s idle yield for First Mate (max ${cfg.maxTimeoutSeconds}s); pass an explicit timeout to override for known-long commands instead of polling in short loops (passing an explicit timeout disables the silent idle yield). Blocking \`no-mistakes axi run|respond|retry|answer\` calls wait cleanly until a gate or outcome returns while Fleet renews the worker lease. Commands that yield non-destructively return a jobId so you can inspect output and continue waiting (bash({ jobId })) or stop them (bash({ jobId, kill: true })). Stdin is closed (/dev/null); pass non-interactive flags for commands that prompt.`,
    parameters: bashSchema,
    structuredOutputSchema: shellStructuredOutputSchema,
    outputLimits: { retain: "tail" },
    async execute(args, api, context: Context) {
      const convId = String(api.conversationId);
      const command = typeof args.command === "string" && args.command.trim() ? args.command : "";
      const jobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
      if (command && jobId) throw new Error("Provide either command or jobId, not both.");
      if (!command && !jobId) throw new Error("Provide command to start a shell command, or jobId to check/wait/kill a yielded job.");

      const existingJob = jobId ? opts.jobs.get(convId, jobId) : undefined;
      if (jobId && !existingJob) throw new Error(`Unknown or expired bash jobId: ${args.jobId}`);
      const blockingWait = existingJob ? existingJob.blockingWait : isBlockingNoMistakesCommand(command);

      const agent = await api.agent(context).catch(() => undefined);
      const provider = agent?.model?.provider;
      const execCtx = opts.resolveContext(convId, api);
      const effectivePolicy = opts.resolvePolicy ? opts.resolvePolicy(convId) : opts.policy;
      const plan = resolveBashPolicy({
        explicitTimeout: args.timeout,
        explicitWait: args.wait,
        provider,
        remainingLeaseMs: execCtx.remainingLeaseMs,
        blockingWait,
        config: effectivePolicy,
      });

      let job: ShellJob;
      if (existingJob) {
        job = existingJob;
        job.onProgress = execCtx.onProgress;
        if (args.kill) await job.kill();
        else if (args.timeout !== undefined) job.updateHardDeadline(args.timeout);
      } else {
        if (args.kill) throw new Error("kill requires jobId.");
        job = opts.jobs.start(convId, command, execCtx, plan.hardTimeoutSeconds, blockingWait);
      }

      const result = await job.waitForSlice(jobId ? { ...plan, idleYieldSeconds: null } : plan, api, context.abortSignal);
      try {
        if (result === "aborted") {
          if (context.abortSignal?.aborted) throw new ExecutionError("aborted", "Command aborted");
          throw new Error("Command aborted");
        }
        return shellResult(job, api, result, plan.clampedByLease);
      } finally {
        if (result === "aborted" || result === "settled") opts.jobs.delete(convId, job.id);
      }
    },
  });
}
