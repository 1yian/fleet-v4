# Fleet v4

Local and multi-machine autonomous agent factory and personal First Mate built on `pi-durable` (standard Pi coding tools + durable `codemode`), real LLM-folded OptChat memory (`zoom`/`date` and read-only `captain_zoom`), multi-account model routing, System One (Jev) full-context wake screening and decisions, mate-authorized worker delivery (`ready-to-merge`), write-only secrets, and a Linear/ChatGPT-inspired React Web App.

## Quick Start

```bash
bun install
bun run build:web
bun run dev        # starts Fleet server + Web App at http://127.0.0.1:4100
```

The board opens without waiting for health checks. In **Settings > General > Health & Readiness**, choose **Re-check** to run a fresh check. While a check is pending or unavailable, any previous warnings remain visible as last known observations, not current results.

## Terminal UI

With Fleet running, open another terminal and run `fleet tui` (or `bun src/cli.ts tui` from a checkout). It connects to `$FLEET_API_URL` or the local daemon. Use `--url` for another server, `--web-url` for a separate browser address, or `--preview` to read live data while simulating sends and decisions locally. Without `--preview`, actions are live.

Use the top bar to switch between **Chat**, **Inbox**, and **Workers**, open **Search**, or minimize the sidebar (saved across sessions). Click inline cards to open them, view native Kitty images and click-to-play MP4 videos directly in the TUI, or click **Open in browser** for forms and media that require a browser. Type `/` to complete `/inbox`, `/annotate`, `/theme`, `/web`, `/afk` or `/back`. Keyboard shortcuts also work: Ctrl+P to search, Ctrl+B to toggle the sidebar, Esc to return to First Mate, Tab/arrows/Enter on decisions, `a` to annotate (Ctrl+S to send pins), `o` to open in the web app, and Ctrl+Q to quit.

## First Mate chat activity

Open the activity row to see Thinking and tool steps as they happen, whether First Mate is answering you or handling a wake such as a browser handback, a worker update, or a scheduled check. The row can be labeled **Working**, **Thinking**, or with the running tool's label. Expand a tool step to inspect its details.

A finished reply with activity has a collapsed **Thinking** row you can open. Its label includes a count when there are tool steps to inspect. A quiet wake folds into a compact activity row without adding an empty reply.

Saved chat can load even when live updates have not connected yet. When live updates reconnect, Fleet refreshes the open conversation to pick up missed messages.

## Session forking

Fork First Mate's live session into a parallel 1-on-1 feature chat without losing conversation context or prompt-prefix caching. Click **Fork** in First Mate's header, choose **Fork current session** in the `Cmd+K` palette, or ask First Mate (`fleet fork create [--title "..."] [--project <id>] [--prompt "..."]`).

- Interactive forks appear under **Home -> Forks** in the sidebar and are auto-named from the first message or recent topic when no title is given.
- Each interactive fork continues its own OptChat history (`zoom`/`date`) cloned from First Mate at the fork point, blocks `yield()`, and restricts `fleet` to read-only inspection (`status`, `cards`, `card <id>`, `skill`) and `humanize`.
- Attach an optional project to provision an isolated worktree; without a project the fork is chat-only and file edits are blocked.
- Use the fork actions menu (`...`) or `fleet fork promote <id> [--dispatch]` to promote a fork into a tracked card or hand it off to an autonomous worker.
- Choose **Finish** (or `fleet fork finish <id> [--note "..."] [--wake]`) to archive the fork, remove a clean attached worktree, and post a quiet handback summary to First Mate's timeline. Check **Wake First Mate to act on this** (or pass `--wake`) to wake First Mate immediately.
- For non-interactive background work, First Mate can pass `--fork` on `fleet card create --dispatch --fork` or `fleet card dispatch <id> --fork` to spawn an autonomous forked crewmate using normal worker tier routing. Forked crewmates stay on the board as ordinary cards and do not appear under **Home -> Forks**.

## Local code review

Put `no-mistakes` and a supported review agent on the worker PATH on each machine. Check `no-mistakes doctor` for a passing gate validation and configure a Git author and committer identity. Fleet does not install credentials or change your model settings.

`fleet daemon install` starts the local reviewer if stopped and prepares existing managed checkouts, and fails if anything is missing. `fleet up` repeats that repair at startup and reports problems in Settings without blocking the rest of Fleet. SSH bootstrap and startup check the remote machine in its own environment, and new workers are placed only on machines that pass. Fleet registers new managed clones and rechecks the actual execution checkout and branch before handing work to a worker, including on resume. A conflicting `no-mistakes` remote in a managed checkout is replaced by the local gate. Personal checkouts are not initialized.

For the Fleet repository only, the optional [Fleet ACP pilot](docs/model-routing.md#fleet-acp-pilot) runs the reviewer and fixer through the running Fleet daemon's model router without copying credentials into Pi.

In `fleet.yaml`, set `allowedProjects` on a host to limit worker placement by project ID. An omitted list allows all projects except on `drivecentric-vm`, which defaults to `allowedProjects: [drivecentric]`. An empty list allows none. A project pin cannot override a host restriction, and allowing a project does not pin it.

Use `fleet host probe <id>` to diagnose a machine, then `fleet host bootstrap <id>` to retry setup. A successful check verifies registration, the local gate and Git URLs, and AXI access without submitting a review. Workers still follow the review requirements in the task brief. On SSH workers, `python3` on the remote PATH enables the fast path for file reads and host probes but is not required.

## CLI Commands

```bash
bun run src/cli.ts up [--port 4100] [--host 127.0.0.1]
bun run src/cli.ts doctor
bun run src/cli.ts status
bun run src/cli.ts lock --slots 2 -- <heavy command>
```

### External drafts

First Mate, interactive session forks and workers use `fleet humanize < draft.txt` or `fleet humanize 'draft'` for messages to people other than the captain. The [private English and Chinese rewriter](ops/humanizer/README.md) prints just the rewrite. Check it against the original for facts, wording and tone. This is prompt guidance, not a send hook. It never sends a message or replaces approval.

### Card IDs

Fleet displays numeric card IDs as `#42`. Card CLI arguments and command palette searches accept `#42`, `42`, or the legacy `c-42`. In a shell, quote the hash form (`fleet card get '#42'`) or use the bare number (`fleet card get 42`). In chat and card briefs, write `card #42` for a Fleet card and `PR #42` or `issue #42` for a GitHub reference.

## Bundled skills

Fleet ships its skills in `prompts/skills`. Each skill directory has a `SKILL.md` with a matching `name` and a one-line `description`. Optional `roles` restrict visibility to a subset of `firstmate`, `worker`, and `reviewer`. The bundled `principles` skill is available to First Mate and workers, who can read it via `fleet skill principles [file]`. Fleet copies bundled skills to remote workers with `tar` over SSH.

## First Mate MCP servers and local extensions

Fleet loads these optional files at startup from `$FLEET_HOME` (default `~/.fleet-v4`). Only First Mate receives the tools, server instructions and lifecycle hooks. Workers, forked sessions, and Dreamer do not. Restart Fleet to apply changes.

`mcp.json` uses the `mcpServers` format. Use a stdio `command` with optional `args`, `env` and `cwd`, or a Streamable HTTP `url` with optional `headers`:

```json
{
  "mcpServers": {
    "catalog": { "command": "catalog-server", "args": ["mcp"], "exposure": "deferred" },
    "docs": { "url": "http://127.0.0.1:8080/mcp", "exposure": "immediate" }
  }
}
```

`codemode` (default) makes tools callable only from codemode. `deferred` exposes tools through `tool_search`. `immediate` (Pi: `direct`) exposes them from the first request. `hidden` removes them. `toolExposure` overrides per tool by exact name or `*` wildcard pattern, for example `{ "admin_*": "hidden" }`; exact names win, then the first matching pattern in declaration order. Set `enabled: false` to skip a server. Entries in `mcp.json` take precedence over extension registrations of the same name.

Place or symlink trusted `.ts`, `.js` or `.mjs` files directly in `extensions/`. Each default export receives a subset of Pi's `ExtensionAPI`, not the full interactive Pi runtime. A file runs in its own thread with local process permissions. Use `pi.registerMcpServer(name, config)` during initialization or `session_start`. `pi.on(event, handler)` supports `session_start`, `session_info_changed` (initial name), `agent_start`, `turn_end`, `agent_settled` and `session_shutdown`. Handlers receive `(event, ctx)` with `ctx.cwd` and `ctx.sessionManager.getSessionId()` / `getSessionName()` (both `firstmate` across restarts).

`pi.sendUserMessage(text)` and `{ deliverAs: "followUp" }` queue an extension-labeled Fleet wake, not a captain message. `{ deliverAs: "steer" }` steers the active run or wakes First Mate when idle. See the [Pi-typed example](e2e/fixtures/echo-extension.ts) and run `bun e2e/mate-extensions.ts` to verify the flow in a temporary install.

## Personal sources

In **Settings > Sources**, give a source a name and describe the account, CLI command, browser site, or any limits in your own words. Use **Add secret** for write-only values, not the notes field. Fleet shares the notes and linked secret names with all agents. Values are available as `$ENV_VAR` in bash. For Workers, project secrets override source secrets, which override global secrets.

## Captain decisions

Answers to ordinary decisions are saved on the card and sent to First Mate. See [Submitting and reviewing decisions](docs/openui.md#submitting-and-reviewing-decisions) for how this works in the web app. If chat storage or model access is unavailable when Fleet accepts an answer, restore access and restart Fleet to resume delivery. Fleet retries a rejected provider request only when the durable record shows it was not processed.

## Worker delivery and mate-authorized merging

Workers run in isolated Git worktrees (local or over SSH on remote machines) with [dependency reuse](SPEC.md#worktree-provisioning), project startup scripts, and write-only secret injection with output redaction. See [Vault recovery](SPEC.md#vault-recovery) if project or global secrets are missing after a restart. Workers run builds, tests, browsers, `git`, `gh`, and review pipelines (such as `no-mistakes`) directly rather than through an OS sandbox or built-in merge/PR engine.

First Mate dispatches directly with `fleet card create --project <id> --title "..." --body "..." --dispatch` or `fleet card dispatch <id> --project <id>`. Pass `--fork` to inherit First Mate's live session prefix (see [Session forking](#session-forking)). Edit project policies in Settings > Projects. Each charter lives at `charters/projects/<id>.md` under Fleet home. On startup Fleet copies previous project-bound charters without overwriting edits, routes active cards and pending wakes to First Mate, and leaves historical logs intact.

When work is verified and pushed/opened as a PR, the worker reports `ready-to-merge` directly to First Mate. A project charter can require explicit captain approval (for example `ask_always`); First Mate then asks via `fleet card ask <id>` and waits for the captain before approving. Otherwise First Mate can approve routine work within the charter. After review, First Mate runs `fleet card return <id> --approve --summary "..."` to record approval and resume that worker to recheck, merge and report the landed commit.

Workers report progress and completion with `fleet-worker report --status <working|note|in-review|ready-to-merge|watching|regressed|done|merged|blocked|needs-decision|failed|stopped>`. Reporting `in-review` marks the card **In review** while the worker continues; reporting `ready-to-merge` pauses the worker, marks the card **Ready to merge**, and wakes First Mate; reporting `merged` unblocks dependents. Without a deploy setting it also closes the card and schedules worktree cleanup. Cleanup waits for any active worker to finish. Fleet skips removal if it cannot verify the worktree belongs to the project, and records removal failures on the card.

With a [project deploy setting](docs/deploy-watch.md), the merged card enters **Watching**. The conversation and worktree stay available, but no model runs while parked. The [deployment watch guide](docs/deploy-watch.md#when-fleet-checks) explains when Fleet checks the release and how to recover from timeouts or health alarms.

## Browser delegation

For browser tests or tasks that do not need your logins, ask the worker to run `browser-use`. By default, Fleet starts a disposable headless Chrome on the worker machine. Parallel cards get separate profiles, and Fleet clears each profile when its worker run ends. Worker machines need Python 3.8 or later and either `browser-use` on PATH or `uvx`, which runs Fleet's pinned version. Install Chrome or Chromium on worker machines that run isolated sessions.

For persistent sign-in or captain handoff, ask First Mate to opt in with `--shared-browser` on `fleet card create --dispatch`, `fleet card dispatch`, or `fleet card return`. This delegates the whole selected profile, not just one site. Opt in again on later manual dispatches or returns that need the shared session.

A project pinned to an SSH machine has its own persistent Chrome on that machine. The profile belongs to that machine and project. A new lease starts with fresh tabs but retains that profile's site sessions. It never imports First Mate's cookies or falls back to First Mate's browser. Local workers keep using First Mate's profile. Unpinned SSH workers use it only on the configured Chrome host or a machine tagged `primary`; elsewhere they also get a machine-and-project profile. Pin the project to keep using the same machine.

The SSH host needs a Linux systemd user session, `xvfb-run`, desktop Google Chrome and `uv` for takeover. Fleet stores each profile under the machine's Fleet home in `browser/fleet-chrome-<id>` and runs a corresponding user service. If `google-chrome` on the login PATH forces headless mode, provide a headed launcher at `browser/google-chrome` under that Fleet home instead. A worker waiting on a Browser request keeps its live tabs and Chrome process, including through a Fleet restart.

Multiple shared workers can run concurrently. A worker's first `browser-use` command acquires a lease in the live Chrome profile. Workers start by opening their own pages, not by attaching to tabs already open in Fleet. Each tab a worker opens explicitly through `browser-use` gets a separate window so Chrome cannot put it in another worker's active window. Fleet scopes CDP discovery and control to that worker's targets. Cookies and site storage are shared within each profile, so coordinate account switches, sign-outs and conflicting work on the same site. First Mate can drive only when no worker leases are active. Shared workers get a busy error while First Mate drives or has a pending Browser request. Local and SSH workers use a per-driver CDP capability; SSH workers reach the proxy over a loopback reverse forward. This is not an OS sandbox; only run trusted workers on Fleet machines.

Within each profile, Fleet leases tabs by target but opens them in separate windows. Leasing tabs alone in one window would leave workers competing for that window's active tab. Separate windows avoid that contention, though Chrome still has one foreground window. [Browser-use](https://github.com/browser-use/browser-use) tracks tab claims inside its own daemon, which does not coordinate across Fleet workers on different machines. [Playwright browser contexts](https://playwright.dev/docs/browser-contexts) isolate sessions; in a Chrome/Xvfb check, a fresh CDP browser context could read neither the existing profile’s test cookie nor its local storage. Copying a profile or seeding a context with [Playwright storage state](https://playwright.dev/docs/auth) starts from a snapshot, which can go stale as SSO credentials refresh and does not write session changes back to the live profile. Separate windows keep CDP actions scoped while sharing current site state, like opening another window yourself.

The Fleet Browser page is a trusted-machine control surface: its existing Fleet page origin boundary covers state, streaming, takeover and input. It is not a separate per-captain or per-worker authentication boundary.

First Mate and workers using the shared browser can request help with a sign-in or other manual step. Fleet automatically posts the **Browser** card in the captain's Inbox and inline in First Mate chat. Its read-only live preview follows the requesting driver, and asking for help leaves automation in control. Only one request can be open at a time. While a worker's request is pending, other shared workers can keep driving until takeover, but another request returns HTTP 409. If you help in chat instead, First Mate can close the request with `fleet card close <cardId> --result "Resolved in chat"`. The same worker keeps its lease and receives the close result, whether it is still finishing its turn or already waiting. Canceling a pending request instead puts a running or waiting worker card on hold for review and releases its browser lease.

Choose **Take over browser** on the card in chat or Inbox to open the live Browser view with control. The card stops showing the preview once you take over. Finish the step, leave the intended tab visible and select **Done (hand back)**. Fleet verifies that tab before waking First Mate or the requesting worker. Workers can resume on a captain-selected tab, but not on a tab belonging to a different worker. After takeover, `fleet card close` cannot substitute for handback. You can also tell First Mate in chat to take Chrome back. First Mate can run `fleet browser reclaim` to finish the handoff or release a stale takeover, even without a pending card. Canceling the Browser card releases control but holds the requesting worker for review instead of resuming it.

Taking over from the card, or choosing **Take control** in Browser when there is no pending request, pauses First Mate and all shared workers and switches from the active page preview to Chrome's private Xvfb display over SSH, including the toolbar and native dialogs. Workers using isolated browsers are unaffected. **Take control** leaves Chrome’s foreground window alone; only a worker’s **Take over browser** request attempts to bring that worker’s tab forward. If Fleet cannot verify focus, the live display still opens and tells you to check the window. The Linux Chrome host needs `uv` for the display helper. A worker’s handoff does not wait for commands in other workers’ windows. After handback, each worker can resume once its own commands settle. If handback reports that commands are still settling, dismiss any open dialog and retry **Done (hand back)**. On a phone, taking control resizes only the foreground Chrome window to 500 × 900 pixels. The crop keeps foreground dialogs and popups visible. Use the viewport button to switch between phone and desktop. Select **Zoom in**, then drag to pan. **Esc** and **Done (hand back)** stay outside the browser image. Fleet restores the resized window on handback.

If Chrome disconnects during a command, Fleet keeps automation blocked even after reconnecting. Use **Take over browser** on the pending card, or **Take control** if there is no pending request, then choose **Restart browser**. Fleet verifies that the original Chrome instance has stopped before accepting handback.

All leases survive a captain takeover. When a worker finishes or stops, Fleet releases just that lease after cleaning up tabs it attributed to the worker. A tab handed back to a worker that Fleet did not attribute to that worker (for example, a tab you opened during takeover) is not closed automatically when the lease ends. For page-opened popups, Fleet tracks only those with a known worker opener during automation. Ambiguous popups stay open.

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
- Checks run as the selected host user (`--machine ID`, default local), in its home with a clean environment. Use trusted predicates without credentials. Exit 1 means not ready; other errors back off. With `--mode changed`, the first successful stdout sets a baseline, and ref-only outputs containing commits already recorded by Fleet `merge.landed` events are suppressed as `self-merge` instead of waking First Mate. The default timeout is 30000 ms; override with `--timeout-ms`. Remote checks require Perl.
- Events replay from a persisted cursor: `card.done`, `card.canceled`, `card.closed` (either), `card.held`, `card.failed`, and `merge.landed` (a merged worker report). Filter on exact `project=`, `holder=`, and `mate=` values.
- Open **Routines** in the sidebar to inspect watches. A **One time** (`at:`) routine is hidden once it fires, expires, or reaches its scheduled time, even if it is paused. Hiding it does not delete it. Use `fleet trigger show <id>` for recent results, and `pause`, `resume`, or `rm` to manage your watches. Paused event triggers skip events received while paused.

## Discord bridge

Configure the bridge in **Settings > Discord**. Create a bot in the Discord Developer Portal with **Message Content Intent** enabled, paste its token (saved write-only in Fleet's secret store and scrubbed from agent output), invite the bot to your servers, and enter your **Captain Discord User ID**. Access is strictly captain-only: Fleet ignores messages and interactions from all other Discord users everywhere.

- **Chat and voice**: Direct Messages always trigger First Mate. Server channels default to `@mention` or reply, with per-channel overrides for `always`, `mention`, or `off` and a configurable channel context window (0-100 recent messages). Native Discord voice memos and audio attachments are transcribed through Fleet's configured voice pipeline (`Settings > Voice`).
- **Presence**: First Mate controls its own Discord presence with no mechanical status reactions. It can reply normally, react with an emoji via `fleet discord react <channel_id> <message_id> <emoji>`, read earlier messages via `fleet discord history <channel_id> [--limit N]`, inspect state via `fleet discord status` and `fleet discord channels`, or call `yield()` to stay silent.
- **Inbox cards and sync**: Mirror captain-held Inbox decision cards to **Captain DM**, a **Dedicated channel**, or **Off**. Mirrored cards support interactive buttons, selects, reply modals, reply-to-message answers, and snooze, with an **Open in Fleet** link for videos, screenshots, write-only secrets, and browser takeover. Proactive First Mate updates mirror to the configured Inbox channel (or Captain DM) without mirroring routine Web UI chat turns.

## Architecture

See [`SPEC.md`](SPEC.md) for the full Jarvis Core architecture spec.

- **Harness & OptChat (`src/harness/`)**: `pi-durable` SQLite conversations with role-scoped Pi tools (`read`, `write`, `edit`, `bash`, `codemode`, `web_fetch`), real LLM-folded OptChat binary-tree memory (`zoom`/`date` for First Mate and interactive session forks, unbounded read-only `captain_zoom`/`captain_date` with `captainMsgId` anchors for workers and Dreamer), and resumable worker runtime.
- **AXI (`src/axi/`)**: Token-efficient TOON Agent eXperience Interfaces (`fleet` for Mates/operators, read-only `fleet` inspection for interactive forks, scoped `fleet-worker` for Workers, read-only `fleet-dreamer` for Proactive Dreamer) enforced server-side with per-role capability tokens.
- **Board (`src/board/`)**: SQLite WAL Card store with Initiatives, branch chaining (`branch_from`), dependency gates, silent captain deferral (`Not now`), and real-time SSE `EventBus`.
- **Router & System One (`src/router/`, `src/decisions/`)**: Multi-account failover pool (Anthropic, OpenAI Codex, OpenCode, xAI, TypeSafe, Google Vertex) with sticky cache routing, Jev full-context wake screening (with OpenCode Google/OpenAI and routed LLM fallbacks), stale-held-card resurfacing, and repeat-decision bounce screening.
- **Worktrees, SSH Placement & Secrets (`src/runner/`, `src/security/`)**: Local and SSH multi-machine worker placement with host-pinned worktree resume, host-side startup scripts with write-only secret injection, and multi-layer secret redaction (plain, base64, URL-encoded, common provider patterns).
- **Memory & Dreaming (`src/memory/`)**: Global `memory_summary.md` + `MEMORY.md` handbooks, immediate captain remember/forget overrides, and First Mate read-only proactive Dreamer checkpoints (14-day rolling).
- **Browser (`src/browser/`)**: First Mate uses a persistent signed-in Chrome through a CDP proxy. See [Browser delegation](#browser-delegation) for worker sessions and captain takeover.
- **Discord (`src/discord/`)**: Captain-only Discord Gateway bridge, OpenUI-to-Discord card mirror, and SQLite state store. See [Discord bridge](#discord-bridge).
- **Web App (`web/`)**: Three-pane Linear/ChatGPT React 19 + Tailwind v4 UI with one [Open Intelligent UI](docs/openui.md) renderer for streamed mate chat, embedded cards, and Inbox reviews with persistent `ui_state`, `Cmd+K` palette, dark/light themes, and mobile slide-over drawer.

## End-to-End Verification

The suite requires Chrome or Chromium. On macOS, run `bunx playwright install webkit` for the chat scroll regression, which runs both engines by default. On Linux, the regression defaults to Chromium. To opt in to WebKit on Linux, run `bunx playwright install --with-deps webkit`, then `bun e2e/chat-scroll.ts --webkit` after building the web bundle.

```bash
bun run e2e        # runs fixture models and browser checks
bun run e2e:shots  # regenerate the demo screenshots in e2e/screenshots/
bun run e2e:browser # live takeover check on p620 with SSH to maverick
bun e2e/crew-browser.ts # live local + SSH worker browser check (build:web first)
FLEET_E2E_SSH_TARGET=worker bun e2e/project-browser.ts # live pinned SSH handoff, Fleet restart and project isolation (build:web first)
bun run e2e:live   # opt in to real model accounts and local discovery
```

The suite builds the web bundle once, then runs fixture scripts across three lanes, with a fresh temporary home and Git config for each script. In live mode, the aggregate check runs after the fixture scripts succeed and uses your normal environment.

The suite exercises the HTTP/SSE server, SQLite durable harness, real OptChat folding and `captain_zoom`, Jev wake screening and stale-card resurfacing, Git worktrees and SSH placement with host-pinned resume, `ready-to-merge` mate-authorized landing, secret scrubbing, QuickJS codemode, AXI shims, and the React web UI in real Chrome.

The worker browser check runs both browser modes locally and over SSH. It needs `browser-use` on the local PATH for its First Mate steps. Set `FLEET_E2E_SSH_TARGET` to a host you control to run both shared Chrome and the SSH worker there. Without an override, both run on `p620`, except when the check itself runs on `p620`: Chrome stays there and the SSH worker runs on `maverick` to avoid conflicting loopback forwards.

`bun run e2e:live --shots` also writes to `e2e/screenshots/`; live captures can include personal setup details and should not be committed.

## License

Fleet v4 is licensed under the [MIT License](LICENSE).
