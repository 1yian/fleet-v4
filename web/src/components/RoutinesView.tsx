import type { LaneConfig, TriggerSummary } from "../types.ts";
import { RoutinesPanel } from "./RoutinesPanel.tsx";
import { SidebarOpenButton } from "./ui.tsx";

export function RoutinesView({ routines, lanes, sidebarCollapsed, onToggleSidebar }: {
  routines: TriggerSummary[]; lanes: LaneConfig[]; sidebarCollapsed: boolean; onToggleSidebar: () => void;
}) {
  return (
    <div className="flex flex-col h-full min-w-0 bg-[var(--bg-canvas)]">
      <header className="shrink-0 px-4 sm:px-7 border-b border-[var(--border-hairline)] flex items-center gap-2 py-2.5 min-h-14">
        <SidebarOpenButton show={sidebarCollapsed} onClick={onToggleSidebar} />
        <h1 className="text-[16px] font-semibold tracking-tight text-[var(--text-primary)]">Routines</h1>
      </header>
      <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-5 sm:py-6">
        <div className="fleet-view-enter mx-auto max-w-[var(--chat-max-w)]">
          <RoutinesPanel routines={routines} lanes={lanes} />
        </div>
      </div>
    </div>
  );
}
