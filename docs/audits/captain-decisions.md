# Captain decisions from the Fleet UI audit

These are separate from accessibility fixes and verification. No product decision below was implemented on the audit branch.

| Decision | Why it needs the captain | Recommendation |
| --- | --- | --- |
| First-launch appearance | Fleet currently starts in dark until the operator chooses Light. Following system appearance, or adding System alongside both manual options, changes new-profile behavior. | Follow system appearance when there is no explicit choice; preserve all saved preferences. Do not add another theme control unless people need to return to System. |
| Confirmation and recovery for destructive actions | Canceling a card, removing a project/machine/lane, and ungrouping an initiative have different downstream effects. A blanket confirmation would add friction; undo for already-dispatched or landed work needs backend guarantees. | Document each action's consequences first. Confirm when the action cannot safely be reversed; use undo only for genuinely reversible changes. Never imply that Cancel or Verify & Land can roll back landed code. |
| Where configuration is editable | Project detail is read-only while Settings edits projects; lane configuration delegates some changes to a Mate. Making those details editable or changing where people navigate would change the product workflow, not fix typography. | Keep the read-only overview and Settings/Mate ownership for now. If people routinely get stuck, prefer a direct route to the existing editor before duplicating mutation controls. |

The [HIG re-review](apple-design.md) lists verification a reviewer or First Mate can run without product direction. Keep those checks and remaining accessibility work separate from these choices.
