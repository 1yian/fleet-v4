import { memo, useEffect, useMemo, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { api } from "../api.ts";
import { isClosed } from "../navigationTree.ts";
import type { Card, FleetConfig, MergeItem, SecretMeta } from "../types.ts";
import { CardStatusLabel } from "./CardStatusGlyph.tsx";
import type { NavView } from "./Sidebar.tsx";
import { Button, SettingSection, SidebarOpenButton, Textarea } from "./ui.tsx";

interface NavProps { sidebarCollapsed?: boolean; onToggleSidebar?: () => void; onSelect: (view: NavView) => void; }
const mergePolicyLabels = { auto: "Automatic", ask_on_breaking: "Ask on breaking changes", ask_always: "Always ask" };

function WorkspaceDetail({ title, action, sidebarCollapsed, onToggleSidebar, children }: { title: string; action?: ReactNode; children: ReactNode } & Pick<NavProps, "sidebarCollapsed" | "onToggleSidebar">) {
  return (
    <div className="h-full overflow-y-auto bg-[var(--bg-canvas)]">
      <header className="h-14 px-5 sm:px-7 border-b border-[var(--border-hairline)] flex justify-between gap-3 items-center">
        <div className="flex items-center gap-2"><SidebarOpenButton show={sidebarCollapsed} onClick={onToggleSidebar} /><span className="text-[14.5px] font-medium text-[var(--text-secondary)]">{title}</span></div>
        {action}
      </header>
      <article className="fleet-view-enter mx-auto max-w-3xl p-5 sm:p-8 space-y-7 text-[14px]">{children}</article>
    </div>
  );
}

const WorkspaceCards = ({ title, empty, cards, onSelect }: { title: string; empty: string; cards: Card[]; onSelect: NavProps["onSelect"] }) => (
  <SettingSection title={`${title} · ${cards.length}`}>
    {cards.length === 0 && <p className="p-4 text-[var(--text-muted)]">{empty}</p>}
    {cards.map((c) => <button key={c.id} type="button" className="w-full px-4 py-2.5 flex justify-between gap-3 text-left hover:bg-[var(--bg-hover)] cursor-pointer transition-colors" onClick={() => onSelect({ kind: "card", cardId: c.id })}><span className="text-[var(--text-primary)]">{c.title}</span><CardStatusLabel card={c} /></button>)}
  </SettingSection>
);

export function InstructionsSection({ mateId, mateName, charterRevision }: { mateId: string; mateName: string; charterRevision: number }) {
  const [charter, setCharter] = useState<string | null>(null), [draft, setDraft] = useState<string | null>(null), [saving, setSaving] = useState(false), [saved, setSaved] = useState(false), [loadError, setLoadError] = useState(""), [saveError, setSaveError] = useState("");
  useEffect(() => {
    if (saving) return;
    let ignore = false;
    api.getCharter(mateId).then((r) => { if (!ignore) { setCharter(r.charter); setLoadError(""); } }, (e) => { if (!ignore) setLoadError(e instanceof Error ? e.message : String(e)); });
    return () => { ignore = true; };
  }, [mateId, charterRevision, saving]);
  const save = async () => {
    if (draft === null || saving) return;
    setSaving(true); setSaveError("");
    try { setCharter((await api.saveCharter(mateId, draft)).charter); setDraft(null); setSaved(true); }
    catch (err) { setSaveError(err instanceof Error ? err.message : String(err)); } finally { setSaving(false); }
  };
  return (
    <SettingSection title="Instructions" description={`Baseline charter for ${mateName}. Learned preferences are stored separately in Memory.`} action={charter !== null && draft === null && !loadError && <Button variant="secondary" size="xs" onClick={() => { setDraft(charter); setSaved(false); }}>Edit instructions</Button>}>
      {draft !== null ? (
        <form className="p-4 space-y-2" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <Textarea aria-label={`${mateName} instructions`} value={draft} onChange={(e) => setDraft(e.target.value)} rows={6} disabled={saving} className="font-mono text-[12.5px]" />
          {saveError && <p role="alert" className="text-[var(--danger)]">Could not save instructions: {saveError}</p>}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="xs" disabled={saving} onClick={() => { setDraft(null); setSaveError(""); }}>Cancel</Button>
            <Button type="submit" variant="primary" size="xs" disabled={saving || draft === charter}>{saving ? "Saving..." : "Save instructions"}</Button>
          </div>
        </form>
      ) : (
        <div className="fleet-prose p-4 overflow-x-auto">
          {loadError ? <p role="alert">Could not load instructions: {loadError}</p> : charter === null ? "Loading instructions..." : <ReactMarkdown remarkPlugins={[remarkGfm]}>{charter || "No charter configured."}</ReactMarkdown>}
          {saved && <p role="status" className="text-[var(--ok)]">Instructions saved.</p>}
        </div>
      )}
    </SettingSection>
  );
}

function MergeQueueView({ project, rows }: { project: string; rows: MergeItem[] }) {
  const [token, setToken] = useState(""), [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const change = async (id: string, action: string) => { setBusy(true); setError(""); try { await api.manageQueue(project, id, action, token.trim()); } catch (e) { setError(String(e)); } finally { setBusy(false); } };
  const active = rows.filter((r) => r.phase !== "pending"), disabled = busy || !token.trim();
  return (
    <section>
      <h2>Merge queue: {rows.length} · next: {active[0]?.id ?? "—"}</h2>
      {rows.length > 0 && <>
        <input type="password" aria-label="Captain operator token" placeholder="Operator token to manage queue" value={token} onChange={(e) => setToken(e.target.value)} />
        <ul>{rows.map((row, index) => {
          const reorderable = row.phase !== "pending" && row.phase !== "builder";
          return <li key={row.id} className="flex flex-wrap gap-3 items-center break-all">
            <span>{row.phase !== "pending" && `#${index + 1} · `}{row.id} · {row.phase}</span>
            {reorderable && index > 0 && !(index === 1 && active[0]?.phase === "builder") && <button disabled={disabled} onClick={() => void change(row.id, "up")}>Move up</button>}
            {reorderable && index < active.length - 1 && <button disabled={disabled} onClick={() => void change(row.id, "down")}>Move down</button>}
            {(row.phase === "builder" || (row.phase === "ready" && index < active.length - 1)) && <button disabled={disabled} onClick={() => void change(row.id, "yield")}>Yield</button>}
            {row.phase === "blocked" && <button disabled={disabled} onClick={() => void change(row.id, "retry")}>Retry upstream</button>}
            <button disabled={disabled} onClick={() => void change(row.id, "remove")}>Remove</button>
          </li>;
        })}</ul>
      </>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

export function LaneView({ id, config, cards, charterRevision, sidebarCollapsed, onToggleSidebar, onSelect }: { id: string; config: FleetConfig; cards: Card[]; charterRevision: number } & NavProps) {
  const lane = config.lanes.find((l) => l.id === id);
  if (!lane) return <p className="p-6 text-[var(--text-muted)]">This lane no longer exists.</p>;
  const parent = config.lanes.find((l) => l.id === lane.parentMateId), children = config.lanes.filter((l) => l.parentMateId === id);
  const active = cards.filter((c) => c.mate === id && !isClosed(c)), repos = lane.allowedRepos.length ? lane.allowedRepos : config.repos.map((r) => r.id);
  const link = "cursor-pointer text-[var(--brand)] hover:underline text-left";
  return (
    <WorkspaceDetail title="Lane configuration" sidebarCollapsed={sidebarCollapsed} onToggleSidebar={onToggleSidebar} action={<Button size="sm" onClick={() => onSelect({ kind: "chat", mateId: id })}>Open lane chat</Button>}>
      <div className="space-y-2">
        <button type="button" className={link} onClick={() => onSelect(parent ? { kind: "lane", laneId: parent.id } : { kind: "chat", mateId: "firstmate" })}>Parent: {parent?.name ?? "First Mate"}</button>
        <div className="flex items-baseline gap-2.5 flex-wrap"><h1 className="text-[22px] font-semibold tracking-tight text-[var(--text-primary)]">{lane.name}</h1><code className="font-mono text-[12.5px] text-[var(--text-muted)]">{id}</code></div>
        <p className="text-[var(--text-secondary)]">{lane.description || "No description configured."}</p>
      </div>
      <InstructionsSection key={id} mateId={id} mateName={lane.name} charterRevision={charterRevision} />
      <SettingSection title="Allowed projects" description={lane.allowedRepos.length ? "Limited to the listed projects." : "All configured projects are allowed."}>
        {repos.length === 0 && <p className="p-4 text-[var(--text-muted)]">No projects configured.</p>}
        {repos.map((repoId) => {
          const repo = config.repos.find((r) => r.id === repoId);
          if (!repo) return <p key={repoId} className="p-4 text-[var(--text-muted)]">{repoId} · Not configured</p>;
          return <div className="p-4 space-y-1" key={repoId}><button type="button" className={link} onClick={() => onSelect({ kind: "project", projectId: repo.id, mateId: id })}>{repo.name}</button><p className="text-[13px] text-[var(--text-secondary)]">Preferred machine: {config.hosts.find((h) => h.id === repo.hostId)?.label ?? (repo.hostId || "Automatic")} · Base: {repo.baseBranch} · Merge: {repo.mergePolicy} · Rigor: {repo.rigor}</p></div>;
        })}
      </SettingSection>
      <SettingSection title={`Child lanes · ${children.length}`}><div className="p-4 flex flex-wrap gap-3">{children.length ? children.map((l) => <button key={l.id} type="button" className={link} onClick={() => onSelect({ kind: "lane", laneId: l.id })}>{l.name}</button>) : <span className="text-[var(--text-muted)]">No child lanes.</span>}</div></SettingSection>
      <WorkspaceCards title="Active cards" empty="No active cards." cards={active} onSelect={onSelect} />
      <p className="text-[12.5px] text-[var(--text-muted)]">To change other lane settings, ask a mate to manage the lane using fleet_setup.</p>
    </WorkspaceDetail>
  );
}

export const ProjectView = memo(function ProjectView({ id, config, cards, queue = [], secrets, sidebarCollapsed, onToggleSidebar, onSelect }: { queue?: MergeItem[]; id: string; config: Pick<FleetConfig, "repos" | "hosts">; cards: Card[]; secrets: Pick<SecretMeta, "scope" | "name">[] } & NavProps) {
  const repo = config.repos.find((r) => r.id === id), hostId = repo?.hostId, machine = config.hosts.find((h) => h.id === hostId)?.label ?? (hostId || "Automatic");
  const { active, recent } = useMemo(() => { const pc = cards.filter((c) => c.project === id).sort((a, b) => b.updatedAt - a.updatedAt); return { active: pc.filter((c) => !isClosed(c)), recent: pc.filter(isClosed).slice(0, 10) }; }, [id, cards]);
  const secretNames = [...new Set(secrets.filter((s) => s.scope === "global" || s.scope === id).map((s) => s.name))].sort();
  const fields = repo ? [
    ["Preferred machine", machine], ["Base branch", repo.baseBranch],
    ["Last origin sync", repo.lastSync ? `${new Date(repo.lastSync.at).toLocaleString()} · ${repo.lastSync.state}` : "Not synced yet"],
    ["Merge policy", mergePolicyLabels[repo.mergePolicy]], ["Rigor", repo.rigor],
    ["Reviewer cadence", `${repo.review_reviewer_per_round === "fresh" ? "Fresh reviewer each round" : "Same reviewer across rounds"} · max ${repo.maxReviewRounds} rounds`],
    ["Sandbox", repo.sandbox ? "Enabled" : "Disabled"], ["Copy-on-write paths", repo.cowPaths.join(", ") || "None"],
  ] : [];
  return (
    <WorkspaceDetail title="Project configuration" sidebarCollapsed={sidebarCollapsed} onToggleSidebar={onToggleSidebar}>
      <div className="flex items-baseline gap-2.5 flex-wrap"><h1 className="text-[22px] font-semibold tracking-tight text-[var(--text-primary)]">{repo?.name ?? id}</h1>{repo && repo.name !== id && <code className="font-mono text-[12.5px] text-[var(--text-muted)]">{id}</code>}</div>
      {repo ? <>
        <MergeQueueView project={id} rows={queue} />
        <SettingSection title="Configuration" description="Read-only project settings.">
          <dl className="divide-y divide-[var(--border-hairline)]">{fields.map(([label, value]) => <div key={label} className="px-4 py-2.5 grid gap-1 sm:grid-cols-[11rem_minmax(0,1fr)]"><dt className="font-medium">{label}</dt><dd className="text-[var(--text-secondary)] break-words">{value}</dd></div>)}</dl>
          <details className="px-4 py-2.5"><summary className="cursor-pointer font-medium">Startup script (read-only)</summary><pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-words rounded-lg bg-[var(--bg-elevated)] p-3 text-[12px] text-[var(--text-secondary)]">{repo.startupScript || "No startup script configured."}</pre></details>
        </SettingSection>
        <SettingSection title="Secret names" description="Global and project-scoped names available to this project's startup script."><div className="p-4 flex flex-wrap gap-2 text-[var(--text-muted)]">{secretNames.length ? secretNames.map((n) => <code key={n} className="rounded-md bg-[var(--bg-elevated)] px-2 py-0.5 break-all">{n}</code>) : "No secrets configured."}</div></SettingSection>
      </> : <p className="text-[var(--text-muted)]">This project is no longer configured.</p>}
      <WorkspaceCards title="Active cards" empty="No active cards." cards={active} onSelect={onSelect} />
      <WorkspaceCards title="Recently closed" empty="No recently closed cards." cards={recent} onSelect={onSelect} />
    </WorkspaceDetail>
  );
});
