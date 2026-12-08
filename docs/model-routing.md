# Model routing

Open **Settings → Models**. Each situation shows the ordered chain, its source and the next eligible model. A lane with a custom tier continues to use its lane tier. The reviewer preview has no builder; actual review assignment applies the family rule. The classifier uses TypeSafe first when enabled and configured; its chain is the text fallback.

Choose **Edit**, then add models from connected accounts. Drag entries or use the arrow buttons to change their priority. Automatic account selection respects grouped accounts, preferences and availability; a pin selects only the named account for that entry. If a chain with a pin has no eligible entry Fleet does not silently substitute an arbitrary model. Unpinned chains retain Fleet's emergency fallback to an available model.

Saving or resetting requires the captain operator token (`<fleetHome>/secrets/axi.token`) on the Fleet page. Changes take effect at the next selection, not mid-generation. Only `fleet.yaml` is updated. **Reset to default** removes the Fleet override, revealing the shared Pi chain or built-in chain. If not independently configured, `titles`, `decisions`, and `initiatives` inherit `quick`, and `dreaming` inherits `compact`.

The page refreshes health every 15 seconds. Usage is in-memory: recorded completions and the most recent recorded use since daemon startup, not provider billing totals. Mates can inspect the same routing and health using `fleet models`; AXI has no routing mutation command. The card view shows the worker tier once the builder is assigned.
