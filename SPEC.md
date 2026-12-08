# Fleet Product Spec (Living Document)

Status: Draft v8 (continually updated)
Scope: Local-harness parallel agent factory and personal First Mate system for one captain.

---

## 1. Purpose

Fleet lets one captain run many local coding agents in parallel and operate one personal chief of staff / first mate across code and life.

The system optimizes for five things:
- Simple mental model (three primitives, one small server).
- Simple user interface.
- High, or nearly infinite engineering throughput (parallel, isolated, verified work across local machines) without deteriorating human attention.
- High autonomy (autopilot by default; interrupt the captain only for real decisions).
- User expects this to behave (goal-state) like Jarvis from Iron Man in terms of autonomy and capability.

---

## 2. Vocabulary

Use one name for each concept everywhere in code, prompts, and UI.

- **Captain**: The human user.
- **First Mate** (`firstmate`): The top-level orchestrator agent. It sees all lanes, all cards, and the captain's life context.
- **Lane**: An optional persistent domain agent (secondmate) whose parent is First Mate. A lane owns one heavy domain (for example `webapp` or `infrastructure`).
- **Mate**: Either First Mate or a Lane. Both run the same code and follow the same rules.
- **Card**: The single durable unit of work and decision in the system.
- **Worker**: An isolated `ypi` conversation bound to one card and one worktree.
- **ypi**: Our own agent harness, ported onto `@earendil-works/pi-durable`, bundling `Freehand`, `OptChat`, and `pi-web-access`.
- **Freehand**: Our `pi-durable` extension that strips tools down to `bash`, simplifies the system prompt, and lets the agent edit its own live working context.
- **OptChat**: Our lossless episodic memory extension for First Mate and Lanes that folds history on compact or cache invalidation (never continuous merging) and supports zoomable retrieval.
- **Dreaming**: Our asynchronous background pipeline that runs both semantic memory synthesis (on First Mate and Lanes only) and proactive background research (Heartbeat + Nightly Reflection) for First Mate.
- **Server**: The minimal SQLite HTTP + SSE Card Server (`fleet serve`).
- **Runner**: The execution engine (`fleet run`) that runs workers, manages worktrees, and enforces isolation.
- **Host**: A machine that runs the Server, Runner, or Mates (for example `laptop`, `build-box`, `dev-vm`).
- **Web App**: The best human interface for high throughput engineering, and communicating with the user. Potentially primary ChatGPT-style + Generative UI + Card Deck interface (desktop and mobile PWA).
- **Decision Model**: A fast, cheap System One classifier (such as Jev) that picks one value from a closed list.

---

## 3. What We Cut (Hard Non-Goals)

Remove complexity before adding features. Fleet explicitly excludes:

- **Third-party bots and third-party coding harnesses**: No external bots or coding harnesses, `fleet watch`, `fleet mcp`, outbound webhooks, or prompt-push cards. Fleet runs on its own harness built on `pi-durable`.
- **External tool and companion-repo dependencies**: Zero external CLI or daemon dependencies (no external `no-mistakes` CLI, `herdr`, `srt`, `coworktree`, or standalone `ypi` binary). Every needed capability - including a miniature `no-mistakes` verification pipeline - is internalized directly inside the repo.
- **Terminal multiplexers as a runtime dependency**: No `herdr`, no `tmux`, no PTY pane management, and no terminal scraping. Conversations run headlessly in `pi-durable` and stream directly to the Web App.
- **Native desktop or mobile shells**: No Electron app, no Tauri shell, no native Swift iOS app, no bundled git binary, and no multi-language consumer packaging. Use a fast Web App / PWA over Tailscale.
- **Extra workflow primitives**: No `Initiatives`, no `Epics`, and no separate `Decision` or `Surface` tables. `Lane`, `Card` (with `parent_id`), and `card_ui_json` cover all of them.
- **Worker-spawning-worker recursion**: Workers never create cards or spawn sub-workers.
- **Server bloat**: The Card Server never enforces hardcoded approval parsers, never runs a cron scheduler, and stays minimal.
- **Overbuilt scale plumbing**: No custom C process supervisor, no network-proxy sandbox (`srt`), no 100 KB graph-rewrite engine, no UI plugin compiler or persistent dashboard builder (`ui pin`), and no PR batching.

---

## 4. Core Primitives and Rules

### 4.1 Mates (First Mate and Lanes)

- First Mate and every Lane share the same recursive `Mate` primitive. They differ only in their `parent` (`captain` or `firstmate`) and their plain-Markdown charter.
- A Lane is optional. Create a Lane only for domains that need long-lived domain memory and noise filtering. For solo repos, one-off tasks, and life tasks, First Mate acts directly or dispatches workers directly.
- Both First Mate and Lanes run on our own `ypi` harness (`pi-durable` + `Freehand` + `OptChat` + `pi-web-access`).
- Mates act like forward-deployed engineers (FDEs): they handle fast reads, checks, and small bounded edits inline, and they dispatch workers when they want isolation, parallelism, or heavy verification.
- The captain can talk directly to First Mate or directly to any Lane in the Web App. First Mate still sees across all Lanes.
- **Autonomy (two layers)**:
  - **Soft autonomy and operating rules**: Start from a short baseline charter (`charters/<lane>.md`, editable in the Web App), and `Dreaming` directly learns and updates evolving autonomy rules and preferences in `memory/{global,lanes/<lane>}/` from captain chats and card decisions (no suggestion-card ceremony needed; explicit captain overrides apply immediately).
  - **Hard mechanical limits (code-enforced)**: Captain-only settings in `fleet.yaml` (editable via the Web App or disk) hold boundaries agents and `Dreaming` cannot override: per-repo `sandbox: on | off`, secrets/startup scripts, per-repo `merge_policy` (`auto | ask_on_breaking | ask_always`), and optional allowed-repo fences.

### 4.2 Cards

- A Card is the universal durable record of work, progress, and decisions.
- A Card has **0 or 1 worker**, and **0 or more child cards** (`parent_id`).
- **0-worker cards** handle:
  - First Mate approvals with no repo work (for example: send an email, approve spend, external commitments).
  - Parent cards that group child cards under one user goal.
  - Inline work tracked by a Mate without spawning a worker.
- **1-worker cards** bind to one isolated, hibernatable `ypi` conversation and one worktree.
- **Strict creation rule (Option A)**: Only Mates create cards and spawn child cards. Workers only execute their assigned card and hand back. If a worker discovers a task must split into multiple PRs, it posts a split proposal and hands the card back to its Mate.
- **Card titling and search summary**: Unless explicitly titled, a fast cheap model generates a concise plain-text UI `title` (<= 36 chars, imperative verb first, ticket IDs verbatim, no quotes/markdown/trailing punctuation) and a compact search-oriented `search_description` (<= 100 chars with concrete project, code-area, artifact, or person keywords) using the Codex thread-title prompt (`https://github.com/asgeirtj/system_prompts_leaks/blob/main/OpenAI/Codex/thread-title.md`).

### 4.3 Ownership ("The Ball") and Lifecycle

Every open card has one explicit state and one explicit holder:

- `waiting`: Blocked on one or more card IDs in `needs`. Automatically moves to `queued` when all `needs` reach `done`.
- `queued`: Ready for execution on the target host.
- `running`: Claimed under a time-limited lease with a monotonic `epoch` and fencing token.
- `held`: Owned by one specific holder (`lane`, `firstmate`, or `captain`).
- `done` / `canceled`: Closed.

Key handoff rules:
- Worker failures, timeouts, or blockers never vanish and never page the captain directly. They return to `held` on the card's Mate.
- To resolve an escalation, the holder can return guidance directly to the owning mate with `fleet return <card> --summary "..."`. Lanes can instead use `fleet escalate <card> [--summary "..."]` to pass it to their immediate parent. Only First Mate uses `fleet emit` to reach the captain. Worker options and exhausted reminders cannot bypass these holders. After verification, Fleet puts required merge-policy approvals directly in the captain's inbox.
- The captain's inbox is strictly `state = 'held' AND holder = 'captain'`.
- **Direct worker resume**: A worker reports `needs-decision` to its owning Mate. Only First Mate can forward the question to the captain with `fleet emit`. If First Mate forwards the builder card, the captain's click can resume the worker directly with the answer unless the Mate marks it for Mate review.
- **Stateless chase + snooze**: SSE pushes all state changes in real time (zero LLM polling). One periodic SQL query wakes non-captain holders on stale non-snoozed cards.

### 4.4 Parent Cards and Chained Work

- A card becomes a parent when any other card sets `parent_id` to its ID. No separate primitive exists.
- Most parent cards are born as 0-worker containers held by a Mate.
- The Web App displays nesting one level deep (goal -> child cards) with rolled-up progress (for example `3/4 done, 1 needs you`).
- When the last open child of a parent card reaches `done` or `canceled`, the Server automatically wakes the parent card's holder.
- Canceling a parent card cancels its open child cards.
- **Chained branches (`branch_from`)**: A card may specify `branch_from = <card_id>` so its worktree branches directly off another card's unmerged commits instead of waiting for a merge to `main`.

---

## 5. The Harness: `ypi` on `pi-durable`

Fleet runs exclusively on our own harness, `ypi`, ported onto `@earendil-works/pi-durable`.

### 5.1 Durable Runtime (`pi-durable`)

- One Node/Bun process over SQLite runs many concurrent conversations (`firstmate`, `lanes`, and `workers`) at once.
- Only active turns live in memory; idle conversations stay on disk at ~0 RAM.
- Every LLM turn and tool call checkpoints to SQLite before moving on. If a host sleeps, restarts, or crashes mid-turn, `harness.resume()` recovers from the last checkpoint.
- Each conversation gets its own `ExecutionEnv` (its worktree + sandbox, or a remote host). The LLM loop, API keys, and SQLite state stay outside the worker sandbox.
- Native conversation watchers stream structured events (text, thinking, tool calls, artifacts) directly to the Web App with zero terminal scraping.

### 5.2 `Freehand`, `OptChat`, and `Dreaming` (Three-Layer Memory)

`ypi` bundles `Freehand`, `OptChat`, and `pi-web-access` (web search and page fetching) on `pi-durable`. Memory replaces manual standing-rule lists with three complementary layers:

| Layer | Implementation | Responsibility |
| --- | --- | --- |
| Working memory | `Freehand` | Model-directed editing, pruning, and active context management. |
| Episodic memory | `OptChat` | Lossless conversation history for First Mate and Lanes, folded only on `/compact` or cache invalidation (never continuous merging), with zoomable retrieval. |
| Semantic memory | `Dreaming` | Consolidated knowledge, captain preferences, project context, and learned skills. |

**`OptChat` remembers what happened. `Dreaming` learns what matters. `Freehand` lets the Mate or Worker decide what it needs right now.**

#### `Freehand` harness mode
- Exposes a minimal tool surface: a single **`bash`** tool (plus web access and context/card tools) instead of a large set of specialized file tools.
- Uses a stripped-down, simplified system prompt.
- Lets the Mate or Worker actively edit and curate its own live working context.

#### `Dreaming` pipeline (semantic memory - Mates only)
- **Mates only, never Workers**: `Dreaming` runs only on First Mate and Lanes (where captain preferences, decisions, and domain lessons happen). Workers never feed `Dreaming`; repo-level code truths belong in the repo's `AGENTS.md` or in the Worker's summary back to its Lane. Workers still receive a read-only frozen `memory_summary.md` snapshot at launch.
- **Stage 1 - Extraction** (exact Codex prompt: `https://github.com/openai/codex/blob/main/codex-rs/memories/write/templates/memories/stage_one_system.md`):
  - Triggers asynchronously for a Mate when `OptChat` folds (on `/compact` or cache invalidation) or after ~20-30 minutes of idle time with new turns since the last watermark cursor.
  - Extracts captain preferences, reusable knowledge, failure modes, and evidence; redacts secrets and no-ops on low-signal slices.
- **Stage 2 - Consolidation** (exact Codex prompt: `https://github.com/openai/codex/blob/main/codex-rs/memories/write/templates/memories/consolidation.md`):
  - Runs in the background per scope once enough new non-empty Stage 1 raw memories accumulate (for example `>= 5`) or on a light periodic sweep if at least 1 raw memory is waiting.
  - Updates the versioned, file-based progressive-disclosure store (`memory_summary.md` always loaded into system context, `MEMORY.md` handbook, learned `skills/<name>/SKILL.md`, and `rollout_summaries/`).
- **Proactive Dreaming - Heartbeat & Nightly Reflection** (reference prompt: `https://github.com/asgeirtj/system_prompts_leaks/blob/main/OpenAI/dots/dreamer.md`, alongside ChatGPT Dreaming: `https://openai.com/index/chatgpt-memory-dreaming/`):
  - Runs as a read-only background Dreamer working strictly for First Mate inside the same `Dreaming` subsystem. It never contacts the captain directly, never messages external people, and never mutates outside services.
  - **Heartbeat runs** (for example every ~2 hours while awake): Reads its last checkpoint, recent First Mate turns, open Cards, and connected sources (email, messages, calendar, GitHub PRs/reviews, docs, meeting notes). Looks for time-sensitive deadlines, changes to plans, unanswered obligations, or ways First Mate can save the captain time or money proactively.
  - **Nightly reflection run** (around 3:00 AM local): Reviews the past day's conversations, open Cards, and memory notes to spot new explicit/implied preferences, catch anything First Mate missed or mis-prioritized, prune stale facts, resolve contradictions, and re-orient priorities for the morning.
  - **Silent-by-default reporting**: Every run writes a dated checkpoint (`memory/dreamer_runs/heartbeat/YYYY-MM-DD/HH-mm-ssZ.md`, or `daily/YYYY-MM-DD.md` for nightly reflection, auto-pruning checkpoints older than 14 days). It wakes First Mate **only** when it finds genuinely new, urgent, or high-signal items (with priority tags, deadlines, sources, and suggested next steps); otherwise it stays silent. First Mate alone decides what to act on, remember, or surface to the captain as a Card.
- **Scoping, overrides, and cache stability**:
  - Two clean memory scopes only: `global` (First Mate) and `per-Lane` (`lanes/<lane>`).
  - Preserves provenance and supports immediate captain overrides ("forget X" / "always do Y") without waiting for nightly reflection.
  - **Frozen snapshot rule**: New Workers read the latest `memory_summary.md` at launch; live First Mate and Lane sessions keep their frozen snapshot until their next `/compact`, prompt-cache expiry, or restart so prompt caches stay hot.
- The exact boundary between `Freehand` working-context edits, `OptChat` episodic folding, and `Dreaming` snapshot injection will be tuned through evals.

---

## 6. Parallel Local Execution ("Tasks Are Not Processes")

### 6.1 Hibernatable, Resumable Workers

- A parked task uses 0 RAM and 0 CPU, and never loses its context when it pauses.
- Each worker-backed card owns:
  1. One durable `pi-durable` conversation ID in SQLite.
  2. One persistent git branch and worktree on the execution host.
- When a worker finishes a turn and hands off to `held` or `waiting`, its conversation goes idle on disk (0 RAM) while its full state and worktree remain intact.
- When the card resumes, `pi-durable` continues the exact same conversation inside the same worktree.
- The Runner deletes the worktree only when the card reaches `done` or `canceled`.

### 6.2 Copy-on-Write (CoW) Worktrees and Per-Repo Startup Scripts

- Creating a new worktree must be fast and use near-zero extra disk so 30 to 50 hibernated cards can sit on disk cheaply.
- On worktree creation, the Runner runs `git worktree add` from a clean managed repo clone, then CoW-clones configured heavy gitignored caches (`node_modules`, `target`, `.terraform`, `.next`, build outputs) using:
  - `cp -cR` on macOS APFS.
  - `cp --reflink=auto -a` on Linux btrfs/XFS (plain fallback on ext4).
- Never CoW-clone macOS native binaries into a Linux container. CoW caches match the worker's OS.
- **Per-repo worker startup script (Cursor Cloud Agents style)**: Each repo can define a startup script directly in the Web App's repo settings (stored in `fleet.yaml`). After creating the worktree and **before** the worker agent starts, the host runs this startup script with only that repo's configured secrets injected into its environment (to authenticate CLIs, initialize local state, or install private dependencies). Its logs are scrubbed before storage, and the worker agent's own `ExecutionEnv` never inherits those secret env vars.

### 6.3 Isolation and Secret Censoring Safety Layer (`ExecutionEnv` Write-Blacklist Default, Containers Opt-In)

- Because `pi-durable` runs the LLM loop, API keys, and SQLite session store in the host process, **only the worker's `bash` `ExecutionEnv`** runs inside the sandbox.
- Every worker runs isolated by default through a small (~60-line) filesystem-only sandbox built directly into the Runner (no `srt` dependency and no network proxy or domain allowlist):
  - **macOS**: `sandbox-exec` with a small generated Seatbelt profile starting with `(allow default)` so Apple developer paths (`~/Library/Developer`) and Mach IPC stay open for Xcode and iOS builds.
  - **Linux**: `bwrap` (`bubblewrap`) without `--unshare-net` so network and `localhost` work natively.
- Default worker policy (write-blacklist):
  - Writes are denied on protected paths: sibling worktrees (parent `workspaces/` root), main repo checkouts, `~/.fleet`, credential and shell config paths (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.fleet-secrets`, shell rc files), and personal folders (`~/Documents`, `~/Downloads`, `~/Desktop`).
  - Writes are re-allowed inside only the card's `worktreePath` and `gitCommonDir`. Package caches (`~/.cache`, `~/.bun`, `~/.cargo`, `/tmp`) stay writable with zero `EPERM` friction.
  - Reads are denied on `~/.fleet/secrets`, `~/.fleet-secrets`, `~/.ssh`, `~/.aws`, `~/.gnupg`, and configured private folders.
  - Network access is unrestricted by default (no domain allowlist, no local proxy breakage).
  - Sandbox settings live in `fleet.yaml` (captain-owned); Mates cannot disable the sandbox per card. A per-repo `sandbox: off` option in `fleet.yaml` acts as an escape hatch for unusual repos (for example `dotfiles` or `fleet` sandbox tests).
- Overhead is near zero (~1 ms startup, ~0 MB VM RAM) and stays 100% compatible with native binaries and CoW worktrees on both macOS and Linux.
- **Secret censoring safety layer**: Raw secrets never reach agents.
  - Per-repo and global secrets live in a captain-owned local store (`~/.fleet/secrets`, mode `0600`), configured write-only in the Web App's repo settings.
  - Secrets are injected only into the pre-agent host startup script, never into agent env vars or prompts.
  - A deterministic host scrubber runs on every startup-script log, every `pi-durable` `afterTool` output, every `beforeRequest` model payload, and every Card entry before storage or LLM visibility. Any match of a registered secret (plain or base64-encoded) or common credential pattern is replaced with `[REDACTED:<NAME>]`, so even accidental stdout leaks or generated files cannot expose raw secrets to an agent.
- **Containers and microVMs (opt-in per repo)**: When a repo truly needs a custom Linux rootfs or isolated Docker/service stacks, the Runner runs that worker's `ExecutionEnv` inside a **disposable** container or microVM (Apple `container` / OrbStack on macOS, Firecracker / `youki` / Docker on Linux) with the card's worktree bind-mounted from the host. On pause (`held`), the container or microVM is destroyed (0 RAM) while host state persists for resume. Workers do not get their own Docker engine by default.

### 6.4 Per-Host Heavy-Command Semaphore

- Lightweight LLM turns, file reads, and edits run with high concurrency.
- Heavy commands (builds, full test suites, Playwright e2e runs) acquire a simple per-host semaphore (`fleet lock --slots N -- <cmd>`) so parallel workers do not OOM-thrash the machine or cause flaky test timeouts.

### 6.5 Fleet-Owned Model Routing and Verification

- **Model selection lives on the Fleet side** (similar to Infinitary), not inside each worker. Fleet picks `(account, model, thinking)` and sets it directly on the `pi-durable` conversation based on:
  - Explicit captain overrides or pins.
  - Task kind and complexity (classified by the Decision Model / Jev, or declared by the Mate).
  - Live multi-account quota, shared cooldowns, and session spreading across accounts (reusing proven `pi-tiers` failover and sticky prompt-cache logic).
  - Capability requirements (for example routing cards with screenshots only to image-capable models).
  - Automatic cross-model-family selection for independent reviews.
- **Internalized miniature `no-mistakes` verification**: Instead of depending on an external `no-mistakes` CLI or repo, Fleet includes a small, self-contained delivery pipeline directly in the repo (repo lint/tests/e2e checks plus bounded independent cross-model diff review rounds) so runs converge or hand back cleanly with zero external dependencies.
  - **Review questions go to the builder’s mate**: A review with `ask-user` findings sends one inbox wake with the findings and holds the builder. The mate uses prior captain decisions and the charter to record fixes or declines (`fleet review`). For a genuinely new choice, lanes escalate the builder card one level at a time. First Mate uses `fleet emit --card <builder-id> --review-finding <id>` to ask one plain-language question on the builder card, with an as-built option and one recommendation. The captain’s answer is recorded against that finding ID; the mate handles any remaining questions, then the builder resumes with the decisions, applicable auto-fixes, and review history. Answered IDs are not re-asked, and declined findings are not implemented. If the mate has not acted for two hours, Fleet reminds only that mate; it never escalates unanswered review findings to the captain on its own.
- **Per-repo merge policy (`merge_policy` in `fleet.yaml`, configurable in Repo settings)**:
  - `auto`: Auto-merge once verification and required checks are green.
  - `ask_on_breaking`: Auto-merge green non-breaking changes; emit a captain merge approval card for breaking changes (API, schema, migration, config, or behavioral breaks). Assessed independently at the verification gate via Jev (`breaking | non_breaking | unclear`), failing safe to asking the captain on `unclear` or failure.
  - `ask_always`: Always emit a captain merge approval card before merging.
- **Landing and repository permissions**:
  - Fleet's merge gate is the normal landing path. It applies `merge_policy`, required verification and reviews, and coordinates queued landings.
  - Fleet uses the host's existing `gh` / SSH login rather than minting per-lane tokens. Direct commands are subject to ordinary repository permissions and branch protections, not Fleet shell blocks.
- **Fast-moving `main` landing loop (strict up-to-date branch protection)**:
  - If the repo supports GitHub Merge Queue or `gh pr merge --auto`, enqueue directly and let GitHub serialize rebases and checks.
  - Otherwise, treat `auto` / `non_breaking` / captain `Merge` approval as a durable **landing intent** under a **per-repo landing lock** (1 PR landing at a time per repo so parallel Fleet workers do not race each other's CI).
  - When the base advances, the Runner fetches upstream and resumes the builder in the same worktree and conversation to rebase, preserve both sides of any conflicts, and re-run checks. If the conversation is gone, a fresh builder resumes the same card and worktree.
  - Successful rebases return to the review and landing gate. An identical patch can retain its review verdict, but captain approval applies only to the verified commit selected in the inbox. A new commit needs fresh approval if the merge policy requires it. The Runner wakes the Mate for a blocked handoff or when the three-cycle rebase budget is exhausted.

---

## 7. User Interface (The Glass Over the Engine)

One unified **Web App / PWA** replaces the bare Kanban page and removes any need for terminal multiplexers. It is a detachable client over Tailscale (closing the browser never interrupts agent work).

Design rule: **The model determines what to present. The runtime determines what is true. The user determines direction.**

### 7.1 Layout and Visual Direction

- Visual benchmarks: **ChatGPT**, **Linear**, and **T3 Code** (monochromatic neutral palette, compact typography, thin borders, generous spacing, color reserved for operational states, keyboard-first).
- Three-pane layout with both sidebars independently collapsible:
  - **Left sidebar** (maps 1-to-1 to our three primitives):
    - `Inbox` (badge count of cards where `state = 'held' AND holder = 'captain'`).
    - `First Mate` (primary orchestrator chat).
    - `Lanes` (each optional persistent domain, clickable to open that Lane's direct chat).
    - `Active Cards` (top-level open and parent cards with rolled-up status, clickable to inspect child trees, evidence, and live traces).
    - `Repos` (per-repo settings UI for merge policy, worker startup scripts, write-only secrets, sandbox toggle, and CoW cache paths).
  - **Center workspace**: Streaming chat with First Mate or the selected Lane, the Inbox split-view, a Card detail view, or Repo settings.
  - **Right sidebar** (collapsible): Quiet live fleet pulse (`Working / Waiting / Idle` counts), `Needs You` jump list, and live `Activity` feed. Raw traces stay hidden until clicked.

### 7.2 Two-Tier Generative UI (Interface Language Open for Evaluation)

Generative UI appears in only two places: inside **Mate chat turns** and on **Cards**.
- **Mates (First Mate and Lanes)** author Generative UI inside their chat turns and on cards they hold.
- **Workers** may author Generative UI **only on their own Card** when presenting a decision or final proof (so evidence and previews come straight from the source without a Mate rewriting them). Workers never post into chat and never page the captain directly.
- Component catalog schemas load on demand when emitting UI so `Freehand` base prompts stay lean.

Architecture (five layers, renderer-agnostic until evaluated):
- **Agent** (First Mate / Lane / Worker) decides content, layout, and interaction -> **Interface language** streamed alongside prose -> **Streaming parser and validator** (partial rendering, schema validation, safe fallback) -> **Two-tier renderer** -> **Fleet runtime** (authoritative card state, validated actions, SSE).

Both Mates and Workers use two rendering tiers:

1. **Declarative component composition (default - React + `shadcn/ui`)**:
   - Composes primitive components (cards, tables, metrics, charts, task trees, diffs, evidence galleries, decision forms, action buttons) rather than rigid fixed widgets.
   - Prose and UI coexist naturally (not every reply needs a widget).
   - Supports **local client-side interactivity** (tabs, filters, sliders, calculators) without extra model turns, plus **streaming-first** progressive rendering.
2. **Sandboxed HTML/SVG/JS iframes (escape hatch)**:
   - Used when the component catalog is not enough (custom diagrams, interactive prototypes, `lavish`-style visual comparisons). Runs strictly sandboxed with no unrestricted host access.

Fleet runtime advantages over stateless chat UI:
- **Persistent UI state**: Meaningful interaction state persists on Cards across reloads.
- **Agent awareness**: Meaningful user UI interactions feed back into conversation context.
- **Live SSE binding**: Generated surfaces bind directly to authoritative Server/SSE state without extra inference.
- **Shared surfaces and in-place updates**: The same Card appears in chat and Inbox and updates in place without spamming new messages.

Candidate interface languages and references (keep options open and evaluate both streaming syntax reliability and **design judgment** on when to emit UI vs prose):
- `OpenUI Lang` / `open-intelligent-ui`: `https://github.com/thesysdev/open-intelligent-ui` (and `https://www.openui.com/blog/intelligent-ui-needs-a-new-html`)
- DeepSeek Harness Intelligent UI (agent-harness integration reference): `https://github.com/comeonzhj/dsh-intelligent-ui`
- Vercel `json-render`: `https://github.com/vercel-labs/json-render`
- Google `A2UI` + Generative UI prompting/eval research: `https://developers.googleblog.com/en/introducing-a2ui-an-open-project-for-agent-driven-interfaces/` and `https://generativeui.github.io/`
- OpenAI Intelligent UI & state sync references: `https://openai.com/index/gpt-6-for-everyone/` and `https://developers.openai.com/blog/15-lessons-building-chatgpt-apps`

### 7.3 Dual-View Decision Cards and Inbox

- Decisions are not a separate entity - a decision is a `Card` held by `captain` (`state = 'held' AND holder = 'captain'`).
- Every captain-held card appears **both** inline in its originating chat and in the global **Inbox** (both point to the exact same backend Card).
- Each decision card shows:
  - Short plain summary of the decision, recommendation, and consequences.
  - Structured declarative UI body (or sandboxed HTML/SVG/JS escape hatch) plus first-class **attached evidence** (screenshots, recordings, CI/PR status stored by the Server).
  - Typed one-click actions (for example: `Approve`, `Merge`, `Option A`, `Option B`, `Decline`, `Not now`) plus an inline reply box.
- **`Not now` (Snooze) vs `Decline`**:
  - **`Not now` (Snooze)** is deferral, never a decision. It sets `snooze_until` on the Card (quick default plus presets like `1h`, `Tomorrow`, `Next week`, or `Parked`), keeps `state = 'held'` and `holder = 'captain'`, and wakes **no** agent (workers stay hibernated). The card leaves the active Inbox badge into a quiet Snoozed view with no push alerts until `snooze_until`, then returns to the active Inbox automatically (unless canceled with its parent or updated/closed because external state resolved it).
  - **`Decline`** is an explicit "no" decision that updates the card immediately and wakes the target (hands back to the Mate/worker or closes a 0-worker approval card).
- Resolving a card via any decision button or natural language in chat updates the card immediately and wakes the target (direct worker resume or handoff to the Mate).

### 7.4 Frontend Stack, Mobile Triage, and Quota Visibility

- **Stack**: React + Vite + Tailwind + `shadcn/ui` + the evaluated declarative Generative UI runtime (e.g. OpenUI Lang / `json-render` / A2UI), speaking HTTP + SSE directly to the Fleet Server and `pi-durable` conversation watchers.
- **Mobile PWA**: Responsive layout over Tailscale so the captain can chat and triage Inbox cards from a phone.
- **Push alerts**: When a card lands on `captain`, the Server sends one push alert (Web Push or a single Discord ping with a deep link to the card).
- **Quota meter**: One quiet header indicator shows live subscription quota and burn from Fleet's central router.

---

## 8. First Mate Layer (Life Context and Proactive Work)

Life-context and proactive capabilities live in First Mate (`ypi` on `pi-durable` + skills/MCP) and thin host triggers - never inside the Card Server.

- **Life-context connectors**: First Mate connects to Gmail, Google Calendar, messages, GitHub, `fleet-browser` (persistent Chrome with vault login, OTP, and captcha handoff), its static charter, and the `Dreaming` semantic memory store.
- **Autonomy boundary**: First Mate reads, researches, drafts, and prepares freely. Before irreversible external actions (sending external messages, spending over budget, external commitments), First Mate emits a 0-worker approval card to the captain.
- **Proactive awareness**: Handled primarily by Proactive `Dreaming` (Heartbeat + Nightly Reflection in Section 5.2), supplemented only by thin real-time event listeners (screened by Jev) when sub-minute reaction is needed.

---

## 9. System One Decision Layer (Jev)

One shared `decide()` helper wraps Jev (with one-shot fallback to a cheap chat model) for fast, bounded closed-set judgments so flagship LLMs stay asleep until needed.

- **Boundary contract (fail-safe, no confidence on the interface)**:
  - Every question declares an explicit `abstain` option (`unclear`).
  - `decide()` returns `{ value, outcome: "answered" | "abstained" | "failed", reason? }`. It never throws and never exposes a `confidence` number across the interface (chat-model fallbacks cannot produce calibrated probabilities; Jev applies its own internal probability threshold inside the Jev adapter and maps low certainty to `unclear` with `outcome: "abstained"`).
  - On `abstained`, stop immediately (do not waste a fallback call). On a Jev error/timeout/rate-limit, fall back once to a cheap chat model; if that also fails, return `{ value: "unclear", outcome: "failed", reason }`.
  - Callers only branch on `value`, so `abstained` and `failed` always take the exact same safe path. `outcome` and `reason` feed logs and `fleet doctor` (distinguishing ambiguous prompts from bad keys or outages).

Four real-time core uses (background preference learning is handled by `Dreaming`, not Jev popups):
1. **Task classification for Fleet model routing** (`trivial | standard | hard | unclear`): Only `trivial` routes to a cheap tier; `unclear`, abstention, or failure routes high (strong default model).
2. **Event screening** (`match | unrelated | unclear`): Only an explicit `unrelated` suppresses the real-time wake; `match`, `unclear`, or failure wakes First Mate.
3. **Repeat-decision screening**: When First Mate uses `fleet emit`, screen the question against prior captain decisions on related cards (or recent decisions for a standalone emit). A match returns the specific prior answer without surfacing a new captain question. An unclear match, a new question, or a classifier failure allows the emit. First Mate may use `--force-ask` if facts materially changed.
4. **Breaking-change merge gate** (`breaking | non_breaking | unclear`): On repos with `merge_policy: ask_on_breaking`, classifies the verified diff and review summary before merge. Only an explicit `non_breaking` auto-merges; `breaking`, `unclear`, or failure emits a captain merge approval card.

---

## 10. Storage, Setup, and Multi-Machine Ops

### 10.1 Minimal Server Data Model

All control-host state lives under `~/.fleet/`:
- `fleet.yaml`: Single config file for hosts, repos (including per-repo worker startup scripts and CoW caches), lanes, sandbox settings, and model routing accounts.
- `secrets/`: Mode `0600` captain-owned secret store used by pre-agent repo startup scripts and the runtime secret censoring layer.
- `board/fleet.db`: SQLite database with three card tables (`cards`, `entries`, `events`).
  - `cards` includes `title`, `search_description`, `parent_id`, `branch_from`, `conversation_id`, `worktree_path`, `branch_name`, `direct_resume`, and `card_ui_json` (actions + HTML metadata).
- `harness/durable.db`: `pi-durable` SQLite database storing all Mate and Worker conversations, checkpoints, and OptChat archives.
- `board/attachments/<card_id>/`: Local evidence files (images, videos, HTML artifacts) served over HTTP by the Server.
- `charters/<mate>.md`: Short, static plain-Markdown role and domain charters.
- `memory/{global,lanes/<lane>}/`: File-based `Dreaming` semantic memory folders (`memory_summary.md`, `MEMORY.md`, `skills/`, `rollout_summaries/`).
- `memory/dreamer_runs/{heartbeat,heartbeat/daily}/`: Dated Proactive Dreamer checkpoints (auto-pruned after 14 days).

### 10.2 Boring Setup and Operations

- `fleet up`: One command that initializes `~/.fleet`, installs reboot persistence (`launchd` / `systemd`), and starts the Server, `pi-durable` Harness/Runner, and Web App (no `herdr` or multiplexer required).
- `fleet host add <ssh-target>`: One command that sets up a remote host (`build-box`, `dev-vm`, or another Mac), connects it over Tailscale/SSH, registers its repos, and checks CoW and `bwrap`/`sandbox-exec` support.
- `fleet doctor`: One command that verifies Server health, `pi-durable` recovery state, host reachability, CoW support, sandbox readiness, and account quota health.

---

## 11. Open Questions (For Future Revisions)

- **Generative UI language and design-judgment evals**: Clone and benchmark `open-intelligent-ui` (OpenUI Lang), `dsh-intelligent-ui`, `json-render`, and `A2UI` across our models - evaluating streaming partial-render reliability, state synchronization, and model judgment on *when* to compose UI vs plain prose.
- **Three-layer memory evals**: Define and run evals to dial in how `Freehand`'s working-context editing, `OptChat`'s compact/cache-invalidation episodic folding, and `Dreaming`'s frozen `memory_summary.md` snapshots work together.
- **Multi-host `pi-durable` topology**: Whether remote hosts (`build-box`, `dev-vm`) plug in as remote `ExecutionEnv` backends driven by one central `pi-durable` harness, or run peer local Runners.
- **Mobile push transport**: Native Web Push (PWA) vs Discord/Pushover deep-link notification (or both).
- **CoW cache config**: Default list of gitignored paths to CoW-clone per repo type vs explicit per-repo list in `fleet.yaml`.
- **Proactive quota polling**: Which subscription providers expose clean local/API allowance reads to feed Fleet's central router and header meter.
