import type { AxiResult } from "./engine.ts";

const help = `fleet-review read <file|diff|range-diff> <path> [offset]
fleet-review verdict '<JSON>'
Verdict: {head, code:clear|findings|blocked, risk:low|medium|high, note, findings:[{id,severity:error|warning|info,file,line,text,action:auto-fix|ask-user|no-op}]}`;
export async function runReviewerAxi(args: readonly string[], backend: { read(kind: string, path: string, offset: number): Promise<string>; verdict(raw: unknown): void }): Promise<AxiResult> {
  try {
    if (!args.length || args[0] === "--help") return { exitCode: 0, stdout: help };
    if (args[0] === "read" && (args.length === 3 || args.length === 4)) return { exitCode: 0, stdout: await backend.read(args[1]!, args[2]!, Number(args[3] ?? 0)) };
    if (args[0] === "verdict" && args.length === 2) { backend.verdict(JSON.parse(args[1]!)); return { exitCode: 0, stdout: "Verdict accepted; end your turn." }; }
    return { exitCode: 2, stdout: help };
  } catch (err) { return { exitCode: 1, stdout: String(err) }; }
}
