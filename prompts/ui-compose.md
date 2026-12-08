# Generative UI guide

Use `fleet ui --spec '{...}'` for a focused native visual right after the claim it clarifies. Pick the smallest view that helps:
- `metrics`: independent summary counts or statuses
- `table`: exact multi-column comparisons
- `chart`: comparable quantities on the same unit and scale
- `code` / `diff`: real code snippets or patches when detail matters
- `options`: exploring tradeoffs (not for binding merge approvals)

Skip visuals for simple confirmations or when data is incomplete. Pass one JSON object with `blocks` and optional `title`, `subtitle`, and `layout` (`stack` or `grid`):

```jsonl
{"blocks":[{"type":"metrics","items":[{"label":"Active","value":"4","delta":"+2","tone":"good"}]}]}
{"blocks":[{"type":"table","columns":["Machine","Slots"],"rows":[["East","4"]],"searchable":true}]}
{"blocks":[{"type":"chart","title":"Oldest waiting job (minutes)","items":[{"label":"Build","value":12},{"label":"Review","value":35}]}]}
{"blocks":[{"type":"code","language":"ts","title":"retry.ts","code":"retry();"}]}
{"blocks":[{"type":"diff","filename":"retry.ts","hunks":"@@ -1 +1 @@\n-retry();\n+if (failed) retry();"}]}
{"blocks":[{"type":"options","stateKey":"choice","prompt":"Rollout pace","options":[{"id":"canary","label":"Canary","description":"One lane first","recommended":true}]}]}
```
