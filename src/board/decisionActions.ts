import type { CardAction, CardUiPayload } from "./types.ts";

const approve: CardAction = { id: "approve", label: "Approve", style: "primary", isDefault: true, declines: false, effect: "approve" };
const decline: CardAction = { id: "decline", label: "Decline", style: "danger", isDefault: false, declines: true, effect: "decline" };

export const decisionActions = (ui: CardUiPayload | null, modal = false): readonly CardAction[] =>
  ui && (ui.actions.length || ui.todo) ? ui.actions : modal ? [approve] : [approve, decline];
