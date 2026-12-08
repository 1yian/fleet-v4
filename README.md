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

## Bundled skills

Fleet ships its skills in `prompts/skills`. Each skill directory has a `SKILL.md` with a matching `name` and a one-line `description`. Optional `roles` restrict visibility to a subset of `firstmate`, `lane`, `worker`, and `reviewer`. The bundled `principles` skill is available to all four roles. Mates and workers can run `fleet skill principles [file]`; reviewers read the path listed in their prompt. SSH hosts use rsync to make the bundled files available to worker and reviewer tools.

## Run host checks and attach evidence

In Settings > Projects, add an exact command under Automatic host checks to let Fleet run it when a builder reports it blocked. For example, allow `bun run e2e` for Fleet or `cleo-cli golden rebuild --full` for Cleo. Each command can specify a machine and timeout (default: the card machine and 60 minutes). Nothing is allow-listed by default. Commands run outside the sandbox with project secrets: only list commands you trust to run at a builder's head.

Each host uses its heavy-command slots. Jobs seed configured copy-on-write paths into a fresh detached checkout, preferring the card worktree when it is on the check machine. After project startup, if a checkout with `package.json` still lacks `node_modules`, Fleet installs dependencies using the lockfile (or `npm install` without one) before running the command. Use the startup script for other project-specific setup. When targeting another machine, that machine must be able to clone the worktree from the project machine over SSH. Fleet reconnects to the job after restart and attaches the scrubbed log, exit code, duration, and verdict to the card. On failure, First Mate receives the log tail and the builder gets the card back.

For a command not on the list, a mate or the captain can run it at the card's committed HEAD and attach the result:

```bash
fleet evidence c-42 --summary "Opened the settings page; saved the change and confirmed it persisted." \
  --command 'bun run e2e' --result pass --host maverick --file /tmp/e2e.log --kind live-proof
fleet merge c-42
```

Workers can report an unrun check with `--checks 'bun run e2e=blocked'` (also `not-run` or `not-runnable-in-sandbox`). The merge gate waits for the runner or a matching manual result. For a failed or unrun worker check, the latest explicit host result (`--result pass` or `--result fail`) for the exact same `--command` and commit takes precedence. Both results stay in the card history. Older attachments without a typed result remain proof but must be reattached with `--result` to override a check.

`live-proof` is the default kind; `checks` and `screenshots` are recorded but do not satisfy the live-proof step. The reviewer still decides whether the submitted proof covers the behavior. Fleet shows the author, host, exact commit, and attachments in the card timeline and in `fleet card <id> --full`.

`--file` can be repeated up to four times for UTF-8 text, PNG, or JPEG (8 MiB per input). Use absolute paths on the Fleet daemon machine; transfer remote artifacts first. `--host` labels where you ran the proof; it does not select a file source. Fleet scrubs known secrets from text and removes image metadata. Redact anything sensitive visible in a screenshot before attaching it.

## Merge queue

Fleet queues approved card commits in approval order per project. Inspect the order with `fleet queue [project]` or in the project view. If the base advances, Fleet rebases the verified card branch in its worktree and runs the repo’s optional `fastChecks` (an array of shell commands; none by default). An identical patch keeps its approval and lands without a worker turn. A changed patch gets a delta review and goes through the merge policy again. Conflicts and failing checks restore the original card HEAD and release the queue slot; the worker gets the details and can rejoin after fixing the branch. Other builder turns have at most a two-minute grace; known new work (such as review fixes, a changed patch or a request for live proof) yields immediately. A yielded entry is pending, not eligible to land. It keeps its approval order and returns only after the builder hands off and the usual gates pass. A different project can land independently. Queue order and approved commits survive a daemon restart.

Fleet checks origin once per minute, before provisioning a worker, and before verifying a new landing candidate. If origin contains new commits, Fleet queues the observed tip behind existing entries. A new worker branches from the current project base (or its explicitly requested parent), not from the fetched tip; it rebases at landing if needed.

Only the queue integrates upstream: it fast-forwards the base when possible and creates a two-parent merge commit for clean divergence. It never forces a checkout or rewrites history. Unrelated working-tree changes need not block integration. If integration conflicts or the checkout cannot be updated safely, the item blocks, sync status shows a STUCK setup issue with the commits involved, and Fleet wakes the first mate once. Reconcile the conflict or checkout, then retry the item in the project view. Mates can use `fleet queue <up|down|yield> <project> <id>` on their cards; First Mate can manage any entry. Yield sends a builder to pending or moves a ready entry to the back of the active queue. The captain has the same controls plus remove and upstream retry in the project view using the operator token. Fleet does not reorder an active landing.

### Per-project delivery

Existing projects use **direct** delivery. To use GitHub pull requests instead, choose **GitHub PR** in Settings → Projects, or request the change with `fleet setup update-repo --id app --delivery pr --merge-method squash`. The merge method can also be `merge` or `rebase`. Authenticate `gh` and configure Git push access to the project's origin **on its worker machine**. Waiting PRs release their merge-queue slot. Fleet alerts First Mate if CI stays pending for 30 minutes by default; set the PR CI timeout in project settings or `prCiTimeoutMs` in `fleet.yaml`.

Fleet pushes the verified card branch after independent review (and live proof at careful rigor). The PR contains the task and evidence, not Fleet's private review. Fleet waits up to two minutes for checks to register on each newly published head before treating an empty check list as no CI. It returns failures to the worker for up to two fix rounds, and holds closed PRs or exhausted fixes to the mate. The normal project approval policy still applies. The queue merges the approved head through GitHub without overriding branch protection, deletes the remote worker branch, and queues the origin update. PR projects only fast-forward the managed base; they do not publish it.

Direct landings stay local by default; enabling **Publish landings** for the project makes the queue push the base to origin after a card lands, without force. A rejected push leaves the local landing intact and hands the card back to its mate.

## Triggers

Mates can leave one-shot watches or repeating automations on the board, without keeping a turn alive. For example:

```sh
fleet trigger add --when 'check:cd ~/code/my-app && git rev-parse --verify HEAD >/dev/null && status=$(git status --porcelain) && test -z "$status"' --every 1m --until 24h --note 'Demo app is committed and clean'
fleet trigger add --when 'cron:0 9 * * 1-5' --timezone America/New_York --note 'Morning review' --repeat
fleet trigger add --when 'event:card.done project=my-app' --do dispatch --project my-app --body 'Review {{event.card.id}}' --note 'Follow up on completion'
fleet trigger ls
fleet trigger show t-12345678
```

- Schedules accept `at:`, `every:`, and `cron:` (UTC unless specified). Missed timer intervals coalesce; events replay from a persisted board cursor. Use `--repeat`, `--max-fires N`, and/or `--until 24h` to bound lifetime.
- Checks run as the host user, in its home with only HOME and a standard PATH, **not** inside a worker sandbox. Use trusted read-only predicates; do not embed credentials. Exit 1 means not ready; errors back off. `--mode changed` establishes a successful stdout baseline before waking on a change. `--machine ID` selects a configured host (remote checks require Perl); `--timeout-ms` defaults to 30000. Three checks can run concurrently. No project secret environment is injected.
- Events include `card.done`, `card.canceled`, `card.closed` (either), `card.held`, `card.failed`, and `merge.landed`; append exact `project=`, `holder=`, or `mate=` filters. Dispatch and ask create Keep/Pause notices for the owning mate; the trigger is already active.
- Existing stale reminders retain their escalation history. `--link c-25,c-29` suppresses chases for those cards while an active trigger awaits its **first** fire. Pausing, removing, expiring or completing the wait restores normal chase eligibility.
- Use `fleet trigger pause|resume|rm <id>` for owned triggers. The sidebar exposes owner-grouped triggers, edits and fire logs. Captain mutations require the operator token from Fleet home's `secrets/axi.token`. The UI holds it in memory only. Workers have no trigger AXI commands.

## Architecture

- **Harness (`src/harness/`)**: `pi-durable` SQLite conversations with role-scoped Pi tools (`read`, `write`, `edit`, `bash`, `codemode`, `web_fetch`, and Mate-only `zoom` for folded history) and resumable worker runtime.
- **AXI (`src/axi/`)**: Token-efficient TOON Agent eXperience Interfaces (`fleet` for Mates/operators, scoped `fleet-worker` for Workers, read-only `fleet-dreamer` for Proactive Dreamer) enforced server-side with per-role capability tokens.
- **Board (`src/board/`)**: SQLite WAL Card store with 1-level parent/child cards, branch chaining (`branch_from`), dependency gates, silent captain deferral (`Not now`), and real-time SSE `EventBus`.
- **Router & System One (`src/router/`, `src/decisions/`)**: Multi-account failover pool (Anthropic, OpenAI Codex, xAI, TypeSafe) with sticky cache routing, cross-family code review, and bounded Jev decisions with abstention vs failure separation and cheap-model fallback.
- **Sandbox, CoW Worktrees & Secrets (`src/runner/`, `src/security/`)**: APFS/reflink CoW worktree cloning, macOS Seatbelt / Linux `bwrap` write-blacklist sandbox, host-side startup scripts with write-only secret injection, and multi-layer secret redaction (plain, base64, URL-encoded, common provider patterns).
- **Internal Verification & Landing (`src/runner/verify.ts`)**: Rigor-gated verification (`quick`, `standard`, `careful`), independent head-bound cross-model review with live proof, per-repo merge policy (`auto`, `ask_on_breaking`, `ask_always`), and serialized per-repo landing lock with rebase-and-reverify.
- **Memory & Dreaming (`src/memory/`)**: Global and per-Lane `memory_summary.md` + `MEMORY.md` handbooks, immediate captain remember/forget overrides, and First Mate read-only proactive Dreamer checkpoints (14-day rolling).
- **Web App (`web/`)**: Three-pane Linear/ChatGPT React 19 + Tailwind v4 UI with inline + Inbox dual-view Decision Cards, declarative + sandboxed-HTML Generative UI with persistent `ui_state`, `Cmd+K` palette, dark/light themes, and mobile slide-over drawer.

Fleet's merge gate is the normal landing path for reviews and queued merges. Fleet does not block direct `git` or `gh` commands; repository permissions and branch protections still apply. On previously bootstrapped SSH hosts, rerun Fleet bootstrap to remove the old wrappers.

## End-to-End Verification

```bash
bun run e2e        # builds the web bundle; fixture models, SSH aliases, tailnet peers, and real Chrome
bun run e2e:shots  # regenerate the demo screenshots in e2e/screenshots/
bun run e2e:live   # opt in to real model accounts and local discovery
```

The suite exercises the HTTP/SSE server, SQLite durable harness, Git worktrees, OS worker sandbox (`sandbox-exec` / `bwrap`), secret scrubbing, QuickJS codemode, and AXI shims. For trusted local fixtures on a system that cannot start nested sandboxes, pass `--no-sandbox` to the fast suite to disable sandboxing for its workers and Chrome only.

Run the full suite from a host shell: the independent reviewer still requires its OS sandbox. Fast fixtures use an isolated HOME and resolve Chrome before switching to it. On Linux the fixture repositories must be outside `/tmp`, which bubblewrap replaces with a private mount. `bun pm untrusted` may list `protobufjs`: its postinstall checks dependency version ranges, not browser binaries or native build artifacts. It is not required for E2E.

New worktrees provisioned by the local Linux bubblewrap runner use a per-card reftable repository in `workspaces/.git-stores/<card>`. This requires Git with `git clone --ref-format=reftable`. The worker can write its own ref tables, objects, index and HEAD, but not either repository's config, hooks or worktree registry. Unlike granting write access to the managed `.git`, this permits Git's atomic ref transactions without exposing sibling branches. Objects from the managed clone are borrowed read-only. Branch names are a snapshot; use the landing target SHA when rebasing onto an advanced base. At verification Fleet fetches the verified commit and compare-and-swaps only `refs/heads/fleet/<card>` in the managed repository. Private scratch branches are never published. Existing linked checkouts are not converted in place; finish them or provision a fresh card for the new layout. The SSH execution path and macOS worktrees are unchanged.

Run `bun e2e/sandbox-git.ts` directly on a worker host (not inside a Fleet worker) to check Git operations and read-only paths against the local OS worker profile. It uses disposable Git repositories, does not start Fleet, and accepts an optional scratch parent directory (outside `/tmp` on Linux).

To probe an SSH host in live mode, set `FLEET_E2E_SSH_TARGET` to a target you control. `bun run e2e:live --shots` saves images to a temporary directory; live captures can include personal setup details and should not be committed.

For a worker browser smoke test, run `bun e2e/worker-browser-proof.ts` **from a host shell** in a disposable Fleet worktree on macOS or Linux (requires Chrome/Chromium and the local OS sandbox tool). The script launches its child through `createWorkerExecutionEnv`, tests a synthetic credential canary, serves a loopback page and captures `artifacts/worker-browser-<platform>.png`. It does not contact a Fleet server. The production profiles isolate files, not the network: SPEC.md explicitly allows non-loopback connections. This proof does not claim outbound network isolation.

## License

Fleet v4 is licensed under the [MIT License](LICENSE).
