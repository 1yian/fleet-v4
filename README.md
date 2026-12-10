# Fleet v4

Local and multi-machine autonomous agent factory and personal First Mate built on `pi-durable` (standard Pi coding tools + durable `codemode`), real LLM-folded OptChat memory (`zoom`/`date` and read-only `captain_zoom`), multi-account model routing, System One (Jev) full-context wake screening and decisions, worker-owned delivery with per-project SQLite merge locks, write-only secrets, and a Linear/ChatGPT-inspired React Web App.

## Quick Start

```bash
bun install
bun run build:web
bun run dev        # starts Fleet server + Web App at http://127.0.0.1:4100
```

## CLI Commands

```bash
bun run src/cli.ts up [--port 4100] [--host 127.0.0.1]
bun run src/cli.ts doctor
bun run src/cli.ts status
bun run src/cli.ts lock --slots 2 -- <heavy command>
```

## Bundled skills

Fleet ships its skills in `prompts/skills`. Each skill directory has a `SKILL.md` with a matching `name` and a one-line `description`. Optional `roles` restrict visibility to a subset of `firstmate`, `lane`, and `worker`. The bundled `principles` skill is available to mates and workers, who can read it via `fleet skill principles [file]`. SSH hosts use rsync to make the bundled files available to remote worker tools.

## Worker-owned delivery and merge locks

Workers run in isolated Git worktrees (local or over SSH on remote machines) with copy-on-write dependency caches, project startup scripts, and write-only secrets scrubbed from all outputs. Workers own their delivery end to end - running builds, tests, browsers, `git`, `gh`, and review pipelines (such as `no-mistakes`) directly rather than through an OS sandbox or built-in merge/PR engine.

To coordinate concurrent landings on the same project, workers use the per-project SQLite merge lock:

```bash
fleet-worker lock acquire
fleet-worker lock status
fleet-worker lock release
```

Workers report progress and completion with `fleet-worker report --status <working|note|in-review|done|merged|blocked|needs-decision|failed|stopped>`. Reporting `in-review` marks the card **In review** while the worker continues; reporting `merged` closes the card, releases its lock, unblocks dependents, and cleans up the worktree.

## Architecture

See [`SPEC.md`](SPEC.md) for the full Jarvis Core architecture spec.

- **Harness & OptChat (`src/harness/`)**: `pi-durable` SQLite conversations with role-scoped Pi tools (`read`, `write`, `edit`, `bash`, `codemode`, `web_fetch`), real LLM-folded OptChat binary-tree memory (`zoom`/`date` for mates, unbounded read-only `captain_zoom`/`captain_date` with `captainMsgId` anchors for workers and lane mates), and resumable worker runtime.
- **AXI (`src/axi/`)**: Token-efficient TOON Agent eXperience Interfaces (`fleet` for Mates/operators, scoped `fleet-worker` for Workers, read-only `fleet-dreamer` for Proactive Dreamer) enforced server-side with per-role capability tokens and typed `StructuredAction` chips emitted directly on tool traces.
- **Board (`src/board/`)**: SQLite WAL Card store with Initiatives, branch chaining (`branch_from`), dependency gates, per-project merge locks, silent captain deferral (`Not now`), and real-time SSE `EventBus`.
- **Router & System One (`src/router/`, `src/decisions/`)**: Multi-account failover pool (Anthropic, OpenAI Codex, OpenCode, xAI, TypeSafe) with sticky cache routing, Jev full-context wake screening (with OpenCode Google/OpenAI and routed LLM fallbacks), stale-held-card resurfacing, and repeat-decision bounce screening.
- **Worktrees, SSH Placement & Secrets (`src/runner/`, `src/security/`)**: APFS/reflink CoW worktree cloning, local and SSH multi-machine worker placement/failover, host-side startup scripts with write-only secret injection, and multi-layer secret redaction (plain, base64, URL-encoded, common provider patterns).
- **Memory & Dreaming (`src/memory/`)**: Global and per-Lane `memory_summary.md` + `MEMORY.md` handbooks, immediate captain remember/forget overrides, and First Mate read-only proactive Dreamer checkpoints (14-day rolling).
- **Web App (`web/`)**: Three-pane Linear/ChatGPT React 19 + Tailwind v4 UI with inline + Inbox dual-view Decision Cards, declarative + sandboxed-HTML Generative UI with persistent `ui_state`, `Cmd+K` palette, dark/light themes, and mobile slide-over drawer.

## End-to-End Verification

```bash
bun run e2e        # builds the web bundle; runs fixture models, SSH aliases, tailnet peers, and real Chrome
bun run e2e:shots  # regenerate the demo screenshots in e2e/screenshots/
bun run e2e:live   # opt in to real model accounts and local discovery
```

The suite exercises the HTTP/SSE server, SQLite durable harness, real OptChat folding and `captain_zoom`, Jev wake screening and stale-card resurfacing, Git worktrees and SSH placement/failover, per-project merge locks, secret scrubbing, QuickJS codemode, AXI shims, and the React web UI in real Chrome.

To probe an SSH host in live mode, set `FLEET_E2E_SSH_TARGET` to a target you control. `bun run e2e:live --shots` saves images to a temporary directory; live captures can include personal setup details and should not be committed.

## License

Fleet v4 is licensed under the [MIT License](LICENSE).
