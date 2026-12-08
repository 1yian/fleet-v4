# Fleet v4 Engineering Guidelines

- Bias toward subtraction and simplicity. Delete dead code, legacy compatibility layers, and unused abstractions before adding new ones.
- Avoid speculative machinery, unasked security/compliance gates, and hard guards that fight operator intent.
- Unit tests are not used in this repository. Do not add `*.test.ts` or `*.test.tsx` files that mirror implementation details. Prove changes end-to-end (`bun run e2e` and real browser or CLI verification).
- Never write code comments or docstrings. Runtime-visible guidance belongs in explicit tool/CLI descriptions, schema descriptions, or prompt files.
- Never use em dashes in code, prompts, UI copy, or summaries. Use plain dashes (`-`) instead.
- Keep git history clean. Never leave `WIP: checkpoint` commits on a branch before reporting done or merging.
- Keep `bun run build:web`, `bun run typecheck`, `bun run lint`, and `bun run e2e` passing before finishing.
