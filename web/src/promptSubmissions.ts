import { newChatClientId, UnconfirmedChatSend } from "./api.ts";

type Submission = { key: string; clientId: string; pending: boolean };

const submissions = new Map<string, Submission>();

const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a < b ? -1 : 1).map(([name, item]) => [name, canonical(item)]))
    : value;

export const submissionKey = (payload: object) => JSON.stringify(canonical(payload));

export const retryClientId = (draftKey: string, key: string) => {
  const held = submissions.get(draftKey);
  return held?.key === key ? held.clientId : undefined;
};

export async function submitOnce<T>(draftKey: string, key: string, send: (clientId: string) => Promise<T>, clientId?: string): Promise<T> {
  const held = submissions.get(draftKey);
  if (held?.pending) throw new Error("Wait for the current send or upload to finish.");
  const entry: Submission = { key, clientId: held?.key === key ? held.clientId : clientId ?? newChatClientId(), pending: true };
  submissions.set(draftKey, entry);
  try {
    const result = await send(entry.clientId);
    submissions.delete(draftKey);
    return result;
  } catch (error) {
    if (error instanceof UnconfirmedChatSend) entry.pending = false;
    else submissions.delete(draftKey);
    throw error;
  }
}
