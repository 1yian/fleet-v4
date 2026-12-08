import { useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { api } from "../api.ts";
import { Button, SettingSection, Textarea } from "./ui.tsx";

export function InstructionsSection({ mateId, mateName, charterRevision }: { mateId: string; mateName: string; charterRevision: number }) {
  const [charter, setCharter] = useState<string | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [saveError, setSaveError] = useState("");

  useEffect(() => {
    if (saving) return;
    let ignore = false;
    api.getCharter(mateId).then(
      (res) => { if (!ignore) { setCharter(res.charter); setLoadError(""); } },
      (err) => { if (!ignore) setLoadError(err instanceof Error ? err.message : String(err)); },
    );
    return () => { ignore = true; };
  }, [mateId, charterRevision, saving]);

  const save = async () => {
    if (draft === null || saving) return;
    setSaving(true);
    setSaveError("");
    try {
      const res = await api.saveCharter(mateId, draft);
      setCharter(res.charter);
      setDraft(null);
      setSaved(true);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingSection title="Instructions" description={`Baseline charter for ${mateName}. Learned preferences are stored separately in Memory.`}
      action={charter !== null && draft === null && !loadError && (
        <Button variant="secondary" size="xs" onClick={() => { setDraft(charter); setSaved(false); }}>Edit instructions</Button>
      )}>
      {draft !== null ? (
        <form className="p-4 space-y-2" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <Textarea aria-label={`${mateName} instructions`} value={draft} onChange={(e) => setDraft(e.target.value)} rows={6} disabled={saving} className="font-mono text-[12.5px]" />
          {saveError && <p role="alert" className="text-[var(--danger)]">Could not save instructions: {saveError}</p>}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="xs" disabled={saving} onClick={() => { setDraft(null); setSaveError(""); }}>Cancel</Button>
            <Button type="submit" variant="primary" size="xs" disabled={saving || draft === charter}>
              {saving ? "Saving..." : "Save instructions"}
            </Button>
          </div>
        </form>
      ) : (
        <div className="fleet-prose p-4 overflow-x-auto">
          {loadError ? <p role="alert">Could not load instructions: {loadError}</p>
            : charter === null ? "Loading instructions..."
              : <ReactMarkdown remarkPlugins={[remarkGfm]}>{charter || "No charter configured."}</ReactMarkdown>}
          {saved && <p role="status" className="text-[var(--ok)]">Instructions saved.</p>}
        </div>
      )}
    </SettingSection>
  );
}
