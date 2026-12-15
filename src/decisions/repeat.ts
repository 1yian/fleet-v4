import { createHash } from "node:crypto";
import { openUiText } from "../ui/openIntelligentUi.tsx";

export type RepeatTarget = {
  readonly cardId: string;
  readonly prUrl: string | null;
  readonly branch: string | null;
};

export interface RepeatQuestion extends RepeatTarget {
  readonly blockedTargets?: readonly RepeatTarget[];
  readonly title: string;
  readonly summary: string;
  readonly visualText: string;
  readonly visualHash: string | null;
  readonly uiStateEmpty?: boolean;
}

export const repeatFingerprint = (text: string) => createHash("sha256").update(text).digest("hex");

export function decisionVisual(openui?: string) {
  return { visualText: openui ? openUiText(openui) : "", visualHash: openui === undefined ? null : repeatFingerprint(openui) };
}
