import type { CardAction, CardUiPayload } from "./types.ts";

export function quickResolveAction(ui: CardUiPayload | null | undefined): CardAction | null {
  if (!ui || ui.openui || ui.canvas || ui.todo?.secretRequest) return null;
  return ui.actions.find((a) => a.isDefault) ?? ui.actions.find((a) => a.style === "primary") ?? null;
}
