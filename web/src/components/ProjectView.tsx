import { MergeQueueView } from "./MergeQueueView.tsx";
import { memo, useMemo } from "react";
import { isClosed } from "../navigationTree.ts";
import type { Card, FleetConfig, SecretMeta } from "../types.ts";
import { WorkspaceCards, WorkspaceDetail, type WorkspaceDetailNav } from "./WorkspaceDetail.tsx";
import { SettingSection } from "./ui.tsx";

const mergePolicyLabels = { auto: "Automatic", ask_on_breaking: "Ask on breaking changes", ask_always: "Always ask" };
const RECENT_LIMIT = 10;

export const ProjectView = memo(function ProjectView({
  id, config, cards, queue = [], localHostId, secrets, sidebarCollapsed, onToggleSidebar, onSelect,
}: { queue?: import("../../../src/board/mergeQueue.ts").MergeItem[]; id: string; config: Pick<FleetConfig, "repos" | "hosts">; cards: Card[]; localHostId: string; secrets: Pick<SecretMeta, "scope" | "name">[] } & WorkspaceDetailNav) {
  const repo = config.repos.find((r) => r.id === id);
  const hostId = repo?.hostId || localHostId;
  const machine = config.hosts.find((h) => h.id === hostId)?.label ?? (hostId || "local");
  const { active, recent } = useMemo(() => {
    const projectCards = cards.filter((c) => c.project === id).sort((a, b) => b.updatedAt - a.updatedAt);
    return {
      active: projectCards.filter((c) => !isClosed(c)),
      recent: projectCards.filter(isClosed).slice(0, RECENT_LIMIT),
    };
  }, [id, cards]);
  // Match runner scope: global names and this project's names, never masked or resolved values.
  const secretNames = [...new Set(secrets.filter((s) => s.scope === "global" || s.scope === id).map((s) => s.name))].sort();
  const fields = repo ? [
    ["Machine", machine],
    ["Base branch", repo.baseBranch],
    ["Last origin sync", repo.lastSync ? `${new Date(repo.lastSync.at).toLocaleString()} · ${repo.lastSync.state}` : "Not synced yet"],
    ["Merge policy", mergePolicyLabels[repo.mergePolicy]],
    ["Rigor", repo.rigor],
    ["Reviewer cadence", `${repo.review_reviewer_per_round === "fresh" ? "Fresh reviewer each round" : "Same reviewer across rounds"} · max ${repo.maxReviewRounds} rounds`],
    ["Sandbox", repo.sandbox ? "Enabled" : "Disabled"],
    ["Copy-on-write paths", repo.cowPaths.join(", ") || "None"],
  ] : [];

  return (
    <WorkspaceDetail title="Project configuration" sidebarCollapsed={sidebarCollapsed} onToggleSidebar={onToggleSidebar}>
      <div className="flex items-baseline gap-2.5 flex-wrap">
        <h1 className="text-[22px] font-semibold tracking-tight text-[var(--text-primary)]">{repo?.name ?? id}</h1>
        {repo && repo.name !== id && <code className="font-mono text-[12.5px] text-[var(--text-muted)]">{id}</code>}
      </div>
      {repo ? (
        <>
          <MergeQueueView project={id} rows={queue} />
          <SettingSection title="Configuration" description="Read-only project settings.">
            <dl className="divide-y divide-[var(--border-hairline)]">
              {fields.map(([label, value]) => (
                <div key={label} className="px-4 py-2.5 grid gap-1 sm:grid-cols-[11rem_minmax(0,1fr)]">
                  <dt className="font-medium">{label}</dt>
                  <dd className="text-[var(--text-secondary)] break-words">{value}</dd>
                </div>
              ))}
            </dl>
            <details className="px-4 py-2.5">
              <summary className="cursor-pointer font-medium">Startup script (read-only)</summary>
              <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-words rounded-lg bg-[var(--bg-elevated)] p-3 text-[12px] text-[var(--text-secondary)]">{repo.startupScript || "No startup script configured."}</pre>
            </details>
          </SettingSection>
          <SettingSection title="Secret names" description="Global and project-scoped names available to this project's startup script.">
            <div className="p-4 flex flex-wrap gap-2 text-[var(--text-muted)]">
              {secretNames.length ? secretNames.map((name) => <code key={name} className="rounded-md bg-[var(--bg-elevated)] px-2 py-0.5 break-all">{name}</code>) : "No secrets configured."}
            </div>
          </SettingSection>
        </>
      ) : <p className="text-[var(--text-muted)]">This project is no longer configured.</p>}
      <WorkspaceCards title="Active cards" empty="No active cards." cards={active} onSelect={onSelect} />
      <WorkspaceCards title="Recently closed" empty="No recently closed cards." cards={recent} onSelect={onSelect} />
    </WorkspaceDetail>
  );
});
