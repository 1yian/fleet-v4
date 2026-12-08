import { useState } from "react";
import { liveLabel, type Step } from "../workerTranscript.ts";

import { FleetToolChips, type FleetNav } from "./ChatView.tsx";
export function TraceStep({ step, ...nav }: { step: Step } & FleetNav) {
  const [open, setOpen] = useState(false);
  const { tool, verb, target, note, fleet } = step;
  const chips = fleet && <FleetToolChips tool={tool} actions={fleet.actions} {...nav} />;
  if (chips && !fleet?.hasOtherCommands) return chips;
  return (
    <>
      {chips}
      <details onToggle={(e) => setOpen(e.currentTarget.open)} className="text-[13px]">
        <summary
          title={new Date(tool.startedAt).toLocaleString()}
          className={`cursor-pointer rounded px-2 leading-[30px] hover:bg-[var(--bg-hover)] [overflow-wrap:anywhere] sm:truncate ${tool.status === "error" ? "text-[var(--danger,#f87171)]" : "text-[var(--text-secondary)]"}`}
        >
          {tool.status === "running" ? liveLabel(step) : <>{verb} <code className="text-[12px]">{target}</code></>} {note && note !== "running" && <> · {note}</>}
          {tool.status === "error" && !note.includes("failed") && " · failed"}
        </summary>
        {open && (
          <div className="ml-3 border-l border-[var(--border-subtle)] pl-3 mb-2 space-y-1">
            {tool.patch && (
              <pre className="max-h-96 overflow-auto text-xs">
                {tool.patch.split("\n").map((line, i) => (
                  <div
                    key={i}
                    className={line.startsWith("+") ? "text-[var(--ok)]" : line.startsWith("-") ? "text-[var(--danger)]" : "text-[var(--text-muted)]"}
                  >
                    {line || " "}
                  </div>
                ))}
              </pre>
            )}
            {tool.input && <pre className="overflow-auto max-h-64 text-xs py-1">{tool.input}</pre>}
            {tool.output && (
              <pre className="overflow-auto whitespace-pre-wrap break-words max-h-80 text-xs py-1 text-[var(--text-secondary)]">
                {tool.output}
              </pre>
            )}
          </div>
        )}
      </details>
    </>
  );
}
