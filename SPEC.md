# Fleet - Architecture Spec (Jarvis Core)

## Philosophy

Fleet is a Jarvis-like autonomous multi-agent partner: a persistent **First Mate**, per-project charters, parallel isolated **Workers**, a read-only **Proactive Dreamer**, and a fast **Jev Decision Layer**.

**Core principle: trust contextual intelligence; keep code for durable state, isolation of checkouts, and true safety invariants.**

- **Agents own judgment**: task decomposition, testing, code review (e.g. via `no-mistakes`), rebasing, PR creation, merging, conflict resolution, and designing clear decision cards.
- **Jev owns fast contextual screening**: full-context wake filtering, stale-held-card resurfacing, task-tier routing, worker host placement, initiative grouping, repeat-decision bounce screening, and Inbox row icon choice (Jev only, no fallback classifiers) - always with abstention/fallback so no ball is ever dropped.
- **Code owns durable mechanics**: SQLite board & card state, git worktrees across local & SSH machines, secret storage & output scrubbing, real LLM-folded OptChat memory trees, model routing & account failover, and the web UI / SSE transport.

## Components

### 1. Mates, Dreamer & Real OptChat Memory
- First Mate and the Proactive Dreamer have persistent agent memory backed by **OptChat** (`src/harness/optchat.ts`): an append-only authoritative message log + LLM-folded binary summary tree (`<chat>` sawtooth view) with `zoom(id, n)` and `date(id)`.
- Fleet stores the displayed First Mate transcript separately in `harness/chats/history.sqlite` under Fleet home. The database and write-ahead log are owner-only. At daemon startup before HTTP serves, if the database has no First Mate rows and legacy `harness/chats/firstmate.json` contains a JSON array, Fleet imports it and attempts to remove the file after the import commits. Other legacy chat files remain on disk and are not imported.
- Workers and Dreamer have an unbounded read-only **`captain_zoom(id?, n?)`** and **`captain_date(id)`** tool pointing to First Mate's OptChat history.
- Dispatches, First Mate returns, and worker resumes automatically stamp a captain OptChat message anchor (`captainMsgId` / `[Captain chat anchor: #N]`): the captain's exact archived card answer (`answerAnchor`) when resuming from a card reply or decision in the current handoff, otherwise the captain's most recent `user` message in First Mate's OptChat (skipping First Mate lines). Resumed workers are instructed to call `captain_zoom(N, 1)` before acting if they have not already read that message, without automatic excerpt injection.
- Dreamer has its own custom instructions charter (`charters/dreamer.md`, editable in Settings -> Memory) applied to both proactive runs and memory synthesis, plus its own `"dreamer"` OptChat scope recording checkpoints and alerts across runs.

### 2. Workers & Mate-Authorized Delivery
- Workers run in isolated Git worktrees (local or over SSH) with [dependency reuse](#worktree-provisioning), project startup scripts, and write-only secret injection. See [Vault recovery](#vault-recovery) for how startup handles malformed project and global secrets.
- The scheduler tries to start queued work when work arrives or capacity changes, with a periodic pass for retries. Fleet commits the claim and its `card.claimed` event together before publishing the event. A worker that is still shutting down counts toward its host's worker limit. New work can use another ready host if the preferred host fills during placement; work with a bound worktree stays pinned.
- **SSH transport and placement (`src/runner/`)**: Fleet reuses OpenSSH connections through process-private control sockets with 60-second idle expiry. At first use it clears orphaned Fleet sockets owned by the same user in private directories for dead processes. Remote probes and file queries reuse an on-demand reader session that closes after 30 seconds idle. File reads return metadata and bytes in one request. If the reader is busy or unavailable, a separate SSH command handles the query. Concurrent probes for the same host configuration share an in-flight result. New placements probe prepared hosts outside the placement lock, refresh expired samples once, and pass only samples no more than five seconds old to the placement selector, which excludes unreachable hosts. Worktree resumes probe their bound host without going through placement selection.
- **Replica and checkpoint sync (`src/runner/worktree.ts`)**: Fleet syncs the base, parent snapshots, and managed checkpoints by commit ID. Cross-host sync skips unchanged refs and can reuse tips advertised by the destination. Otherwise it streams a Git pack into the destination repository without staging a copy on the coordinator, omitting objects reachable from a shared base when one is found. If indexing fails or the incremental history is missing objects, Fleet retries with a full pack. It verifies the staged tip before publishing and refuses to overwrite a ref changed since the destination snapshot, unless it already points to the requested tip. Publishing a branch ref retains Git's checked-out-branch protection.
- **Bash execution & timeout policy (`src/harness/bashTool.ts`)**: Fleet separates non-destructive yielding, destructive hard kills, and stdin hang detection across both local and SSH executions. `bash` defaults to a **120s** hard process-group kill (model-controllable up to **86,400s**), yields non-destructively with a `jobId` on **60s silent idle** (when timeout is omitted) or at the **prompt-cache window** (**260s** Anthropic / **270s** other providers) clamped to the worker's remaining lease minus a 60s finalization reserve, and runs with closed stdin (`/dev/null`) + non-interactive env defaults and interactive-prompt / TTY-wait diagnostics. For SSH jobs, a hard kill targets the local SSH client group and closes Fleet's output streams without waiting for the shared connection to close. Agents continue waiting (`bash({ jobId })`), extend deadlines (`timeout`), or stop jobs (`kill: true`); live jobs are cleaned up automatically on conversation exit or Fleet shutdown.
- No OS sandbox, merge locks, or hardcoded mechanical merge/review/PR state machine: workers run real builds, tests, browsers, `git`, `gh`, and `no-mistakes` directly, then hand off `ready-to-merge` so First Mate sequences and authorizes every merge via `fleet card return <id> --approve` and the worker performs the merge.
- Workers report status via `fleet-worker report --status <working|note|in-review|ready-to-merge|watching|regressed|done|merged|blocked|needs-decision|failed|stopped>`.
  - `in-review` renders **In review** in the UI while the worker continues (e.g. running `no-mistakes`).
  - `ready-to-merge` holds the card for First Mate with an explicit **Ready to merge** status and terminal wake.
  - `merged` unblocks dependents. Without a project `deploy` setting it follows the [normal close and cleanup flow](README.md#worker-delivery-and-mate-authorized-merging); with one it parks the worker in **Watching** (see [`docs/deploy-watch.md`](docs/deploy-watch.md)).
  - `watching` re-parks a watched worker after confirmed landing or verified recovery; `regressed` holds the card with a revert PR for mate review.
  - `done` closes a watched card with evidence at window end, or holds a non-watched card for First Mate alongside `blocked`, `needs-decision`, `failed`, and `stopped`.

#### Vault recovery

At startup, Fleet loads project and global secrets from `secrets/vault.json` under Fleet home. If an existing file cannot be read or parsed as a JSON object, Fleet warns and starts with an empty project/global vault. For a valid top-level object, Fleet retains valid entries and logs a count of any malformed scopes or entries it skips. Each scope must be a JSON object; each entry must have a valid secret name, a string value with no unpaired surrogates, and a finite numeric `updatedAt` timestamp.

Skipped entries are unavailable for lookup, injection, or redaction. Re-enter any missing secrets before using them. Startup leaves the file untouched, but the next project/global secret write rewrites it without the skipped data.

#### Worktree provisioning

- Before the startup script, Fleet tries to seed missing configured `cowPaths` from existing checkouts. Local provisioning stages each copy before moving it into place. It tries native APFS cloning on macOS and reflink-aware copying elsewhere, with ordinary copying available when cloning is unsupported. SSH provisioning copies on the worker host without using local slots.
- For a local managed checkout on its home host, dispatches not chained from another card can reuse a prepared root `node_modules` if that path is configured. The managed checkout and worker worktree must have matching `package.json`, `bun.lock`, and declared patch contents, with inputs resolving to files inside their respective checkouts. Bun workspaces are excluded. Fleet checks the source dependency tree for changes before reusing a slot and falls back to normal copying on a miss. The startup script still runs.
- After successful startup on an eligible provision, Fleet can refill a slot from the managed checkout in the background. There are two single-use slots per runtime under `$FLEET_HOME/dependency-slots`; consuming a slot moves its dependency tree into the worker worktree rather than sharing it. Refills may use ordinary copies, and orderly shutdown waits for in-flight refills. Ready state is not carried across restarts.
- Local Git worktree operations are asynchronous. Provisioning retries can remove an orphaned workspace directory without a `.git` entry only after confirming it is no longer registered. Card detail and diff responses return `diff: null` when the local checkout disappears or a Git comparison or status command fails, rather than returning partial results.

### 3. Unified Cards and Open Intelligent UI
- The CLI forwards AXI commands (`card`, `models`, `setup`, `status`, `trigger`) to the daemon. These commands, help, version, and `lock` do not load the lifecycle module; commands such as `up` and `doctor` load it on demand.
- Every idea, plan, prototype, to-do, decision, and worker task shares one `Card` lifecycle under `fleet card <create|update|dispatch|ask|return|close|cancel|list|get|needs|initiative>`. [Display labels and input aliases](README.md#card-ids) do not change stored `c-<number>` keys or existing attachment URLs.
- First Mate streams pure OpenUI Lang through Fleet's model router. Plain replies use `root = Col([Markdown("...")])`; historical Markdown still renders. First Mate can quietly end a background wake with the no-arg `yield()` tool, but must visibly acknowledge captain card replies. Captain messages sent during a background wake queue as follow-ups after the wake instead of steering it (captain turns still accept steering mid-turn), and held cards the wake left untouched are requeued with a bounded retry.
- A card body is an Open Intelligent UI program. Pass `--openui` or `--file <path>` (conventionally `.oui`) to `fleet card create`, `update`, or `ask`; plain body text is wrapped automatically. See the [card embed reference](docs/openui.md) for rendering cards in chat.
- Revise plans with `fleet card update <id>`, preserving captain selections, and dispatch the same card ID with `fleet card dispatch <id> --project <id> --body "..."`. The dispatch snapshots the approved program and selections in `card.plan`. Crewmates have plain-text chat and report findings or artifacts; First Mate authors captain-facing visuals.
- `@ToAssistant` sends choices, form state, context, and pins from a captain-held card straight to First Mate. Annotate is off by default. Sending annotations without a decision keeps the card open for revision. Write-only secret inputs save directly to Fleet's secret store.
- Repeat-decision screening via Jev prevents asking the captain the same question twice unless `--force-ask` is passed.

### 4. Initiatives & projects
- **Initiatives** group related cards toward a shared concrete goal via dependency inheritance, Jev + LLM grouping, and Dreamer clustering, while respecting manual assignments.
- **Project charters** are editable in Settings > Projects. First Mate receives all configured project policies alongside `charters/firstmate.md`; each worker sees only its own project charter.

### 5. Jev Decision Layer & Full-Context Wake Screening
- Default classifier: `jev-latest` (TypeSafe System One), with automatic fallback to large-context OpenCode classifiers (`google/gemini-decision-1`, `openai/gpt-6-luna-decisions`) and finally routed LLM closed-set fallback.
- Terminal handoffs (captain replies, worker `ready-to-merge`/`regressed`/`done`/`blocked`/`needs-decision`/`failed`/`stopped`, new worker browser requests, Dreamer alerts) always wake First Mate.
- Routine/background wakes (`merged`, `worker.no_progress`, etc.) are screened by Jev with the mate's full live OptChat view, recent verbatim messages, and open cards (`wake` | `ignore` | `unclear`, failing open to `wake`).
- A periodic stale-held-card sweep asks Jev whether a held card was dropped or is intentionally waiting, resurfacing dropped balls automatically.

### 6. Web UI
- In chat activity and worker traces, Fleet CLI commands run directly in Bash appear as ordinary tool steps, not action badges. Expand a step to see the command and captured output. Worker traces show the `codemode` script step without listing its nested calls separately.
- First Mate's [chat activity](README.md#first-mate-chat-activity) is streamed separately from reply content: active wakes publish activity but no draft reply, while captain turns also stream reply content. Standalone activity and worker traces remain inspectable. **Annotate** belongs to cards, not inline chat replies.
- Real-time SSE updates, paginated chat with timestamp-ordered [captain decision previews](docs/openui.md#submitting-and-reviewing-decisions), live worker traces, multi-machine SSH management, write-only secrets, memory/dreaming controls, and model routing/account management.
