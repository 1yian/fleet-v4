export interface Attachment { id: string; name: string; path: string; type: string; size: number }

export const fileSize = (n: number) => n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${Math.ceil(n / 1024)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`;
export const imagePreview = (type: string) => /^image\/(png|jpeg|gif|webp|bmp|avif)$/u.test(type);
export const fileReferences = (files: readonly Attachment[]) => files.length ? `Attached files:\n${files.map(f => `- ${f.path} (${f.type}, ${fileSize(f.size)})`).join("\n")}` : "";
export const attachedText = (text: string, files: readonly Attachment[]) => [text.trim(), fileReferences(files)].filter(Boolean).join("\n\n");
export function displayText(text: string, files: readonly Attachment[]) {
  const refs = fileReferences(files);
  return refs && text.endsWith(refs) ? text.slice(0, -refs.length).trimEnd() : text;
}
