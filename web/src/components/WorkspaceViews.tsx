import { memo, useEffect, useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { api } from "../api.ts";
import { isClosed } from "../navigationTree.ts";
import type { Card, FleetConfig, SecretMeta } from "../types.ts";
import { CardStatusLabel } from "./CardStatusGlyph.tsx";
import type { NavView } from "./Sidebar.tsx";
import { Button, errorMessage, SettingSection, SidebarOpenButton, Textarea } from "./ui.tsx";

interface NavProps { onSelect: (view: NavView) => void; }

export async function createLane(name: string) {
  const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  if (!id) return;
  await api.saveLane({ id, name, parentMateId: "firstmate", description: "", allowedRepos: [], tier: "orchestrator" });
  return id;
}

const WorkspaceCards = ({ title, empty, cards, onSelect }: { title: string; empty: string; cards: Card[]; onSelect: NavProps["onSelect"] }) => (
  <SettingSection title={`${title} · ${cards.length}`}>
    {cards.length === 0 && <p className="p-4 text-[var(--text-muted)]">{empty}</p>}
    {cards.map((c) => <button key={c.id} type="button" className="w-full px-4 py-2.5 flex justify-between gap-3 text-left hover:bg-[var(--bg-hover)] cursor-pointer transition-colors" onClick={() => onSelect({ kind: "card", cardId: c.id })}><span className="text-[var(--text-primary)]">{c.title}</span><CardStatusLabel card={c} /></button>)}
  </SettingSection>
);

export function InstructionsSection({ mateId, mateName, charterRevision, title = "Instructions", description, emptyText = "No charter configured." }: { mateId: string; mateName: string; charterRevision: number; title?: string; description?: string; emptyText?: string }) {
  const [charter, setCharter] = useState<string | null>(null), [draft, setDraft] = useState<string | null>(null), [saving, setSaving] = useState(false), [saved, setSaved] = useState(false), [loadError, setLoadError] = useState(""), [saveError, setSaveError] = useState("");
  useEffect(() => {
    if (saving) return;
    let ignore = false;
    api.getCharter(mateId).then((r) => { if (!ignore) { setCharter(r.charter); setLoadError(""); } }, (e) => { if (!ignore) setLoadError(errorMessage(e)); });
    return () => { ignore = true; };
  }, [mateId, charterRevision, saving]);
  const save = async () => {
    if (draft === null || saving) return;
    setSaving(true); setSaveError("");
    try { setCharter((await api.saveCharter(mateId, draft)).charter); setDraft(null); setSaved(true); }
    catch (err) { setSaveError(errorMessage(err)); } finally { setSaving(false); }
  };
  return (
    <SettingSection title={title} description={description ?? `Baseline charter for ${mateName}. Learned preferences are stored separately in Memory.`} action={charter !== null && draft === null && !loadError && <Button size="xs" onClick={() => { setDraft(charter); setSaved(false); }}>Edit instructions</Button>}>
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
          {loadError ? <p role="alert">Could not load instructions: {loadError}</p> : charter === null ? "Loading instructions..." : <ReactMarkdown remarkPlugins={[remarkGfm]}>{charter || emptyText}</ReactMarkdown>}
          {saved && <p role="status" className="text-[var(--ok)]">Instructions saved.</p>}
        </div>
      )}
    </SettingSection>
  );
}

export const ProjectView = memo(function ProjectView({ id, config, cards, secrets, onSelect }: { id: string; config: Pick<FleetConfig, "repos" | "hosts">; cards: Card[]; secrets: Pick<SecretMeta, "scope" | "name">[] } & NavProps) {
  const repo = config.repos.find((r) => r.id === id), hostId = repo?.hostId, machine = config.hosts.find((h) => h.id === hostId)?.label ?? (hostId || "Automatic");
  const { active, recent } = useMemo(() => { const pc = cards.filter((c) => c.project === id).sort((a, b) => b.updatedAt - a.updatedAt); return { active: pc.filter((c) => !isClosed(c)), recent: pc.filter(isClosed).slice(0, 10) }; }, [id, cards]);
  const secretNames = [...new Set(secrets.filter((s) => s.scope === "global" || s.scope === id).map((s) => s.name))].sort();
  const fields = repo ? [
    ["Preferred machine", machine], ["Base branch", repo.baseBranch],
    ["Last origin sync", repo.lastSync ? `${new Date(repo.lastSync.at).toLocaleString()} · ${repo.lastSync.state}` : "Not synced yet"],
    ["Copy-on-write paths", repo.cowPaths.join(", ") || "None"],
  ] : [];
  return (
    <div className="h-full overflow-y-auto bg-[var(--bg-canvas)]">
      <header className="h-14 px-5 sm:px-7 border-b border-[var(--border-hairline)] flex justify-between gap-3 items-center">
        <div className="flex items-center gap-2"><SidebarOpenButton /><span className="text-[14.5px] font-medium text-[var(--text-secondary)]">Project configuration</span></div>
      </header>
      <article className="fleet-view-enter mx-auto max-w-3xl p-5 sm:p-8 space-y-7 text-[14px]">
        <div className="flex items-baseline gap-2.5 flex-wrap"><h1 className="text-[22px] font-semibold tracking-tight text-[var(--text-primary)]">{repo?.name ?? id}</h1>{repo && repo.name !== id && <code className="font-mono text-[12.5px] text-[var(--text-muted)]">{id}</code>}</div>
        {repo ? <>
          <SettingSection title="Configuration" description="Read-only project settings.">
            <dl className="divide-y divide-[var(--border-hairline)]">{fields.map(([label, value]) => <div key={label} className="px-4 py-2.5 grid gap-1 sm:grid-cols-[11rem_minmax(0,1fr)]"><dt className="font-medium">{label}</dt><dd className="text-[var(--text-secondary)] break-words">{value}</dd></div>)}</dl>
            <details className="px-4 py-2.5"><summary className="cursor-pointer font-medium">Startup script (read-only)</summary><pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-words rounded-lg bg-[var(--bg-elevated)] p-3 text-[12px] text-[var(--text-secondary)]">{repo.startupScript || "No startup script configured."}</pre></details>
          </SettingSection>
          <SettingSection title="Secret names" description="Global and project-scoped names available to this project's startup script."><div className="p-4 flex flex-wrap gap-2 text-[var(--text-muted)]">{secretNames.length ? secretNames.map((n) => <code key={n} className="rounded-md bg-[var(--bg-elevated)] px-2 py-0.5 break-all">{n}</code>) : "No secrets configured."}</div></SettingSection>
        </> : <p className="text-[var(--text-muted)]">This project is no longer configured.</p>}
        <WorkspaceCards title="Active cards" empty="No active cards." cards={active} onSelect={onSelect} />
        <WorkspaceCards title="Recently closed" empty="No recently closed cards." cards={recent} onSelect={onSelect} />
      </article>
    </div>
  );
});
