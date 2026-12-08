export function elapsed(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
}

export function ThinkingDisclosure({ text, duration }: { text: string; duration?: number }) {
  const preview = text.trim().split(/(?<=[.!?])\s|\n/)[0];
  return (
    <details className="text-[13px] text-[var(--text-muted)]">
      <summary className="cursor-pointer truncate leading-[30px]" title={preview}>
        Thinking{duration !== undefined && ` · ${elapsed(duration)}`} — {preview}
      </summary>
      <p className="max-h-64 overflow-auto whitespace-pre-wrap border-l border-[var(--border-subtle)] pl-3 py-1">{text}</p>
    </details>
  );
}
