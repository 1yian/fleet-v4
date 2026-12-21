import { memo, useState } from "react";
import { Streamdown, type StreamdownProps } from "streamdown/core";
import { Check, Copy } from "lucide-react";
import { displayCardRefs } from "../../../src/board/cardIds.ts";
import { Button } from "./ui";

export function CopyButton({ text, label = "Copy", compact = false }: { text: string; label?: string; compact?: boolean }) {
  const [copied, setCopied] = useState(false);
  return <Button variant="plain" onClick={async () => { try { await navigator.clipboard.writeText(text); setCopied(true); window.setTimeout(() => setCopied(false), 1600); } catch {} }} title={copied ? "Copied" : label} aria-label={copied ? "Copied" : label} className={`fleet-press inline-flex items-center gap-1.5 rounded-lg text-[12px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer ${compact ? "p-1.5" : "px-2 py-1"}`}>{copied ? <Check className="h-3.5 w-3.5 text-[var(--ok)] fleet-pop-in" /> : <Copy className="h-3.5 w-3.5" />}{!compact && <span>{copied ? "Copied" : label}</span>}</Button>;
}

const markdownComponents: StreamdownProps["components"] = {
  pre({ node, children }) {
    const code = node?.children[0];
    const match = code?.type === "element" ? /language-([\w-]+)/u.exec(String(code.properties.className ?? "")) : null;
    const raw = code?.type === "element" ? code.children.flatMap((part) => part.type === "text" ? [part.value] : []).join("").replace(/\n$/u, "") : "";
    return <div className="my-3.5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-inset)] overflow-hidden"><div className="flex items-center justify-between px-4 py-2 border-b border-[var(--border-hairline)] bg-[var(--bg-elevated)]/45"><span className="font-mono text-[12px] text-[var(--text-muted)]">{match?.[1] || "text"}</span><CopyButton text={raw} label="Copy code" /></div><pre className="p-4 overflow-x-auto font-mono text-[13.5px] leading-[1.65] text-[var(--text-primary)] m-0">{children}</pre></div>;
  },
  strong: ({ node: _node, ...props }) => <strong {...props} />,
  code: ({ node: _node, className, ...props }) => <code className={className || "fleet-inline-code"} {...props} />,
  a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer" />,
  table: ({ node: _node, children, ...props }) => <div className="fleet-table-wrap"><table {...props}>{children}</table></div>,
};

const provisionalComponents: StreamdownProps["components"] = {
  ...markdownComponents,
  img: ({ node: _node, alt }) => alt ? <span className="text-[var(--text-muted)]">{alt}</span> : null,
};

const wordReveal = { duration: 155, stagger: 16, maxBacklogMs: 80 };

export const MarkdownProse = memo(function MarkdownProse({ text, streaming = false, provisional = false }: { text: string; streaming?: boolean; provisional?: boolean }) {
  return <Streamdown className="fleet-prose" components={provisional ? provisionalComponents : markdownComponents} controls={false} linkSafety={{ enabled: false }} isAnimating={streaming} animated={streaming && wordReveal} parseIncompleteMarkdown={streaming}>{displayCardRefs(text)}</Streamdown>;
});
