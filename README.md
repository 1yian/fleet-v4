# Fleet v4

Local and multi-machine autonomous agent factory and personal First Mate built on `pi-durable` (standard Pi coding tools + durable `codemode`), real LLM-folded OptChat memory (`zoom`/`date` and read-only `captain_zoom`), multi-account model routing, System One (Jev) full-context wake screening and decisions, mate-authorized worker delivery (`ready-to-merge`), write-only secrets, and a Linear/ChatGPT-inspired React Web App.

## Quick Start

```bash
bun install
bun run build:web
bun run dev        # starts Fleet server + Web App at http://127.0.0.1:4100
```

The board opens without waiting for health checks. In **Settings > General > Health & Readiness**, choose **Re-check** to run a fresh check. While a check is pending or unavailable, any previous warnings remain visible as last known observations, not current results.

## First Mate chat activity

Open the activity row to see Thinking and tool steps as they happen, whether First Mate is answering you or handling a wake such as a browser handback, a worker update, or a scheduled check. The row can be labeled **Working**, **Thinking**, or with the running tool's label. Expand a tool step to inspect its details.

A finished reply with activity has a collapsed **Thinking** row you can open. Its label includes a count when there are tool steps to inspect. A quiet wake folds into a compact activity row without adding an empty reply.

## Local code review

Put `no-mistakes` and a supported review agent on the worker PATH on each machine. Check `no-mistakes doctor` for a passing gate validation and configure a Git author and committer identity. Fleet does not install credentials or change your model settings.

`fleet daemon install` starts the local reviewer if stopped and prepares existing managed checkouts, and fails if anything is missing. `fleet up` repeats that repair at startup and reports problems in Settings without blocking the rest of Fleet. SSH bootstrap and startup check the remote machine in its own environment, and new workers are placed only on machines that pass. Fleet registers new managed clones and rechecks the actual execution checkout and branch before handing work to a worker, including on resume. A conflicting `no-mistakes` remote in a managed checkout is replaced by the local gate. Personal checkouts are not initialized.

Use `fleet host probe <id>` to diagnose a machine, then `fleet host bootstrap <id>` to retry setup. A successful check verifies registration, the local gate and Git URLs, and AXI access without submitting a review. Workers still follow the review requirements in the task brief.

## CLI Commands

```bash
bun run src/cli.ts up [--port 4100] [--host 127.0.0.1]
bun run src/cli.ts doctor
bun run src/cli.ts status
bun run src/cli.ts lock --slots 2 -- <heavy command>
```

### Card IDs

Fleet displays numeric card IDs as `#42`. Card CLI arguments and command palette searches accept `#42`, `42`, or the legacy `c-42`. In a shell, quote the hash form (`fleet card get '#42'`) or use the bare number (`fleet card get 42`). In chat and card briefs, write `card #42` for a Fleet card and `PR #42` or `issue #42` for a GitHub reference.

## Bundled skills

Fleet ships its skills in `prompts/skills`. Each skill directory has a `SKILL.md` with a matching `name` and a one-line `description`. Optional `roles` restrict visibility to a subset of `firstmate`, `worker`, and `reviewer`. The bundled `principles` skill is available to First Mate and workers, who can read it via `fleet skill principles [file]`. SSH hosts use rsync to make the bundled files available to remote worker tools.

## Personal sources

In **Settings > Sources**, give a source a name and describe the account, CLI command, browser site, or any limits in your own words. Use **Add secret** for write-only values, not the notes field. Fleet shares the notes and linked secret names with all agents. Values are available as `$ENV_VAR` in bash. For Workers, project secrets override source secrets, which override global secrets.

## Captain decisions

Decision answers are saved on the card and sent to First Mate. See [Submitting and reviewing decisions](docs/openui.md#submitting-and-reviewing-decisions) for how this works in the web app. If chat storage or model access is unavailable when Fleet accepts an answer, restore access and restart Fleet to resume delivery. Fleet retries a rejected provider request only when the durable record shows it was not processed.

## Worker delivery and mate-authorized merging

Workers run in isolated Git worktrees (local or over SSH on remote machines) with copy-on-write dependency caches, project startup scripts, and write-only secrets scrubbed from all outputs. Workers run builds, tests, browsers, `git`, `gh`, and review pipelines (such as `no-mistakes`) directly rather than through an OS sandbox or built-in merge/PR engine.

First Mate dispatches directly with `fleet card create --project <id> --title "..." --body "..." --dispatch` or `fleet card dispatch <id> --project <id>`. Edit project policies in Settings > Projects. Each charter lives at `charters/projects/<id>.md` under Fleet home. On startup Fleet copies previous project-bound charters without overwriting edits, routes active cards and pending wakes to First Mate, and leaves historical logs intact.

When work is verified and pushed/opened as a PR, the worker reports `ready-to-merge` directly to First Mate. A project charter can require explicit captain approval (for example `ask_always`); First Mate then asks via `fleet card ask <id>` and waits for the captain before approving. Otherwise First Mate can approve routine work within the charter. After review, First Mate runs `fleet card return <id> --approve --summary "..."` to record approval and resume that worker to recheck, merge and report the landed commit.

Workers report progress and completion with `fleet-worker report --status <working|note|in-review|ready-to-merge|watching|regressed|done|merged|blocked|needs-decision|failed|stopped>`. Reporting `in-review` marks the card **In review** while the worker continues; reporting `ready-to-merge` pauses the worker, marks the card **Ready to merge**, and wakes First Mate; reporting `merged` unblocks dependents. Without a deploy setting it also closes the card and cleans up the worktree.

With a [project deploy setting](docs/deploy-watch.md), the merged card enters **Watching**. The conversation and worktree stay available, but no model runs while parked. Pre-landing health failures are recorded durably without waking until timeout; after timeout, the worker reports `blocked` and First Mate can re-park the same conversation with a fresh deploy timeout via `fleet card return <id> --resume-watch --summary "..."`. After landing, Fleet monitors live version and health across the fixed watch window and wakes the same worker to verify landing, handle health alarms (requiring fresh live-version, health, and smoke checks before re-parking or closing after recovery, or a revert PR via `regressed`), or close with `done` at window end.

## Triggers

First Mate can leave a watch on the board and end its turn. When it fires, First Mate gets a wake without Jev screening.

```sh
fleet trigger add --when 'check:test -f ~/ready' --every 1m --until 24h --note 'Build is ready'
fleet trigger add --when 'cron:0 9 * * 1-5' --timezone America/New_York --repeat --note 'Morning review'
fleet trigger add --when 'event:merge.landed project=my-app' --do dispatch --project my-app --body 'Review {{event.card.id}}' --note 'Review the landing'
fleet trigger ls
fleet trigger show t-12345678
```

- Use `at:2027-01-08T09:00`, `every:2h`, or `cron:` with a five-field expression. Wall-clock schedules default to UTC. Missed intervals coalesce. Triggers fire once unless given `--repeat`; bound repeats with `--max-fires N` or expire after a duration with `--until`.
- Checks run as the selected host user (`--machine ID`, default local), in its home with a clean environment. Use trusted predicates without credentials. Exit 1 means not ready; other errors back off. With `--mode changed`, the first successful stdout sets a baseline. The default timeout is 30000 ms; override with `--timeout-ms`. Remote checks require Perl.
- Events replay from a persisted cursor: `card.done`, `card.canceled`, `card.closed` (either), `card.held`, `card.failed`, and `merge.landed` (a merged worker report). Filter on exact `project=`, `holder=`, and `mate=` values.
- Inspect watches in the sidebar. Use `fleet trigger show <id>` for recent results, and `pause`, `resume`, or `rm` to manage your watches. Paused event triggers skip events received while paused.

## Architecture

See [`SPEC.md`](SPEC.md) for the full Jarvis Core architecture spec.

- **Harness & OptChat (`src/harness/`)**: `pi-durable` SQLite conversations with role-scoped Pi tools (`read`, `write`, `edit`, `bash`, `codemode`, `web_fetch`), real LLM-folded OptChat binary-tree memory (`zoom`/`date` for First Mate, unbounded read-only `captain_zoom`/`captain_date` with `captainMsgId` anchors for workers and Dreamer), and resumable worker runtime.
- **AXI (`src/axi/`)**: Token-efficient TOON Agent eXperience Interfaces (`fleet` for Mates/operators, scoped `fleet-worker` for Workers, read-only `fleet-dreamer` for Proactive Dreamer) enforced server-side with per-role capability tokens.
- **Board (`src/board/`)**: SQLite WAL Card store with Initiatives, branch chaining (`branch_from`), dependency gates, silent captain deferral (`Not now`), and real-time SSE `EventBus`.
- **Router & System One (`src/router/`, `src/decisions/`)**: Multi-account failover pool (Anthropic, OpenAI Codex, OpenCode, xAI, TypeSafe, Google Vertex) with sticky cache routing, Jev full-context wake screening (with OpenCode Google/OpenAI and routed LLM fallbacks), stale-held-card resurfacing, and repeat-decision bounce screening.
- **Worktrees, SSH Placement & Secrets (`src/runner/`, `src/security/`)**: APFS/reflink CoW worktree cloning, local and SSH multi-machine worker placement with host-pinned worktree resume, host-side startup scripts with write-only secret injection, and multi-layer secret redaction (plain, base64, URL-encoded, common provider patterns).
- **Memory & Dreaming (`src/memory/`)**: Global `memory_summary.md` + `MEMORY.md` handbooks, immediate captain remember/forget overrides, and First Mate read-only proactive Dreamer checkpoints (14-day rolling).
- **Worker browsers**: Run `browser-use` in a worker shell for a disposable headless Chrome on the worker machine (Python 3, Chrome/Chromium, and `browser-use` or `uvx` required). Parallel cards have separate profiles, cleared at the end of each run. For tasks that require Fleet's logins, First Mate adds `--shared-browser` to `fleet card create --dispatch`, `fleet card dispatch`, or `fleet card return`. The first browser command leases the session for that dispatch. Other drivers get a busy error. Remote workers use a loopback SSH reverse forward; both local and SSH shared connections require the active worker’s CDP capability. Browser takeover revokes the automation connection immediately. If a command is waiting on a dialog, dismiss it from Browser before handing back. Automation stays blocked until accepted commands settle. A worker handoff pauses its card on the Inbox task; **Done (hand back)** resumes that worker on the verified visible tab. Fleet closes tabs it can attribute to the worker when it releases the lease. Popups from worker-created tabs are included while the worker is driving. Popups from pre-existing or unknown openers stay open rather than risking a captain tab. This routing is not an OS sandbox; only run trusted workers on Fleet machines.
- **Browser (`src/browser/`)**: First Mate drives a persistent signed-in Chrome through a CDP proxy (browser-use). While watching, Fleet shows only the active page. Select **Take control** for captchas or sign-ins. This switches to Chrome's private Xvfb display over SSH so you can use Chrome's own toolbar and dialogs. The Linux Chrome host needs `uv` for the display helper. Taking control on a phone resizes the Chrome window to 500 × 900 pixels; use the viewport button to switch between phone and desktop. Select **Zoom in**, then drag to pan. **Esc** and **Done (hand back)** stay outside the browser image. Fleet restores the window and verifies the visible tab before returning control. If handback fails, First Mate stays blocked; follow the error message and try again.
- **Web App (`web/`)**: Three-pane Linear/ChatGPT React 19 + Tailwind v4 UI with one [Open Intelligent UI](docs/openui.md) renderer for streamed mate chat, embedded cards, and Inbox reviews with persistent `ui_state`, `Cmd+K` palette, dark/light themes, and mobile slide-over drawer.

## End-to-End Verification

The suite requires Chrome or Chromium. On macOS, run `bunx playwright install webkit` for the chat scroll regression, which runs both engines by default. On Linux, the regression defaults to Chromium. To opt in to WebKit on Linux, run `bunx playwright install --with-deps webkit`, then `bun e2e/chat-scroll.ts --webkit` after building the web bundle.

```bash
bun run e2e        # builds the web bundle; runs fixture models and browser checks
bun run e2e:shots  # regenerate the demo screenshots in e2e/screenshots/
bun run e2e:browser # live takeover check on p620 with SSH to maverick
bun e2e/crew-browser.ts # live local + SSH worker check on maverick with SSH to p620 (build:web first)
bun run e2e:live   # opt in to real model accounts and local discovery
```

The suite exercises the HTTP/SSE server, SQLite durable harness, real OptChat folding and `captain_zoom`, Jev wake screening and stale-card resurfacing, Git worktrees and SSH placement with host-pinned resume, `ready-to-merge` mate-authorized landing, secret scrubbing, QuickJS codemode, AXI shims, and the React web UI in real Chrome.

To probe an SSH host in live mode, set `FLEET_E2E_SSH_TARGET` to a target you control. `bun run e2e:live --shots` saves images to a temporary directory; live captures can include personal setup details and should not be committed.

## License

Fleet v4 is licensed under the [MIT License](LICENSE).
