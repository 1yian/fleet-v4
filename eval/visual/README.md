# Visual reply evaluation — offline bundle

**Status:** protocol and render smoke, not a preference result. No inference, captain ballots or latency measurements have been fabricated. Maverick host discovery via `run.ts models` listed Anthropic, OpenAI Codex and xAI. Gemini is not configured and not evaluated. All three host accounts use shared, refreshable OAuth credentials. Run paid inference on the host: Fleet's provider store may write a refreshed credential outside the worker's worktree. Do not copy credentials into this bundle. Neither the runner nor the viewer starts or calls Fleet.

## First Mate: from the landed checkout (or this branch)

```bash
bun install --frozen-lockfile
D=$(mktemp -d "${TMPDIR:-/tmp}/fleet-visual.XXXXXX")
tar -xzf eval/visual/packet.tar.gz -C "$D"  # prepared schedule, frozen arms, ballots, smoke example
# Alternatively, for a fresh randomization, use `bun eval/visual/run.ts prepare "$D"` on an EMPTY directory instead.
# Optional offline proof, not a scored trial. Uses the installed Chromium, or set CHROME_PATH.
export CHROME_PATH='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
bun eval/visual/render.ts "$D" --smoke
bun eval/visual/run.ts models
# Use exact provider/model strings from that list. These were visible on maverick:
bun eval/visual/run.ts run "$D" anthropic/claude-fable-5
bun eval/visual/run.ts run "$D" openai-codex/gpt-5.6-luna
bun eval/visual/run.ts run "$D" xai/grok-4.3
bun eval/visual/render.ts "$D"
```

If the configured credential store is not the pi default, set `PI_AUTH_PATH` to its path before `models` and `run`. Either use the installed Chrome as above or `bunx playwright install chromium` and unset `CHROME_PATH`. Keep `$D` and the exact checkout between runs. Run providers sequentially (shared OAuth store). Each run pins its model ID, writes individual trial records and resumes missing trials. Provider-reported errors retain the provider’s `errorMessage` in the private record; rerun the same command after resolving the issue to replace those records. Timeouts remain terminal and are not retried. Do not silently substitute a version; create a new directory if a model changes. Budget: **360 trials** = 20 frozen cases × 3 arms × 3 providers × 2 repetitions; up to 4 completions × 1200 output tokens per trial, 90s per call. Review provider billing limits before running. No provider fallback. Replicates record natural sampling variance, not identical random seeds.

`prepare` materializes the frozen state, randomized schedule, packet-pinned prompts/guides and historical renderer source (no Git history needed), private decoding key, blinded groups and blank ballots. The private runner outputs include tool-validation errors, presentation timestamps per public part, stop reason, model, attempts and token count. There is no shell, write, decision or merge tool. `fleet_ui` is a simulated read-guide / submit-spec tool. It has the same shape and state in all arms: only the guide, validation, prompt and presentation differ. This isolates the choice of format, **not** full harness/tool latency. The first-public-output clock is at completion granularity; do not relabel it first *useful* evidence without locating that evidence. Record timeouts/limits as failures, not preference wins. The model sees fixed layout descriptions (not screenshots); the review screenshots illustrate that synthetic fixture only.

| arm | mate prompt and guide | surface |
|---|---|---|
| baseline | parent of c3fb109 | historical permissive top-level validator and original trailing renderer, last spec wins |
| prompt-only | c3fb109 | repaired guide, validated original catalog, last spec trails text |
| inline | frozen inline revision in packet | AXI-sized native catalog with fixture-checked IDs; ordered completed visuals |

## Blind review

Give raters **only `review/`** after all 360 trials have terminal records (no `status: error` awaiting retry). `synthetic-smoke/` is never scored. Open each group's UUIDs in `groups.json` in the provided random order; compare every pair in the group, including baseline vs prompt-only. HTML is keyboard-interactive offline; each id also has 390px and 1024px screenshots and a text-only transcript. For comparisons, look at the actual screenshot, not a count of widgets. Time how long it takes to find the decision. Tab through every available control and open the sample-values disclosure; verify focus, no clipping at 390px and no action beyond local exploration. Test reload for lost or repeated evidence. Record unsupported specs and missing or duplicated/misplaced parts even when a preference is clear.

Captain: in `ballots.json`, enter `ranking` as ordered **arrays** of IDs (same inner array = tie) and `reason` answering “which helps me decide, and why?” Separately, have an independent reviewer check each reply against `fixture.json` (share only that file, not `private/`). Mark grounded, fit, clarity without UI, redundant prose, decision lookup seconds, first useful part (1-based; null if none), duplicate/misplaced counts, replay loss, any approval side effect, keyboard and narrow-screen usability. Never treat selecting a recommendation as approval.

After locking ballots, join replies to `private/trials.json` by UUID. For each provider, arm and repetition report completed/attempted, invalid specs, controls with visuals, median decision lookup and first-useful latency (`presentedAtMs[index-1]`), then preference wins/losses/ties by case. Report both repeated outcomes and disagreement, not just pooled means. Stratify confirmations (#1, #2, #18) and comparison/explanation cases (#3–9, #11–17, #20). Gate: zero invented evidence, approval effects or replay losses; no visual on #2; no regression on simple controls; candidate preferred on ≥2/3 of non-tied comparison/explanation cases versus each comparator. Ties and missing data are not wins. No claim of uplift until scored. If prompt-only wins, recommend that rather than the richer surface.
