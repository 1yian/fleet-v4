import { useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { api } from "../api.ts";
import { isClosed } from "../navigationTree.ts";
import type { Card, FleetConfig } from "../types.ts";
import { WorkspaceCards, WorkspaceDetail, type WorkspaceDetailNav } from "./WorkspaceDetail.tsx";
import { Button, SettingSection } from "./ui.tsx";

export function LaneView({
  id, config, cards, charterRevision, sidebarCollapsed, onToggleSidebar, onSelect,
}: {
  id: string;
  config: FleetConfig;
  cards: Card[];
  charterRevision: number;
} & WorkspaceDetailNav) {
  const lane = config.lanes.find((l) => l.id === id);
  const [charter, setCharter] = useState<string | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let ignore = false;
    api.getCharter(id).then(
      (res) => { if (!ignore) { setCharter(res.charter); setError(""); } },
      (err: Error) => { if (!ignore) setError(err.message); },
    );
    return () => { ignore = true; };
  }, [id, charterRevision]);

  if (!lane) return <p className="p-6 text-[var(--text-muted)]">This lane no longer exists.</p>;
  const parent = config.lanes.find((l) => l.id === lane.parentMateId);
  const children = config.lanes.filter((l) => l.parentMateId === id);
  const active = cards.filter((c) => c.mate === id && !isClosed(c));
  const repos = lane.allowedRepos.length ? lane.allowedRepos : config.repos.map((r) => r.id);
  const link = "cursor-pointer text-[var(--brand)] hover:underline text-left";

  return (
    <WorkspaceDetail title="Lane configuration" sidebarCollapsed={sidebarCollapsed} onToggleSidebar={onToggleSidebar}
      action={<Button size="sm" onClick={() => onSelect({ kind: "chat", mateId: id })}>Open lane chat</Button>}>
        <div className="space-y-2">
          <button type="button" className={link} onClick={() => onSelect(parent ? { kind: "lane", laneId: parent.id } : { kind: "chat", mateId: "firstmate" })}>
            Parent: {parent?.name ?? "First Mate"}
          </button>
          <div className="flex items-baseline gap-2.5 flex-wrap">
            <h1 className="text-[22px] font-semibold tracking-tight text-[var(--text-primary)]">{lane.name}</h1>
            <code className="font-mono text-[12.5px] text-[var(--text-muted)]">{id}</code>
          </div>
          <p className="text-[var(--text-secondary)]">{lane.description || "No description configured."}</p>
        </div>

        <SettingSection title="Charter">
          <div className="fleet-prose p-4 overflow-x-auto">
            {error ? <p role="alert">Could not load charter: {error}</p>
              : charter === null ? "Loading charter..."
                : <ReactMarkdown remarkPlugins={[remarkGfm]}>{charter || "No charter configured."}</ReactMarkdown>}
          </div>
        </SettingSection>

        <SettingSection title="Allowed projects" description={lane.allowedRepos.length ? "Limited to the listed projects." : "All configured projects are allowed."}>
          {repos.length === 0 && <p className="p-4 text-[var(--text-muted)]">No projects configured.</p>}
          {repos.map((repoId) => {
            const repo = config.repos.find((r) => r.id === repoId);
            if (!repo) return <p key={repoId} className="p-4 text-[var(--text-muted)]">{repoId} · Not configured</p>;
            return (
              <div className="p-4 space-y-1" key={repoId}>
                <button type="button" className={link} onClick={() => onSelect({ kind: "project", projectId: repo.id, mateId: id })}>{repo.name}</button>
                <p className="text-[13px] text-[var(--text-secondary)]">
                  Machine: {config.hosts.find((h) => h.id === repo.hostId)?.label ?? (repo.hostId || "local")} · Base: {repo.baseBranch} · Merge: {repo.mergePolicy} · Rigor: {repo.rigor}
                </p>
              </div>
            );
          })}
        </SettingSection>

        <SettingSection title={`Child lanes · ${children.length}`}>
          <div className="p-4 flex flex-wrap gap-3">
            {children.length ? children.map((l) => <button key={l.id} type="button" className={link} onClick={() => onSelect({ kind: "lane", laneId: l.id })}>{l.name}</button>) : <span className="text-[var(--text-muted)]">No child lanes.</span>}
          </div>
        </SettingSection>

        <WorkspaceCards title="Active cards" empty="No active cards." cards={active} onSelect={onSelect} />

        <p className="text-[12.5px] text-[var(--text-muted)]">Read-only configuration. Ask a mate to manage lanes using fleet_setup or edit the charter in lane chat.</p>
    </WorkspaceDetail>
  );
}
