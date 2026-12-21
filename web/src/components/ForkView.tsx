import { cardLabel } from "../../../src/board/cardIds.ts";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, Check, Ellipsis, FolderGit2, GitFork, Minimize2, Sparkles, X } from "lucide-react";
import { api } from "../api.ts";
import type { Card, ChatMessage, RepoConfig, SessionFork } from "../types.ts";
import { ChatView } from "./ChatView.tsx";
import { errorMessage, SidebarOpenButton, usePresence } from "./ui.tsx";

export function ForkSessionDialog(props: {
  open: boolean;
  repos: RepoConfig[];
  onClose: () => void;
  onCreated: (fork: SessionFork) => void;
}) {
  const { mounted } = usePresence(props.open);
  return mounted ? <ForkDialogInner {...props} /> : null;
}

function ForkDialogInner({ open, repos, onClose, onCreated }: {
  open: boolean;
  repos: RepoConfig[];
  onClose: () => void;
  onCreated: (fork: SessionFork) => void;
}) {
  const [project, setProject] = useState("");
  const [prompt, setPrompt] = useState("");
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    if (!open) return;
    setProject("");
    setPrompt("");
    setTitle("");
    setError(null);
    setBusy(false);
    const dialog = dialogRef.current!;
    dialog.showModal();
    promptRef.current?.focus();
    return () => dialog.close();
  }, [open]);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.createFork({
        title: title.trim() || undefined,
        project: project || null,
        prompt: prompt.trim() || undefined,
      });
      onCreated(res.fork);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      inert={!open}
      aria-label="Fork session"
      onCancel={(e) => { e.preventDefault(); if (!busy) onClose(); }}
      onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}
      className="fleet-dialog fixed inset-x-0 top-[min(14dvh,6rem)] mx-auto w-[calc(100%-2rem)] max-w-[480px] rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-popover)] backdrop:bg-black/45"
    >
      <div className="p-5 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="inline-grid size-8 place-items-center rounded-xl bg-[var(--bg-elevated)] text-[var(--text-primary)]">
              <GitFork className="h-4 w-4" aria-hidden />
            </span>
            <div>
              <h2 className="text-[16px] font-semibold tracking-tight text-[var(--text-primary)]">Fork session</h2>
              <p className="text-[12.5px] text-[var(--text-muted)]">Start a parallel 1-on-1 chat with First Mate’s full context.</p>
            </div>
          </div>
          <button
            type="button"
            disabled={busy}
            aria-label="Close"
            onClick={onClose}
            className="fleet-press inline-grid size-8 place-items-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer disabled:opacity-40"
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>

        <form
          className="space-y-3.5"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <div className="space-y-1.5">
            <label htmlFor="fork-project" className="block text-[12.5px] font-medium text-[var(--text-secondary)]">
              Project worktree <span className="font-normal text-[var(--text-muted)]">(optional)</span>
            </label>
            <select
              id="fork-project"
              value={project}
              disabled={busy}
              onChange={(e) => setProject(e.target.value)}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-base sm:text-[13.5px] text-[var(--text-primary)] focus:border-[var(--border-strong)] focus:outline-none"
            >
              <option value="">No project (chat only)</option>
              {repos.map((r) => (
                <option key={r.id} value={r.id}>{r.name}</option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="fork-prompt" className="block text-[12.5px] font-medium text-[var(--text-secondary)]">
              First message <span className="font-normal text-[var(--text-muted)]">(optional)</span>
            </label>
            <textarea
              ref={promptRef}
              id="fork-prompt"
              rows={3}
              value={prompt}
              disabled={busy}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  void submit();
                }
              }}
              placeholder="What should this forked session focus on?"
              className="w-full resize-none rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2.5 text-base sm:text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-strong)] focus:outline-none"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="fork-title" className="block text-[12.5px] font-medium text-[var(--text-secondary)]">
              Title <span className="font-normal text-[var(--text-muted)]">(auto-named if blank)</span>
            </label>
            <input
              id="fork-title"
              type="text"
              value={title}
              disabled={busy}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Auto-named from topic"
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-base sm:text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-strong)] focus:outline-none"
            />
          </div>

          {error && <p role="alert" className="text-[12.5px] text-[var(--danger)]">{error}</p>}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              className="fleet-press rounded-xl border border-[var(--border-subtle)] px-3.5 py-2 text-[13px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer disabled:opacity-40"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy}
              className="fleet-press inline-flex items-center gap-1.5 rounded-xl bg-[var(--text-primary)] px-4 py-2 text-[13px] font-medium text-[var(--bg-canvas)] hover:opacity-90 cursor-pointer disabled:opacity-50"
            >
              <GitFork className="h-3.5 w-3.5" aria-hidden />
              {busy ? (project ? "Creating worktree..." : "Forking...") : "Fork session"}
            </button>
          </div>
        </form>
      </div>
    </dialog>
  );
}

function FinishForkDialog({ open, fork, onClose, onFinished }: {
  open: boolean;
  fork: SessionFork;
  onClose: () => void;
  onFinished: () => void;
}) {
  const { mounted } = usePresence(open);
  return mounted ? <FinishForkInner open={open} fork={fork} onClose={onClose} onFinished={onFinished} /> : null;
}

function FinishForkInner({ open, fork, onClose, onFinished }: {
  open: boolean;
  fork: SessionFork;
  onClose: () => void;
  onFinished: () => void;
}) {
  const [note, setNote] = useState("");
  const [wakeFirstMate, setWakeFirstMate] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    if (!open) return;
    setNote("");
    setWakeFirstMate(false);
    setError(null);
    setBusy(false);
    const dialog = dialogRef.current!;
    dialog.showModal();
    return () => dialog.close();
  }, [open]);

  const finish = async (skipSummary = false) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.finishFork(fork.id, { note: note.trim() || undefined, wakeFirstMate: !skipSummary && wakeFirstMate, skipSummary });
      onClose();
      onFinished();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      inert={!open}
      aria-label="Finish forked session"
      onCancel={(e) => { e.preventDefault(); if (!busy) onClose(); }}
      onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}
      className="fleet-dialog fixed inset-x-0 top-[min(16dvh,7rem)] mx-auto w-[calc(100%-2rem)] max-w-[440px] rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-popover)] backdrop:bg-black/45"
    >
      <div className="p-5 space-y-4">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h2 className="text-[16px] font-semibold tracking-tight text-[var(--text-primary)]">Finish & hand back</h2>
            <p className="mt-0.5 text-[12.5px] text-[var(--text-muted)]">
              Archives <span className="text-[var(--text-secondary)] font-medium">{fork.title}</span> and posts a concise summary to First Mate’s timeline.
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            aria-label="Close"
            onClick={onClose}
            className="fleet-press inline-grid size-8 place-items-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer disabled:opacity-40"
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="finish-fork-note" className="block text-[12.5px] font-medium text-[var(--text-secondary)]">
            Closing note <span className="font-normal text-[var(--text-muted)]">(optional)</span>
          </label>
          <textarea
            id="finish-fork-note"
            rows={2}
            value={note}
            disabled={busy}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Any final context or next steps to pass back"
            className="w-full resize-none rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-base sm:text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-strong)] focus:outline-none"
          />
        </div>

        <label className="flex items-center gap-2.5 text-[13px] text-[var(--text-secondary)] cursor-pointer select-none">
          <input
            type="checkbox"
            checked={wakeFirstMate}
            disabled={busy}
            onChange={(e) => setWakeFirstMate(e.target.checked)}
            className="size-4 rounded border-[var(--border-strong)] accent-[var(--brand)] cursor-pointer"
          />
          <span>Wake First Mate to act on this</span>
        </label>

        {error && <p role="alert" className="text-[12.5px] text-[var(--danger)]">{error}</p>}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <button
            type="button"
            disabled={busy}
            onClick={() => void finish(true)}
            className="text-[12.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)] underline underline-offset-4 cursor-pointer disabled:opacity-40"
          >
            Archive without summary
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              className="fleet-press rounded-xl border border-[var(--border-subtle)] px-3 py-1.5 text-[13px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-40"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void finish(false)}
              className="fleet-press inline-flex items-center gap-1.5 rounded-xl bg-[var(--text-primary)] px-3.5 py-1.5 text-[13px] font-medium text-[var(--bg-canvas)] hover:opacity-90 cursor-pointer disabled:opacity-50"
            >
              <Check className="h-3.5 w-3.5" aria-hidden />
              {busy ? "Summarizing..." : "Finish & hand back"}
            </button>
          </div>
        </div>
      </div>
    </dialog>
  );
}

function ForkActionsMenu({ fork, busy, onCompact, onPromote }: {
  fork: SessionFork;
  busy: boolean;
  onCompact: () => void;
  onPromote: (dispatch: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector("button")?.focus();
    const dismiss = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);

  const close = () => { trigger.current?.focus(); setOpen(false); };
  return (
    <div ref={root} className="relative shrink-0" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}>
      <button
        ref={trigger}
        type="button"
        disabled={busy}
        title="Fork actions"
        aria-label="Fork actions"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen((v) => !v)}
        className="fleet-press inline-grid size-[44px] sm:size-8 place-items-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer"
      >
        <Ellipsis className="h-4 w-4" aria-hidden />
      </button>
      {open && (
        <div
          ref={menu}
          id={id}
          role="menu"
          aria-label="Fork actions"
          onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); } }}
          className="fleet-menu absolute right-0 top-full z-30 mt-1 min-w-[196px] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1 shadow-[var(--shadow-popover)]"
        >
          <button
            type="button"
            role="menuitem"
            disabled={busy}
            onClick={() => { close(); onCompact(); }}
            className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            <Minimize2 className="h-3.5 w-3.5 shrink-0" aria-hidden /> Compact OptChat
          </button>
          {!fork.cardId && (
            <button
              type="button"
              role="menuitem"
              disabled={busy}
              onClick={() => { close(); onPromote(false); }}
              className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
            >
              <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden /> Promote to card
            </button>
          )}
          {!fork.cardId && fork.project && (
            <button
              type="button"
              role="menuitem"
              disabled={busy}
              onClick={() => { close(); onPromote(true); }}
              className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
            >
              <FolderGit2 className="h-3.5 w-3.5 shrink-0" aria-hidden /> Hand off to worker card
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function ForkView({
  fork,
  repos,
  messages,
  hasEarlier,
  onEarlier,
  onSend,
  onStop,
  onWithdraw,
  onChatUiState,
  onBack,
  onOpenCard,
  onRefresh,
}: {
  fork: SessionFork;
  repos: RepoConfig[];
  messages: ChatMessage[];
  hasEarlier?: boolean;
  onEarlier: () => Promise<void>;
  onSend: (text: string, attachments?: string[], clientId?: string) => Promise<void>;
  onStop: () => void;
  onWithdraw: (id: string) => void;
  onChatUiState: (messageId: string, patch: Record<string, unknown>) => Promise<void>;
  onBack: () => void;
  onOpenCard: (cardId: string) => void;
  onRefresh: () => Promise<void>;
}) {
  const [finishOpen, setFinishOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const chatKey = `fork:${fork.id}`;
  const repoName = fork.project ? (repos.find((r) => r.id === fork.project)?.name ?? fork.project) : null;
  const isActive = fork.status === "active";

  const handleCompact = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.compactFork(fork.id);
      await onRefresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handlePromote = async (dispatch: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const res: { fork: SessionFork; card: Card } = await api.promoteFork(fork.id, { dispatch });
      await onRefresh();
      onOpenCard(res.card.id);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <ChatView
        mateId={chatKey}
        mateName={fork.title}
        streamKey={chatKey}
        composerKey={`chat:${chatKey}`}
        composerLabel={isActive ? `Message ${fork.title}` : "Archived fork"}
        messages={messages}
        hasEarlier={hasEarlier}
        onEarlier={() => onEarlier()}
        onSend={isActive ? onSend : undefined}
        onStop={isActive ? onStop : undefined}
        onWithdraw={isActive ? onWithdraw : undefined}
        onChatUiState={onChatUiState}
        onOpenCard={onOpenCard}
        emptyState={
          <div className="w-full max-w-[var(--chat-max-w)] space-y-2.5 text-center">
            <div className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1 text-[12px] text-[var(--text-muted)]">
              <GitFork className="h-3.5 w-3.5" aria-hidden />
              <span>Forked from First Mate · Full context inherited</span>
            </div>
            <h2 className="text-[24px] sm:text-[28px] font-semibold tracking-tight text-[var(--text-primary)]">{fork.title}</h2>
            <p className="text-[14px] text-[var(--text-muted)]">
              {repoName ? `${repoName}${fork.branchName ? ` · ${fork.branchName}` : ""}${fork.host ? ` · ${fork.host}` : ""}` : "Parallel 1-on-1 OptChat session with unlimited folded context."}
            </p>
          </div>
        }
        header={(scrolled) => (
          <>
            <header className={`min-h-14 sm:h-14 shrink-0 px-4 sm:px-7 py-2 sm:py-0 flex items-center justify-between gap-2 border-b transition-colors duration-200 ${scrolled ? "border-[var(--border-hairline)]" : "border-transparent"}`}>
              <div className="flex items-center gap-2 min-w-0 flex-1">
                <SidebarOpenButton />
                <button
                  type="button"
                  onClick={onBack}
                  aria-label="Back to Home"
                  className="fleet-press inline-grid size-[44px] sm:size-8 shrink-0 place-items-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <ArrowLeft className="h-4 w-4" aria-hidden />
                </button>
                <div className="min-w-0 flex-1 sm:flex sm:items-center sm:gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <GitFork className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden />
                    <h1 className="min-w-0 truncate text-[14.5px] sm:text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">{fork.title}</h1>
                  </div>
                  <div className="mt-0.5 sm:mt-0 flex items-center gap-1.5 min-w-0">
                    {repoName && (
                      <span
                        title={[repoName, fork.branchName, fork.host].filter(Boolean).join(" · ")}
                        className="inline-flex max-w-[200px] sm:max-w-[380px] items-center gap-1 truncate rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-0.5 text-[11.5px] text-[var(--text-secondary)]"
                      >
                        <span className="shrink-0">{repoName}</span>
                        {fork.branchName && <span className="truncate font-mono text-[11px] text-[var(--text-muted)]">· {fork.branchName}</span>}
                      </span>
                    )}
                    {fork.cardId && (
                      <button
                        type="button"
                        onClick={() => onOpenCard(fork.cardId!)}
                        className="fleet-press shrink-0 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[11.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                      >
                        {cardLabel(fork.cardId)}
                      </button>
                    )}
                    {!isActive && (
                      <span className="shrink-0 rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 text-[11.5px] text-[var(--text-muted)]">Archived</span>
                    )}
                  </div>
                </div>
              </div>
              {isActive && (
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setFinishOpen(true)}
                    className="fleet-press inline-flex h-9 sm:h-8 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-[12.5px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] cursor-pointer disabled:opacity-40"
                  >
                    <Check className="h-3.5 w-3.5" aria-hidden />
                    <span>Finish</span>
                  </button>
                  <ForkActionsMenu fork={fork} busy={busy} onCompact={() => void handleCompact()} onPromote={(dispatch) => void handlePromote(dispatch)} />
                </div>
              )}
            </header>
            {error && <div role="alert" className="border-b border-[var(--border-subtle)] px-5 py-2 text-[13px] text-[var(--danger)]">{error}</div>}
          </>
        )}
      />
      <FinishForkDialog
        open={finishOpen}
        fork={fork}
        onClose={() => setFinishOpen(false)}
        onFinished={() => {
          void onRefresh();
          onBack();
        }}
      />
    </>
  );
}
