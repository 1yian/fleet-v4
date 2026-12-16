import { useEffect, useState } from "react";
import { SECRET_NAME_RE } from "../../../src/security/secretName.ts";
import { BookOpenText, KeyRound, Pencil, Plus, Trash2, X } from "lucide-react";
import { api } from "../api.ts";
import type { SecretMeta, SourceConfig } from "../types.ts";
import { Button, errorMessage, Input, SettingSection, Textarea } from "./ui.tsx";

interface Props { sources: SourceConfig[]; secrets: SecretMeta[]; onRefresh: () => Promise<void> }

export function SourcesView({ sources, secrets, onRefresh }: Props) {
  const [editing, setEditing] = useState<string | null>(null);
  useEffect(() => { if (editing && !sources.some((s) => s.id === editing)) setEditing(null); }, [editing, sources]);
  const masks = new Map(secrets.filter((s) => s.scope === "sources").map((s) => [s.name, s.masked]));
  const add = <Button variant="primary" onClick={() => setEditing("")}><Plus className="size-4" /> Add source</Button>;
  const editor = { masks, onRefresh, close: () => setEditing(null) };
  return <SettingSection title="Sources" description="All Fleet agents can read these notes and use linked secrets in bash." action={sources.length > 0 && editing === null && add}>
    {!sources.length && editing === null && <div className="flex flex-col items-center text-center px-6 py-10">
      <BookOpenText className="size-6 text-[var(--text-muted)]" />
      <h3 className="mt-3 text-[15px] font-medium">No sources yet</h3>
      <p className="mt-1 mb-5 max-w-80 text-[13px] text-[var(--text-secondary)]">Describe an account, a CLI command, or a site to open in the browser.</p>
      {add}
    </div>}
    {editing === "" && <SourceEditor {...editor} />}
    {sources.map((source) => editing === source.id ? <SourceEditor key={source.id} source={source} {...editor} /> :
      <article key={source.id} className="px-4 sm:px-5 py-4 [overflow-wrap:anywhere]">
        <div className="flex items-center justify-between gap-3">
          <h3 className="font-medium text-[14.5px]">{source.name}</h3>
          <Button size="xs" variant="ghost" className="shrink-0 -mr-2" aria-label={`Edit ${source.name}`} disabled={editing !== null} onClick={() => setEditing(source.id)}><Pencil className="size-3.5" /> Edit</Button>
        </div>
        {source.notes && <p className="mt-1 whitespace-pre-wrap text-[13.5px] text-[var(--text-secondary)]">{source.notes}</p>}
        {source.secrets.length > 0 && <div className="mt-3 flex flex-wrap gap-2">
          {source.secrets.map((name) => <SecretLabel key={name} name={name} mask={masks.get(name)} />)}
        </div>}
      </article>)}
  </SettingSection>;
}

function SecretLabel({ name, mask }: { name: string; mask?: string }) {
  return <span className="inline-flex items-center gap-2 rounded-md bg-[var(--bg-elevated)] px-2 py-1 font-mono text-[12px] [overflow-wrap:anywhere]">
    <KeyRound className="size-3.5 shrink-0 text-[var(--text-muted)]" />{name}<span className="shrink-0 text-[var(--text-muted)]">{mask ?? "Not set"}</span>
  </span>;
}

function SourceEditor({ source, masks, onRefresh, close }: { source?: SourceConfig; masks: Map<string, string>; onRefresh: Props["onRefresh"]; close: () => void }) {
  const [name, setName] = useState(source?.name ?? ""), [notes, setNotes] = useState(source?.notes ?? "");
  const [secret, setSecret] = useState<{ name: string; value: string }>();
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const run = async (action: () => Promise<unknown>, finish = true) => {
    setBusy(true); setError("");
    try { await action(); await onRefresh(); if (finish) close(); }
    catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };
  return <form className="px-4 sm:px-5 py-4" onSubmit={(e) => {
    e.preventDefault();
    void run(() => api.saveSource({ id: source?.id, name, notes, newSecret: secret }));
  }}>
    <fieldset disabled={busy} className="min-w-0 space-y-4 text-[13px] text-[var(--text-secondary)]">
      <label className="grid gap-1">Name<Input required autoFocus={!source} value={name} onChange={(e) => setName(e.target.value)} placeholder="Personal mail" /></label>
      <label className="grid gap-1">Notes<Textarea rows={4} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Which account, CLI command, or browser site should agents use? When should they ask first?" /></label>
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">Secrets
          {secret ? <Button size="xs" variant="ghost" aria-label="Cancel new secret" onClick={() => setSecret(undefined)}><X className="size-4" /></Button>
            : <Button size="xs" onClick={() => setSecret({ name: "", value: "" })}><Plus className="size-3.5" /> Add secret</Button>}
        </div>
        {source?.secrets.map((key) => <div key={key} className="flex items-center justify-between gap-2">
          <SecretLabel name={key} mask={masks.get(key)} />
          <Button size="xs" variant="ghost" aria-label={`Delete secret ${key}`} onClick={() => {
            if (window.confirm(`Delete ${key} from the vault and all linked sources?`)) void run(() => api.deleteSecret("sources", key), false);
          }}><Trash2 className="size-3.5" /></Button>
        </div>)}
        {secret && <div className="grid gap-2 sm:grid-cols-2">
          <Input autoFocus required aria-label="Secret name" autoComplete="off" pattern={SECRET_NAME_RE.source} title="Use letters, numbers and underscores, starting with a letter or underscore (64 characters max)." className="min-w-0 font-mono" placeholder="SECRET_NAME" value={secret.name} onChange={(e) => setSecret({ ...secret, name: e.target.value.trim() })} />
          <Input required aria-label="Secret value" type="password" autoComplete="new-password" className="min-w-0" placeholder="Value (write-only)" minLength={6} value={secret.value} onChange={(e) => setSecret({ ...secret, value: e.target.value })} />
        </div>}
      </div>
      {error && <p role="alert" className="text-[var(--danger)]">{error}</p>}
      <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border-hairline)] pt-4">
        {source && <Button variant="danger" aria-label="Delete source" onClick={() => {
          if (window.confirm(`Delete ${source.name} and any secrets used only by this source?`)) void run(() => api.deleteSource(source.id));
        }}><Trash2 className="size-3.5" /> Delete</Button>}
        <Button variant="ghost" className="ml-auto" onClick={close}>Cancel</Button>
        <Button variant="primary" type="submit" disabled={!name.trim()}>Save</Button>
      </div>
    </fieldset>
  </form>;
}
