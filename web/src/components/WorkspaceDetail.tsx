import type { ReactNode } from "react";
import type { Card } from "../types.ts";
import { CardStatusLabel } from "./CardStatusGlyph.tsx";
import type { NavView } from "./Sidebar.tsx";
import { SettingSection, SidebarOpenButton } from "./ui.tsx";

export interface WorkspaceDetailNav {
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  onSelect: (view: NavView) => void;
}

export function WorkspaceDetail({ title, action, sidebarCollapsed, onToggleSidebar, children }: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
} & Pick<WorkspaceDetailNav, "sidebarCollapsed" | "onToggleSidebar">) {
  return (
    <div className="h-full overflow-y-auto bg-[var(--bg-canvas)]">
      <header className="h-14 px-5 sm:px-7 border-b border-[var(--border-hairline)] flex justify-between gap-3 items-center">
        <div className="flex items-center gap-2">
          <SidebarOpenButton show={sidebarCollapsed} onClick={onToggleSidebar} />
          <span className="text-[14.5px] font-medium text-[var(--text-secondary)]">{title}</span>
        </div>
        {action}
      </header>
      <article className="fleet-view-enter mx-auto max-w-3xl p-5 sm:p-8 space-y-7 text-[14px]">{children}</article>
    </div>
  );
}

export function WorkspaceCards({ title, empty, cards, onSelect }: {
  title: string;
  empty: string;
  cards: Card[];
  onSelect: WorkspaceDetailNav["onSelect"];
}) {
  return (
    <SettingSection title={`${title} · ${cards.length}`}>
      {cards.length === 0 && <p className="p-4 text-[var(--text-muted)]">{empty}</p>}
      {cards.map((c) => (
        <button key={c.id} type="button" className="w-full px-4 py-2.5 flex justify-between gap-3 text-left hover:bg-[var(--bg-hover)] cursor-pointer transition-colors" onClick={() => onSelect({ kind: "card", cardId: c.id })}>
          <span className="text-[var(--text-primary)]">{c.title}</span>
          <CardStatusLabel card={c} />
        </button>
      ))}
    </SettingSection>
  );
}
