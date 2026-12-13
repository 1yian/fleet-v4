# Fleet - Architecture Spec (Jarvis Core)

## Philosophy

Fleet is a Jarvis-like autonomous multi-agent partner: a persistent **First Mate**, optional scoped **Lane Mates**, parallel isolated **Workers**, a read-only **Proactive Dreamer**, and a fast **Jev Decision Layer**.

**Core principle: trust contextual intelligence; keep code for durable state, isolation of checkouts, and true safety invariants.**

- **Agents own judgment**: task decomposition, testing, code review (e.g. via `no-mistakes`), rebasing, PR creation, merging, conflict resolution, and designing clear decision cards.
- **Jev owns fast contextual screening**: full-context wake filtering, stale-held-card resurfacing, task-tier routing, worker host placement, initiative grouping, repeat-decision bounce screening, and Inbox row icon choice (Jev only, no fallback classifiers) - always with abstention/fallback so no ball is ever dropped.
- **Code owns durable mechanics**: SQLite board & card state, git worktrees across local & SSH machines, secret storage & output scrubbing, real LLM-folded OptChat memory trees, model routing & account failover, and the web UI / SSE transport.

## Components

### 1. Mates, Dreamer & Real OptChat Memory
- First Mate, Lane Mates, and the Proactive Dreamer have persistent histories backed by **OptChat** (`src/harness/optchat.ts`): an append-only authoritative message log + LLM-folded binary summary tree (`<chat>` sawtooth view) with `zoom(id, n)` and `date(id)`.
- Workers, Lane Mates, and Dreamer have an unbounded read-only **`captain_zoom(id?, n?)`** and **`captain_date(id)`** tool pointing to First Mate's OptChat history.
- Dispatches, mate returns/escalations, and worker resumes automatically stamp a captain OptChat message anchor (`captainMsgId` / `[Captain chat anchor: #N]`): the captain's exact archived card answer (`answerAnchor`) when resuming from a card reply or decision in the current handoff, otherwise the captain's most recent `user` message in First Mate's OptChat (skipping First Mate lines). Resumed workers are instructed to call `captain_zoom(N, 1)` before acting if they have not already read that message, without automatic excerpt injection.
- Dreamer has its own custom instructions charter (`charters/dreamer.md`, editable in Settings -> Lanes & Memory) applied to both proactive runs and memory synthesis, plus its own `"dreamer"` OptChat scope recording checkpoints and alerts across runs.

### 2. Workers & Mate-Authorized Delivery
- Workers run in isolated git worktrees (local or over SSH on remote machines) with CoW dependency caches, project startup scripts, and write-only project/global secrets scrubbed from all outputs.
- **Bash execution & timeout policy (`src/harness/bashTool.ts`)**: Fleet separates non-destructive yielding, destructive hard kills, and stdin hang detection across both local and SSH executions. `bash` defaults to a **120s** hard process-group kill (model-controllable up to **86,400s**), yields non-destructively with a `jobId` on **60s silent idle** (when timeout is omitted) or at the **prompt-cache window** (**260s** Anthropic / **270s** other providers) clamped to the worker's remaining lease minus a 60s finalization reserve, and runs with closed stdin (`/dev/null`) + non-interactive env defaults and interactive-prompt / TTY-wait diagnostics. Agents continue waiting (`bash({ jobId })`), extend deadlines (`timeout`), or stop jobs (`kill: true`); live jobs are cleaned up automatically on conversation exit or Fleet shutdown.
- No OS sandbox, merge locks, or hardcoded mechanical merge/review/PR state machine: workers run real builds, tests, browsers, `git`, `gh`, and `no-mistakes` directly, then hand off `ready-to-merge` so the owning mate sequences and authorizes every merge via `fleet return <id> --approve` and the worker performs the merge.
- Workers report status via `fleet-worker report --status <working|note|in-review|ready-to-merge|watching|regressed|done|merged|blocked|needs-decision|failed|stopped>`.
  - `in-review` renders **In review** in the UI while the worker continues (e.g. running `no-mistakes`).
  - `ready-to-merge` holds the card for the parent mate with an explicit **Ready to merge** status and terminal wake.
  - `merged` unblocks dependents. Without a project `deploy` setting it closes the card and cleans up the worktree; with one it parks the worker in **Watching** (see [`docs/deploy-watch.md`](docs/deploy-watch.md)).
  - `watching` re-parks a watched worker after confirmed landing or verified recovery; `regressed` holds the card with a revert PR for mate review.
  - `done` closes a watched card with evidence at window end, or holds a non-watched card for the owning mate alongside `blocked`, `needs-decision`, `failed`, and `stopped`.

### 3. Decision Cards, OpenUI & Interactive Canvas
- Approvals, proposals, plans, and merge reviews are unified, primarily visual decision cards (`fleet emit` / `fleet escalate`) rendered in chat and in the Inbox (First Mate can place emitted cards inside a reply with a standalone `[[card:<id>]]` line, or omit the marker to keep them timestamp-ordered above the reply). When a visual surface is attached, it renders directly as the card body rather than an embedded widget under prose walls:
  - **OpenUI (`--openui`)**: Declarative, reactive OpenUI Lang 1.0 components rendered natively in Fleet's React DOM with `$variables` and source provenance.
  - **Interactive Canvas (`--tsx` / `--html` / `--file`)**: File-backed versioned (`v1`, `v2`, ...) sandboxed TSX/HTML artifacts transpiled by Bun with pre-bundled `react`, `lucide-react`, `@ui-sdk/core`, and `@ui-sdk/react`, synced Fleet light/dark CSS tokens, auto-height, and an opt-in click-element / text-highlight annotation bridge.
- All UI syntax, catalog, `@ui-sdk` behaviors, and visual playbooks live behind the AXI (`fleet ui guide [topic]` / `fleet-worker ui guide [topic]`) rather than bloating base system prompts.
- Visual cards (OpenUI and Canvas) provide an **Annotate** toggle at the top of the card (off by default) so media and interactive elements behave normally until annotation capture is switched on; while Annotate is on (and on fallback prose cards), interactive controls pass through natively (Alt+Click annotates controls). The captain can stack multiple numbered annotations and either **Send N annotations** directly as a decision itself, bundle them with an explicit action (e.g. Approve/Decline), or **Revise in place** to wake the owning Mate for a live `v2` update via SSE.
- Repeat-decision screening via Jev prevents asking the captain the same question twice unless `--force-ask` is passed.

### 4. Initiatives & Lanes
- **Initiatives** group related cards toward a shared concrete goal via dependency inheritance, Jev + LLM grouping, and Dreamer clustering, while respecting manual assignments.
- **Lanes** are optional sub-mates with their own charter, memory scope, allowed projects, and OptChat history, plus `captain_zoom` into First Mate.

### 5. Jev Decision Layer & Full-Context Wake Screening
- Default classifier: `jev-latest` (TypeSafe System One), with automatic fallback to large-context OpenCode classifiers (`google/gemini-decision-1`, `openai/gpt-6-luna-decisions`) and finally routed LLM closed-set fallback.
- Terminal handoffs (captain replies, escalations, worker `ready-to-merge`/`regressed`/`done`/`blocked`/`needs-decision`/`failed`/`stopped`, Dreamer alerts) always wake the owning mate.
- Routine/background wakes (`merged`, `worker.no_progress`, etc.) are screened by Jev with the mate's full live OptChat view, recent verbatim messages, and open cards (`wake` | `ignore` | `unclear`, failing open to `wake`).
- A periodic stale-held-card sweep asks Jev whether a held card was dropped or is intentionally waiting, resurfacing dropped balls automatically.

### 6. Structured Action Chips & Web UI
- Fleet AXI commands emit typed `StructuredAction` metadata directly onto the active `ChatToolTrace.actions` - no shell-command scraping.
- Chat shows all activity (thinking blocks, tool calls, Fleet action chips, wakes) in chronological order inside one collapsed **Thinking · N steps** row per turn.
- Real-time SSE updates, paginated chat with inline and timestamp-ordered captain decisions, live worker traces, multi-machine SSH management, write-only secrets, memory/dreaming controls, and model routing/account management.
