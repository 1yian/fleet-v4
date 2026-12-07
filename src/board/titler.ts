import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ModelRouter } from "../router/modelRouter.ts";

const PROMPT_PATH = resolve(import.meta.dirname, "../../prompts/thread-title.md");

export interface GeneratedTitle {
  readonly title: string;
  readonly searchDescription: string;
}

function fallbackTitle(prompt: string): GeneratedTitle {
  const clean = prompt.replaceAll(/\s+/gu, " ").trim().replace(/[.!?]+$/u, "");
  const title = clean.length <= 36 ? clean : `${clean.slice(0, 33).trimEnd()}...`;
  const searchDescription = clean.slice(0, 100);
  return { title: title || "Untitled card", searchDescription };
}

export async function generateCardTitle(router: ModelRouter, promptText: string): Promise<GeneratedTitle> {
  const selection = await router.resolve("quick");
  if (!selection) return fallbackTitle(promptText);
  const model = router.models.getModel(selection.provider, selection.modelId);
  if (!model) return fallbackTitle(promptText);

  const systemPrompt = readFileSync(PROMPT_PATH, "utf8");
  try {
    const res = await router.models.completeSimple(
      model,
      {
        systemPrompt,
        messages: [{ role: "user", content: promptText.slice(0, 1500), timestamp: Date.now() }],
      },
      { signal: AbortSignal.timeout(12_000) },
    );
    if (res.usage) {
      router.recordUsage(selection.provider, {
        inputTokens: res.usage.input,
        outputTokens: res.usage.output,
        cacheReadTokens: res.usage.cacheRead,
        costUsd: res.usage.cost?.total,
      });
    }
    const text = res.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("")
      .trim();
    const jsonMatch = /\{[\s\S]*\}/u.exec(text);
    if (!jsonMatch) return fallbackTitle(promptText);
    const parsed = JSON.parse(jsonMatch[0]) as { title?: string; search_description?: string };
    const title = (parsed.title ?? "").trim().replace(/^["']|["']$/gu, "").replace(/[.!?]+$/u, "").slice(0, 36);
    const searchDescription = (parsed.search_description ?? "")
      .trim()
      .replace(/^["']|["']$/gu, "")
      .replace(/[.!?]+$/u, "")
      .slice(0, 100);
    if (!title) return fallbackTitle(promptText);
    return { title, searchDescription: searchDescription || title };
  } catch {
    return fallbackTitle(promptText);
  }
}
