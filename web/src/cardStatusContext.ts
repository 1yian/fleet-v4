import { createContext } from "react";
import { cardStatus, type CardStatus } from "./cardStatus.ts";
import type { Card } from "./types.ts";

export const BoardCardStatus = createContext<(card: Card) => CardStatus>((card) => cardStatus(card));
