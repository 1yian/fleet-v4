import { z } from "zod";

const nonempty = z.string().trim().min(1);
const finding = z.strictObject({ id: nonempty, severity: z.enum(["error", "warning", "info"]), file: nonempty, line: z.number().int().positive(), text: nonempty, action: z.enum(["auto-fix", "ask-user", "no-op"]) });
const verdict = z.strictObject({ head: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u), code: z.enum(["clear", "findings", "blocked"]), findings: z.array(finding), risk: z.enum(["low", "medium", "high"]), note: nonempty });
export type ReviewVerdict = z.infer<typeof verdict>;
export function reviewSummary(v: ReviewVerdict): string {
  const counts = (["error", "warning", "info"] as const).flatMap((severity) => {
    const n = v.findings.filter((f) => f.severity === severity).length;
    return n ? [`${n} ${severity === "info" ? "info note" : severity}${n === 1 ? "" : "s"}`] : [];
  });
  return [`review ${v.code} at ${v.head.slice(0, 7)}`, `${v.risk} risk`, ...counts].join(" · ");
}

export function validateVerdict(raw: unknown, assignedHead: string): ReviewVerdict {
  const v = verdict.parse(raw);
  if (v.head !== assignedHead) throw new Error("Verdict is not for the assigned head.");
  if (new Set(v.findings.map((f) => f.id)).size !== v.findings.length) throw new Error("Finding IDs must be unique.");
  const blocks = v.findings.some((f) => f.severity !== "info" || f.action === "ask-user");
  if ((v.code === "clear" && blocks) || (v.code === "findings" && !blocks)) throw new Error("Code judgment contradicts findings.");
  return v;
}
