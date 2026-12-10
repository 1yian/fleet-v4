# Model routing

Open **Settings → Models**. Each situation shows the ordered chain, its source and the next eligible model. A lane with a custom tier continues to use its lane tier. The classifier uses TypeSafe first when enabled and configured; its chain is the text fallback.

For worker cards, Jev picks a tier directly: `quick` for small chores, `default` for typical changes, `deep` for complex engineering, or `visual` when the result depends on visual judgment. Settings shows the descriptions Jev uses. When Jev is unavailable or errors, Fleet tries the decisions fallback. An abstention (including a result below the confidence threshold) or failure to obtain a tier uses `default`.

Choose **Edit**, then add models from connected accounts. Drag entries or use the arrow buttons to change their priority. Automatic account selection respects grouped accounts, preferences and availability; a pin selects only the named account for that entry. If a chain with a pin has no eligible entry Fleet does not silently substitute an arbitrary model. Unpinned chains retain Fleet's emergency fallback to an available model.

Choose **Save chain** to apply the override. Changes take effect at the next selection, not mid-generation. Only `fleet.yaml` is updated. **Reset to default** removes the Fleet override, revealing the shared Pi chain or built-in chain (`visual` does not inherit from Pi's `tiers.json` and always falls back to Fleet's built-in chain). If not independently configured, `titles`, `decisions`, and `initiatives` inherit `quick`, and `dreaming` inherits `compact`.

The built-in Visual chain starts with Gemini 4 Neon on Google Vertex AI. See [Provider accounts](accounts.md) for Google Vertex AI credentials and connection status.

The page refreshes health every 15 seconds. Usage is in-memory: recorded completions and the most recent recorded use since daemon startup, not provider billing totals. Mates can inspect the same routing and health using `fleet models`; AXI has no routing mutation command. The card view shows the worker tier once the builder is assigned.
