import { newChatClientId, UnconfirmedChatSend } from "./api.ts";

const uncertain = new Map<string, Map<string, string>>();
const pending = new Set<string>();

const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a < b ? -1 : 1).map(([name, item]) => [name, canonical(item)]))
    : value;

export const submissionKey = (payload: object) => JSON.stringify(canonical(payload));

export const retryClientId = (draftKey: string, key: string) => uncertain.get(draftKey)?.get(key);

export async function submitOnce<T>(draftKey: string, key: string, send: (clientId: string) => Promise<T>, clientId?: string): Promise<T> {
  if (pending.has(draftKey)) throw new Error("Wait for the current send or upload to finish.");
  const held = uncertain.get(draftKey) ?? new Map<string, string>();
  const id = held.get(key) ?? clientId ?? newChatClientId();
  pending.add(draftKey);
  try {
    const result = await send(id);
    held.delete(key);
    return result;
  } catch (error) {
    if (error instanceof UnconfirmedChatSend) held.set(key, id);
    else held.delete(key);
    throw error;
  } finally {
    pending.delete(draftKey);
    if (held.size) uncertain.set(draftKey, held);
    else uncertain.delete(draftKey);
  }
}
