# Model routing

Open **Settings -> Models**. Model chains are grouped into four sections:

- **First Mate**: orchestrator chain used by First Mate and interactive session forks.
- **Crew**: worker tiers (`quick`, `default` / Standard, `deep`, and `visual`), including forked crewmates. Jev chooses a worker tier directly using each tier's description shown in Settings, falling back to `default` (Standard) when abstaining or unsure. When Jev is unavailable, off, or errors, the existing fallback order applies.
- **Code review**: `reviewer` tier used by `no-mistakes` before a PR opens through `ypi`/`pi-tiers` or the [Fleet ACP pilot](#fleet-acp-pilot). Unlike Fleet-owned tiers, saving edits `tiers.reviewer.chain` directly in Pi's `tiers.json` (atomically with a `.bak` backup), preserving every other key, tier, and rule (including `cnp`). It is separate from Fleet's own tier chains.
- **Background**: consolidated chain used for compaction, dreaming and memory, initiative grouping, card and fork titles, fork handback summaries, and fallback decisions. The **Fast classifier (Jev)** toggle sits alongside Background and answers decisions first when enabled and available.

Choose **Edit** on any tier card to change its chain. Use **Add model** to search connected models or filter by provider, adjust reasoning effort and account pinning with the controls on each step, and reorder models by dragging or using the keyboard arrow keys on the handle (or the move buttons). At startup, Fleet merges additional chat models from Pi's local catalog (`models.json` and `models-store.json` next to `piAuthPath`, read offline) into each built-in provider when their API and base URL match Fleet's native transport, keeping Fleet's built-in definitions intact. Automatic account selection respects grouped accounts, preferences and availability; pinning selects only the named account for that entry. If a chain with a pin has no eligible entry, Fleet does not silently substitute an arbitrary model. Unpinned Fleet chains retain Fleet's emergency fallback to an available model.

## Built-in routes

The first available step wins. Settings shows **Live** for the primary or **Failover** for a later step. These defaults do not replace saved preferences.

| Tier | First choice | Fallbacks in order |
| --- | --- | --- |
| First Mate | Claude Opus 5.6 low | GPT-6.3 Astra high, Gemini 4 Neon medium, GPT-6.2 Sol low |
| Quick | GPT-6.1 Terra high | Claude Haiku 5.5 xhigh, Qwen 3.8 Flash Next Coder high |
| Standard | GPT-6.3 Astra medium | Claude Sonnet 5.6 high |
| Deep and Visual | Claude Opus 5.6 high | GPT-6.3 Astra xhigh, Gemini 4 Neon high |
| Reviewer | Claude Sonnet 5.6 low | GPT-6.2 Sol low, Gemini 4 Neon low |
| Background | Claude Haiku 5.5 high | GPT-6.1 Terra high, Qwen 3.8 Flash Next Coder high, Claude Sonnet 5.6 medium, GPT-6.2 Sol medium |

On connected Anthropic accounts, Fleet supplies `claude-opus-5-6` and `claude-sonnet-5-6` even if Pi's local catalog predates them. Each uses the matching 5.5 model's transport, effort levels, limits and prices only when no native or compatible cached 5.6 entry exists. Both 5.5 models remain selectable for rollback. Other providers still need their own matching catalog entry and connected account. Missing steps are skipped. For example, Astra 6.3 needs a compatible local Pi entry, and the Qwen step is inactive without a Strata provider.

## Saving and resetting routes

Choose **Save chain** to apply the change. Changes take effect at the next selection, not mid-generation. Fleet-owned tiers update `fleet.yaml`, and **Reset to default** removes the Fleet override to reveal the inherited Pi `tiers.json` chain or Fleet's built-in chain (`visual` does not inherit from Pi `tiers.json` and always falls back to Fleet's built-in chain; `background` inherits `compact` from Pi `tiers.json` when present). The **Reviewer** tier updates Pi's `tiers.json` directly, and **Reset to default** restores the default reviewer chain (`claude/claude-sonnet-5-6:low`, `openai-codex/gpt-6.2-sol:low`, `google-vertex/gemini-4-neon:low`) in `tiers.json`. If `fleet.yaml` still contains legacy overrides for `compact`, `dreaming`, `decisions`, `initiatives`, or `titles`, Fleet migrates them automatically into `background` on startup.

Routing health refreshes every 15 seconds. The **Connected model accounts** list loads separately when you open Models. Usage is in-memory: recorded completions and the most recent recorded use since daemon startup, not provider billing totals. First Mate can inspect the same routing and health using `fleet models`; AXI has no routing mutation command.

## Fleet ACP pilot

Opt in per gate machine for `github.com/1yian/fleet-v4` only. The reviewer and fixer run isolated pi-durable conversations on the Fleet daemon. They use its live accounts, usage limits and `tiers.json` chains (`reviewer` and `nm-fixer`, respectively). Effort comes from each step, not the no-mistakes agent profile. An unavailable review chain fails the gate instead of using a crew model. File and shell tools run through `acpx` in the gate's environment. No OAuth tokens are copied into Pi or sent to workers.

1. On the Fleet daemon, check that `tiers.nm-fixer.chain` exists in the configured Pi tiers file. Add `reviewAcpHosts: [maverick, p620]` to `fleet.yaml`, substituting only enabled, trusted host IDs that should run the pilot. Apply this at Fleet startup. Fleet listens on a private `review/acp.sock` under its home and reverse-forwards the socket over SSH for listed remote hosts. These hosts must allow SSH stream-local forwarding. Processes running as the gate user can use these review tiers.
2. On each listed host, install `acpx@0.27.1` in a stable location on PATH, with Node and `nc -U` available to no-mistakes. Back up the existing `~/.no-mistakes/config.yaml`. Run `fleet review-acp install` there, setting `FLEET_HOME` to the host's configured Fleet home if nonstandard. This checks the socket, resolves `acpx_path` if missing, registers `acp:fleet` and sets just the two roles under `repository_overrides`. It checks the staged config with `no-mistakes doctor` before replacing the file. Existing conflicting role or agent settings require a manual merge.
3. Verify `no-mistakes doctor` and start a new review. Global roles, the primary agent and standalone Pi still use their own settings and credentials. ACP needs Fleet online and uses one-shot prompts with final text output, not native Pi fixer session reuse or its strict-output extension.

To roll back, restore the gate config backup (or remove the two role overrides and unused registry entry), then remove the hosts from `reviewAcpHosts` at the next Fleet startup.
