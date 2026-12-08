import { z } from "zod";

const s = z.string();
const textValue = z.union([s, z.number()]);
const list = <T extends z.ZodType>(item: T) => z.array(item).min(1).max(128);
const tone = z.enum(["info", "good", "warn", "bad", "neutral"]).optional();
const stateKey = s.optional();
const nested: z.ZodType<Record<string, unknown>> = z.lazy(() => VisualBlock);
const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/);
const caption = s.trim().min(1).max(240);
function catalog(stored: boolean) {
  const obj = stored ? z.object : z.strictObject;
  const shot = obj({cardId:id, attachmentId:id, caption});
  return z.discriminatedUnion("type", [
  obj({type:z.literal("entity"), kind:z.enum(["card","project"]), id}),
  obj({type:z.literal("evidence"), claim:caption, cardId:id, attachmentId:id}),
  obj({type:z.literal("diagram"), nodes:list(id).max(24), edges:list(obj({from:id,to:id,label:caption.optional()})).max(48)})
    .refine(b => new Set(b.nodes).size === b.nodes.length && b.edges.every(e => b.nodes.includes(e.from) && b.nodes.includes(e.to)), "Use unique nodes and known edge endpoints"),
  obj({type:z.literal("series"), start:z.iso.datetime(), intervalHours:z.number().int().positive().max(8760), unit:caption, samples:list(z.number().nullable())}),
  obj({type:z.literal("timeline"), milestones:list(obj({at:caption,label:caption}))}),
  obj({type:z.literal("screenshots"), left:shot, right:shot}),
  obj({ type: z.literal("metrics"), items: list(obj({label:s, value:textValue, delta:s.optional(), tone})) }),
  obj({ type: z.literal("table"), columns:list(s), rows:z.array(list(s)).max(128), searchable:z.boolean().optional() }),
  obj({ type: z.literal("chart"), title:s.optional(), items:list(obj({label:s,value:z.number().nonnegative(),max:z.number().positive().optional(),display:s.optional()})) }),
  obj({ type: z.literal("callout"), tone, title:s.optional(), body:s }),
  obj({ type: z.literal("code"), language:s.optional(), title:s.optional(), code:s }),
  obj({ type: z.literal("diff"), filename:s.optional(), hunks:s }),
  obj({ type: z.literal("keyvalue"), items:list(obj({key:s,value:textValue})) }),
  obj({ type: z.literal("checklist"), stateKey, items:list(obj({id:s,label:s,detail:s.optional(),checked:z.boolean().optional()})) }),
  obj({ type: z.literal("options"), stateKey,prompt:s.optional(), options:list(obj({id:s,label:s,description:s.optional(),recommended:z.boolean().optional()})) }),
  obj({ type: z.literal("tabs"), stateKey,tabs:list(obj({id:s,label:s,blocks:list(stored ? z.record(z.string(),z.unknown()) : nested)})) }),
]);
}
export const VisualBlock = catalog(false);
export const StoredBlock = catalog(true);
export type Block = z.infer<typeof VisualBlock>;
export const VisualSpec = z.strictObject({title:s.optional(),subtitle:s.optional(),layout:z.enum(["stack","grid"]).optional(),blocks:list(VisualBlock)});

export function checkVisualRefs(blocks: readonly Record<string,unknown>[], access: {
  entity(kind:'card'|'project',id:string):boolean;
  attachment(card:string,id:string,image:boolean):boolean;
}): void {
  for (const raw of blocks) {
    const b = VisualBlock.parse(raw);
    if (b.type === 'tabs') for (const t of b.tabs) checkVisualRefs(t.blocks,access);
    if (b.type === 'entity' && !access.entity(b.kind,b.id)) throw new Error(`Unavailable ${b.kind}: ${b.id}`);
    const refs = b.type === 'evidence' ? [b] : b.type === 'screenshots' ? [b.left,b.right] : [];
    for (const r of refs) if (!access.attachment(r.cardId,r.attachmentId,b.type === 'screenshots')) throw new Error(`Unavailable attachment: ${r.cardId}/${r.attachmentId}`);
  }
}

export function visualError(input: unknown): string | undefined {
  let count = 0;
  function bounded(v: unknown, depth: number): boolean {
    if (++count > 4096 || depth > 16) return false;
    return !v || typeof v !== "object" || Object.values(v).every(child => bounded(child, depth + 1));
  }
  if (!bounded(input, 0) || new TextEncoder().encode(JSON.stringify(input)).length > 65536) return "Visual exceeds size, depth or item limit";
  const result = VisualSpec.safeParse(input);
  if (result.success) return;
  const issue = result.error.issues[0]!;
  return `${issue.path.join(".") || "spec"}: ${issue.message}. See ui --guide for supported types and properties.`;
}
