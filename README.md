# Fleet v4

Local parallel agent factory and personal First Mate built on `pi-durable` (standard Pi coding tools + durable `codemode`), OptChat, multi-account model routing, System One (Jev) bounded decisions, OS-level worker sandboxing, write-only secrets, and a Linear/ChatGPT-inspired React Web App.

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

## Architecture

- **Harness (`src/harness/`)**: `pi-durable` SQLite conversations with role-scoped Pi tools (`read`, `write`, `edit`, `bash`, `codemode`, `web_fetch`, and Mate-only `zoom` for folded history) and resumable worker runtime.
- **AXI (`src/axi/`)**: Token-efficient TOON Agent eXperience Interfaces (`fleet` for Mates/operators, scoped `fleet-worker` for Workers, read-only `fleet-dreamer` for Proactive Dreamer) enforced server-side with per-role capability tokens.
- **Board (`src/board/`)**: SQLite WAL Card store with 1-level parent/child cards, branch chaining (`branch_from`), dependency gates, silent captain deferral (`Not now`), and real-time SSE `EventBus`.
- **Router & System One (`src/router/`, `src/decisions/`)**: Multi-account failover pool (Anthropic, OpenAI Codex, xAI, TypeSafe) with sticky cache routing, cross-family code review, and bounded Jev decisions with abstention vs failure separation and cheap-model fallback.
- **Sandbox, CoW Worktrees & Secrets (`src/runner/`, `src/security/`)**: APFS/reflink CoW worktree cloning, macOS Seatbelt / Linux `bwrap` write-blacklist sandbox, `git`/`gh` merge guardrails, host-side startup scripts with write-only secret injection, and multi-layer secret redaction (plain, base64, URL-encoded, common provider patterns).
- **Internal Verification & Landing (`src/runner/verify.ts`)**: Rigor-gated verification (`quick`, `standard`, `careful`), independent head-bound cross-model review with live proof, per-repo merge policy (`auto`, `ask_on_breaking`, `ask_always`), and serialized per-repo landing lock with rebase-and-reverify.
- **Memory & Dreaming (`src/memory/`)**: Global and per-Lane `memory_summary.md` + `MEMORY.md` handbooks, immediate captain remember/forget overrides, and First Mate read-only proactive Dreamer checkpoints (14-day rolling).
- **Web App (`web/`)**: Three-pane Linear/ChatGPT React 19 + Tailwind v4 UI with inline + Inbox dual-view Decision Cards, declarative + sandboxed-HTML Generative UI with persistent `ui_state`, `Cmd+K` palette, dark/light themes, and mobile slide-over drawer.

## End-to-End Verification

```bash
bun run e2e        # fast deterministic E2E (~1s, faux pi-ai providers + real Chrome CDP)
bun run e2e:shots  # fast E2E + PNG visual evidence screenshots in e2e/screenshots/
bun run e2e:live   # full live-LLM E2E (real Anthropic/Codex/Jev APIs + SSH + screenshots)
```

Exercises real HTTP/SSE server, real SQLite durable harness, real Git worktrees, real OS sandbox (`sandbox-exec` / `bwrap`), real secret scrubbing, real QuickJS codemode, real AXI shims, and real headless Chrome over CDP.
