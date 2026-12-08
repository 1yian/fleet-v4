import { z } from "zod";

const s = z.string();
const textValue = z.union([s, z.number()]);
const list = <T extends z.ZodType>(item: T) => z.array(item).min(1).max(128);
const tone = z.enum(["info", "good", "warn", "bad", "neutral"]).optional();
const stateKey = s.optional();

function catalog(stored: boolean) {
  const obj = stored ? z.object : z.strictObject;
  return z.discriminatedUnion("type", [
    obj({ type: z.literal("metrics"), items: list(obj({ label: s, value: textValue, delta: s.optional(), tone })) }),
    obj({ type: z.literal("table"), columns: list(s), rows: z.array(list(s)).max(128), searchable: z.boolean().optional() }),
    obj({ type: z.literal("chart"), title: s.optional(), items: list(obj({ label: s, value: z.number().nonnegative(), max: z.number().positive().optional(), display: s.optional() })) }),
    obj({ type: z.literal("code"), language: s.optional(), title: s.optional(), code: s }),
    obj({ type: z.literal("diff"), filename: s.optional(), hunks: s }),
    obj({ type: z.literal("options"), stateKey, prompt: s.optional(), options: list(obj({ id: s, label: s, description: s.optional(), recommended: z.boolean().optional() })) }),
  ]);
}

export const VisualBlock = catalog(false);
export const StoredBlock = catalog(true);
export type Block = z.infer<typeof VisualBlock>;
export const VisualSpec = z.strictObject({ title: s.optional(), subtitle: s.optional(), layout: z.enum(["stack", "grid"]).optional(), blocks: list(VisualBlock) });

export function visualError(input: unknown): string | undefined {
  let count = 0;
  function bounded(v: unknown, depth: number): boolean {
    if (++count > 4096 || depth > 16) return false;
    return !v || typeof v !== "object" || Object.values(v).every((child) => bounded(child, depth + 1));
  }
  if (!bounded(input, 0) || new TextEncoder().encode(JSON.stringify(input)).length > 65536) return "Visual exceeds size, depth or item limit";
  const result = VisualSpec.safeParse(input);
  if (result.success) return;
  const issue = result.error.issues[0]!;
  return `${issue.path.join(".") || "spec"}: ${issue.message}. See ui --guide for supported types and properties.`;
}
