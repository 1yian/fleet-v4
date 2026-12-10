# Model routing

Open **Settings -> Models**. Model chains are grouped into three sections:

- **First Mate**: orchestrator chain used by First Mate and lanes (a lane with its own tier continues to use that tier).
- **Crew**: worker tiers (`quick`, `default` / Standard, `deep`, and `visual`). Jev chooses a worker tier directly using each tier's description shown in Settings, falling back to `default` (Standard) when abstaining or unsure. When Jev is unavailable, off, or errors, the existing fallback order applies.
- **Background**: consolidated chain used for compaction, dreaming and memory, initiative grouping, thread titles, and fallback decisions. The **Fast classifier (Jev)** toggle sits alongside Background and answers decisions first when enabled and available.

Choose **Edit** on any tier card to change its chain. Use **Add model** to search connected models or filter by provider, adjust reasoning effort and account pinning with the controls on each step, and reorder models by dragging or using the keyboard arrow keys on the handle (or the move buttons). Automatic account selection respects grouped accounts, preferences and availability; pinning selects only the named account for that entry. If a chain with a pin has no eligible entry, Fleet does not silently substitute an arbitrary model. Unpinned chains retain Fleet's emergency fallback to an available model.

Choose **Save chain** to apply the override. Changes take effect at the next selection, not mid-generation. Only `fleet.yaml` is updated. **Reset to default** removes the Fleet chain override, revealing the shared Pi `tiers.json` chain or Fleet's built-in chain (`visual` does not inherit from Pi `tiers.json` and always falls back to Fleet's built-in chain; `background` inherits `compact` from Pi `tiers.json` when present). If `fleet.yaml` still contains legacy overrides for `compact`, `dreaming`, `decisions`, `initiatives`, or `titles`, Fleet migrates them automatically into `background` on startup.

The page refreshes health every 15 seconds. Usage is in-memory: recorded completions and the most recent recorded use since daemon startup, not provider billing totals. Mates can inspect the same routing and health using `fleet models`; AXI has no routing mutation command. The card view shows the worker tier once the builder is assigned.
