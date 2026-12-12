import type { CardAction, CardUiPayload } from "./types.ts";

const defaultActions: readonly CardAction[] = [
  { id: "approve", label: "Approve", style: "primary", isDefault: true, declines: false, effect: "approve" },
  { id: "decline", label: "Decline", style: "danger", isDefault: false, declines: true, effect: "decline" },
];

export const decisionActions = (ui: CardUiPayload | null): readonly CardAction[] =>
  ui && (ui.actions.length || ui.todo) ? ui.actions : defaultActions;
