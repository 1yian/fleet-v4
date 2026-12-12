import type { CardAction, CardUiPayload } from "./types.ts";

type CardActionSource = Pick<CardUiPayload, "actions" | "todo"> | null | undefined;

const FALLBACK_CARD_ACTIONS: readonly CardAction[] = [
  { id: "approve", label: "Approve", style: "primary", isDefault: true, declines: false, effect: "approve" },
  { id: "decline", label: "Decline", style: "danger", isDefault: false, declines: true, effect: "decline" },
];

export function cardActionList(ui: CardActionSource): readonly CardAction[] {
  const declared = ui?.actions ?? [];
  return declared.length > 0 || ui?.todo ? declared : FALLBACK_CARD_ACTIONS;
}

export function primaryCardAction(ui: CardActionSource): CardAction | null {
  const list = cardActionList(ui);
  if (ui?.todo?.secretRequest || list.length === 0) return null;
  return list.find((a) => a.isDefault) ?? list.find((a) => a.style === "primary") ?? list[0]!;
}
