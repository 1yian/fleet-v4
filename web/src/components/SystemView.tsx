import { Cpu, ShieldCheck, Zap } from "lucide-react";
import type { AccountStatus, DecisionStats } from "../types.ts";

interface Props {
  accounts: AccountStatus[];
  jev: DecisionStats;
  scrubber: { totalRedactions: number; registeredSecrets: number };
  sandbox: { platform: string; tool: string; available: boolean };
  semaphore: { active: number; maxSlots: number; queued: number };
}

export function SystemView({ accounts, jev, scrubber, sandbox, semaphore }: Props) {
  return (
    <div className="flex flex-col h-full min-w-0 bg-[var(--bg-canvas)]">
      <header className="h-12 shrink-0 px-5 border-b border-[var(--border-subtle)] flex items-center gap-2">
        <Cpu className="h-4 w-4 text-[var(--text-secondary)]" />
        <h1 className="text-[14px] font-semibold text-[var(--text-primary)]">Router, System One (Jev) & Host</h1>
      </header>

      <div className="flex-1 overflow-y-auto px-5 py-6">
        <div className="mx-auto max-w-[880px] space-y-6">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-1">
              <div className="flex items-center gap-1.5 text-xs text-[var(--text-muted)]">
                <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
                OS Sandbox ({sandbox.platform})
              </div>
              <div className="text-sm font-semibold text-[var(--text-primary)]">
                {sandbox.tool} ({sandbox.available ? "ready" : "unavailable"})
              </div>
              <div className="text-[11px] text-[var(--text-muted)]">
                Write-blacklist protecting repos, secrets & Fleet internals
              </div>
            </div>

            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-1">
              <div className="flex items-center gap-1.5 text-xs text-[var(--text-muted)]">
                <Zap className="h-3.5 w-3.5 text-sky-400" />
                System One (Jev)
              </div>
              <div className="text-sm font-semibold text-[var(--text-primary)]">{jev.jevStatus}</div>
              <div className="text-[11px] text-[var(--text-muted)] tabular-nums">
                {jev.answered} answered · {jev.abstained} abstained · {jev.fallbackCalls} fallback
              </div>
            </div>

            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-1">
              <div className="text-xs text-[var(--text-muted)]">Host Semaphore & Shield</div>
              <div className="text-sm font-semibold text-[var(--text-primary)] tabular-nums">
                Slots {semaphore.active}/{semaphore.maxSlots} · {scrubber.totalRedactions} scrubbed
              </div>
              <div className="text-[11px] text-[var(--text-muted)]">
                {scrubber.registeredSecrets} vault secret(s) protected
              </div>
            </div>
          </div>

          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
            <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-4 py-2.5 text-xs font-semibold text-[var(--text-primary)]">
              Model Accounts & Auto-Failover Pool
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] text-[var(--text-muted)]">
                    <th className="px-4 py-2 font-medium">Account</th>
                    <th className="px-4 py-2 font-medium">Family</th>
                    <th className="px-4 py-2 font-medium">Auth</th>
                    <th className="px-4 py-2 font-medium">Status</th>
                    <th className="px-4 py-2 font-medium">Requests</th>
                    <th className="px-4 py-2 font-medium">Tokens</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {accounts.map((acc) => (
                    <tr key={acc.id}>
                      <td className="px-4 py-2.5 font-mono text-[var(--text-primary)]">{acc.id}</td>
                      <td className="px-4 py-2.5 font-mono text-[var(--text-secondary)]">{acc.family}</td>
                      <td className="px-4 py-2.5 font-mono text-[var(--text-muted)]">{acc.authType}</td>
                      <td className="px-4 py-2.5">
                        <span
                          className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                            acc.healthy
                              ? "bg-emerald-500/15 text-emerald-400"
                              : "bg-amber-500/15 text-amber-400"
                          }`}
                        >
                          {acc.healthy ? "healthy" : "cooldown"}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 font-mono tabular-nums text-[var(--text-primary)]">{acc.requests}</td>
                      <td className="px-4 py-2.5 font-mono tabular-nums text-[var(--text-secondary)]">
                        {acc.inputTokens + acc.outputTokens}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
