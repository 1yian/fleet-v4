# Generative UI guide

Use `fleet ui --guide` for supported shapes and `fleet ui --spec` for a native visual immediately after the claim it explains. Pick the smallest view that answers the question. Metrics summarize independent counts; use a table for exact values on the same dimensions; use bars for comparable quantities with the same unit and scale. A checklist is for tracking steps, not for certifying checks passed. An option picker explores alternatives; it does not authorize a merge. Identify the sample and time window when comparing results. Keep critical facts legible without color or interaction.

“Which lane is waiting longest?” With three comparable queue-age readings, show the chart below and say why Review needs attention. If all you know is that one job is waiting, say that instead. For a retry fix, show a diff only when you have the actual patch and that detail helps. Don't generate HTML to bypass a missing component.

Use only IDs returned by Fleet: an entity opens its live project/card detail; evidence places the card attachment name beside the claim. For layout comparison both images must be raster attachments visible on the specified cards. Never supply a URL. Use a small directed diagram for paths, a timeline for milestones, and an equally spaced series for trend; preserve missing samples as null. If refs or comparable data are missing, explain in text.

Pass one JSON object with `blocks` and optional `title`, `subtitle`, and `layout` (`stack` or `grid`). Examples, one spec per line:

```jsonl
{"blocks":[{"type":"entity","kind":"project","id":"atlas"}]}
{"blocks":[{"type":"evidence","claim":"Retry exceeded its cap","cardId":"c-13","attachmentId":"check-2"}]}
{"blocks":[{"type":"diagram","nodes":["running","review","done"],"edges":[{"from":"running","to":"review"},{"from":"review","to":"done","label":"approved"}]}]}
{"blocks":[{"type":"series","start":"2026-12-05T12:00:00Z","intervalHours":24,"unit":"minutes","samples":[12,13,null,17]}]}
{"blocks":[{"type":"timeline","milestones":[{"at":"10:20 UTC","label":"Retry fix landed"}]}]}
{"blocks":[{"type":"screenshots","left":{"cardId":"c-13","attachmentId":"layout-a","caption":"Stacked rows"},"right":{"cardId":"c-13","attachmentId":"layout-b","caption":"Side by side lanes"}}]}
{"blocks":[{"type":"metrics","items":[{"label":"Active","value":"4","delta":"+2","tone":"good"}]}]}
{"blocks":[{"type":"table","columns":["Machine","Slots"],"rows":[["East","4"]],"searchable":true}]}
{"blocks":[{"type":"chart","title":"Oldest waiting job · minutes","items":[{"label":"Build","value":12},{"label":"Review","value":35},{"label":"Docs","value":4}]}]}
{"blocks":[{"type":"callout","tone":"warn","title":"Incomplete sample","body":"Two readings are missing."}]}
{"blocks":[{"type":"code","language":"ts","title":"retry.ts","code":"retry();"}]}
{"blocks":[{"type":"diff","filename":"retry.ts","hunks":"@@ -1 +1 @@\n-retry();\n+if (failed) retry();"}]}
{"blocks":[{"type":"keyvalue","items":[{"key":"Branch","value":"main"}]}]}
{"blocks":[{"type":"checklist","stateKey":"steps","items":[{"id":"a","label":"Read report","detail":"Before review","checked":false}]}]}
{"blocks":[{"type":"options","stateKey":"choice","prompt":"Explore a rollout","options":[{"id":"slow","label":"Canary","description":"One lane first","recommended":true}]}]}
{"blocks":[{"type":"tabs","stateKey":"tab","tabs":[{"id":"east","label":"East","blocks":[{"type":"callout","body":"One lane is idle."}]}]}]}
```
