# Generative UI Guide

Attach rich UI to a turn or Card with `emit_ui`. Keep prose brief and never explain how the UI controls work.

## Declarative `spec`

```json
{
  "title": "Short Title",
  "subtitle": "Optional context",
  "layout": "stack",
  "blocks": [ ... ]
}
```

### Block Types

1. `metrics`: `{ "type": "metrics", "items": [{ "label": "Active", "value": "4", "delta": "+2", "tone": "good" | "warn" | "bad" | "neutral" }] }`
2. `table`: `{ "type": "table", "columns": ["Col A", "Col B"], "rows": [["v1", "v2"]], "searchable": true }`
3. `chart`: `{ "type": "chart", "title": "Title", "items": [{ "label": "A", "value": 42, "max": 100, "display": "42%" }] }`
4. `callout`: `{ "type": "callout", "tone": "info" | "good" | "warn" | "bad", "title": "Heading", "body": "Details" }`
5. `code`: `{ "type": "code", "language": "ts", "filename": "path.ts", "code": "..." }`
6. `diff`: `{ "type": "diff", "filename": "path.ts", "patch": "@@ -1 +1 @@\n-old\n+new" }`
7. `kv`: `{ "type": "kv", "items": [{ "key": "Branch", "value": "main" }] }`
8. `checklist`: `{ "type": "checklist", "stateKey": "checks", "items": [{ "id": "a", "label": "Step A", "detail": "Optional", "checked": false }] }`
9. `options`: `{ "type": "options", "stateKey": "choice", "prompt": "Pick one", "items": [{ "id": "opt_a", "label": "Option A", "description": "Why", "recommended": true }] }`
10. `tabs`: `{ "type": "tabs", "stateKey": "tab", "tabs": [{ "id": "t1", "label": "Tab 1", "blocks": [...] }] }`

## Sandboxed `html`

Pass `html` for bespoke self-contained SVG diagrams, charts, or interactive prototypes. Avoid external CDN links.
