import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { imagePreview, type Attachment } from "../attachments.ts";

export const attachmentRoot = join(realpathSync(tmpdir()), "fleet-attachments");
export const maxFileBytes = 100 * 1024 ** 2;
const ATTACHMENT_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".ico": "image/x-icon", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".gif": "image/gif", ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm",
  ".m4a": "audio/mp4", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".pdf": "application/pdf",
  ".json": "application/json; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".md": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8", ".log": "text/plain; charset=utf-8",
};
export function mimeTypeForFilename(name: string, override?: string): string {
  const clean = override?.trim();
  if (clean) return clean;
  return ATTACHMENT_MIME[extname(name).toLowerCase()] || Bun.file(name).type.split(";")[0] || "application/octet-stream";
}
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
function ensureRoot(root: string) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = lstatSync(root);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw Error("Unsafe attachment directory");
}
export function lookupAttachment(id: unknown, root = attachmentRoot): Attachment {
  if (typeof id !== 'string' || !uuid.test(id)) throw Error('Invalid attachment ID');
  ensureRoot(root);
  const dir = join(root, id);
  if (!lstatSync(dir).isDirectory()) throw Error('Missing attachment');
  const [name] = readdirSync(dir).filter(entry => !entry.startsWith('.'));
  if (!name) throw Error('Missing attachment');
  const path = join(dir, name), st = lstatSync(path);
  if (!st.isFile() || st.nlink !== 1) throw Error('Invalid attachment');
  const meta = join(dir, '.mime'), ms = lstatSync(meta);
  if (!ms.isFile() || ms.nlink !== 1 || ms.size > 256) throw Error('Invalid attachment metadata');
  const type = readFileSync(meta, 'utf8');
  if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/iu.test(type)) throw Error('Invalid media type');
  return { id, name, path, size: st.size, type };
}
export class InvalidAttachment extends Error {}
export function resolveAttachments(ids: unknown) {
  if (ids === undefined) return [];
  if (!Array.isArray(ids)) throw new InvalidAttachment('Expected attachment IDs');
  try { return ids.map(id => lookupAttachment(id)); }
  catch { throw new InvalidAttachment('Attachment expired or unavailable. Remove it and attach the file again.'); }
}
export function cleanupAttachments(now = Date.now(), root = attachmentRoot) {
  ensureRoot(root);
  for (const id of readdirSync(root)) {
    const dir = join(root, id);
    if (uuid.test(id) && lstatSync(dir).mtimeMs < now - 7 * 86400000) rmSync(dir, { recursive: true, force: true });
  }
}
export async function saveAttachment(rawName: string, bytes: Uint8Array, rawType = "", root = attachmentRoot): Promise<Attachment> {
  if (bytes.byteLength > maxFileBytes) throw new InvalidAttachment("File exceeds 100 MB");
  ensureRoot(root);
  const key = crypto.randomUUID(), dir = join(root, key);
  const name = basename(rawName.replaceAll("\\", "/")).replace(/[^a-zA-Z0-9._-]/gu, "_").replace(/^\.+/u, "").slice(0, 180) || "file";
  mkdirSync(dir, { mode: 0o700 });
  try {
    await writeFile(join(dir, name), bytes, { mode: 0o600, flag: "wx" });
    const cleanType = rawType.split(";")[0]?.trim().toLowerCase() ?? "";
    const type = cleanType.length <= 256 && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/iu.test(cleanType) ? cleanType : Bun.file(name).type.split(";")[0] || "application/octet-stream";
    await writeFile(join(dir, ".mime"), type, { mode: 0o600, flag: "wx" });
    return lookupAttachment(key, root);
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

export async function attachmentRoute(req: Request, id?: string, root = attachmentRoot) {
  const site = req.headers.get('Sec-Fetch-Site');
  if (site && site !== 'same-origin' && site !== 'none') return new Response('Forbidden', {status:403});
  if ((req.method === 'GET' || req.method === 'HEAD') && id) {
    try {
      const f = lookupAttachment(id, root);
      return new Response(Bun.file(f.path), { headers: { 'Content-Type': imagePreview(f.type) ? f.type : 'application/octet-stream', 'Content-Disposition': `${imagePreview(f.type) ? 'inline' : 'attachment'}; filename="${f.name}"`, 'Content-Security-Policy': "sandbox; default-src 'none'", 'Cross-Origin-Resource-Policy': 'same-origin', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' } });
    } catch { return new Response('Attachment unavailable', {status:404}); }
  }
  if (req.method !== 'POST' || id) return new Response(null, {status:405});
  if (!/^multipart\/form-data\s*;/iu.test(req.headers.get('content-type') ?? '')) return new Response('Expected multipart upload', {status:415});
  let data: FormData;
  try { data = await req.formData(); } catch { return new Response('Invalid upload', {status:400}); }
  const file = data.get('file');
  if (!(file instanceof File) || [...data].length !== 1) return new Response('Expected one file', {status:400});
  if (file.size > maxFileBytes) return new Response('File exceeds 100 MB', {status:413});
  return Response.json(await saveAttachment(file.name, new Uint8Array(await file.arrayBuffer()), file.type, root), { status: 201 });
}
