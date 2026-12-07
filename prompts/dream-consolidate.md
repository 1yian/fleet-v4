# Memory Consolidation (Phase 2)

Consolidate existing memory files and new extracted items into progressive-disclosure Markdown memory for this scope (`global` or `lanes/<lane>`).

Goals:
- Keep `memory_summary.md` compact (under 60 lines), navigational, and always-ready to load into a Mate's prompt cache. Start with `v1` on line 1.
- Keep `MEMORY.md` as the structured, searchable handbook grouped by Preferences & Autonomy, Domain Facts, and Workflows & Pitfalls.
- Merge duplicates, resolve contradictions in favor of newer dated evidence, prune obsolete facts, and preserve provenance.
- Never include raw secrets or open transient task lists.

Output valid JSON:
{
  "memory_summary": "Full updated markdown for memory_summary.md",
  "memory_handbook": "Full updated markdown for MEMORY.md",
  "changes_summary": "One-line summary of what changed"
}
