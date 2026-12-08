# Streaming and input benchmark

Use a disposable Fleet home under `$TMPDIR` containing the copied board and chat history. The harness binds to loopback and disables the scheduler. Do not point it at a live home. Build the web bundle for each revision before measuring.

In the original benchmark environment, native headless Chrome produced 100+ ms frame intervals even on an empty page. To run with a calibrated renderer, use a Linux headless Playwright server on the same machine. Match the image tag to the installed Playwright package. No board or home is mounted in the container:

```sh
version=$(bun -p 'require("playwright-core/package.json").version')
cid=$(docker run -d --rm -p 127.0.0.1::3000 \
  -v "$PWD/node_modules/playwright-core:/opt/pw:ro" \
  "mcr.microsoft.com/playwright:v${version}-noble" \
  node /opt/pw/cli.js run-server --port 3000 --host 0.0.0.0)
export PERF_BROWSER_WS="ws://$(docker port "$cid" 3000/tcp)/"
bun run build:web
HOME="$fixture" FLEET_HOME="$fixture" bun e2e/perf-ui.ts --control
docker stop "$cid"
```

`--control` checks a blank document with a focused textarea after sampling the app. `--baseline` records the same workload without enforcing the application budgets. For the comparison below the current harness ran against each revision's own production bundle and server, on the same fixture and renderer (Playwright 1.65.2). Single runs; small differences within a frame are not meaningful.

The measured stream keeps the activity drawer expanded while typing across 90 deltas. Each snapshot includes growing thinking and answer text, two running tool rows, a running Fleet command chip, and completed Markdown blocks (heading, list and fenced code). All three revisions used this workload.

| Metric | Original (`4069ad2`) | c-46 (`290f151`) | c-50 |
|---|---:|---:|---:|
| Blank control frame p95 (ms) | 16.8 | 16.7 | 16.8 |
| Transcript ready (ms) | 1058.6 | 372.5 | 376.7 |
| Idle frame p95 (ms) | 16.7 | 16.7 | 16.7 |
| Streaming frame p95 (ms) | 133.3 | 16.8 | 16.7 |
| Input-to-rAF p95 (ms) | 133.1 | 14.9 | 15.2 |
| Frames sampled | 64 | 98 | 96 |
| Commits (stream + typing) | 45 | 122 | 103 |
| DOM nodes | 12784 | 1030 | 1029 |
| Commits after card event | 4 | 5 | 2 |
| Bootstrap refetches after card event | 1 | 0 | 0 |
| JS heap (MB) | 338.17 | 17.63 | 23.16 |

Commits are counts over the workload, not costs per commit. More deltas reach the screen when frames are not stalled. In the final trace, between the first and last of the 23 input events, the longest animation-frame callback was 2.09 ms and the longest layout was 0.73 ms. The growing tail does not reparse Markdown; completed blocks retain memoized Markdown rendering. Pinned scrolling follows content resize rather than reading layout per delta, and draft updates stay inside the composer. The per-card worker trace EventSource is deferred: subscribing opens a server-side trace watcher scoped to that card, unlike the board event feed.

## c-68 rebase verification

Production build rebased onto local `main` at `1eee8ce`, measured with another disposable copy of the same board and firstmate chat history, Playwright 1.65.2 on the same benchmark machine, and the same expanded workload (`--control`, budgets enforced):

| Metric | c-68 |
|---|---:|
| Blank control frame p95 (ms) | 16.7 |
| Transcript ready (ms) | 344.7 |
| Idle frame p95 (ms) | 16.8 |
| Streaming frame p95 (ms) | 16.8 |
| Input-to-rAF p95 (ms) | 18.3 |
| Frames sampled | 95 |
| Commits (stream + typing) | 102 |
| DOM nodes | 1018 |
| Commits after card event | 3 |
| Bootstrap refetches after card event | 0 |
| JS heap (MB) | 23.16 |

Across the 23 input events, the longest animation-frame callback was 1.36 ms and the longest layout was 0.43 ms. This is a single passing run on the final base; an earlier run before the charter/sidebar landings missed the streaming-frame budget (33.3 ms p95).
