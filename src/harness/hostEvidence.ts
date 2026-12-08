import { randomUUID } from "node:crypto";
import { constants, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, extname, isAbsolute, join } from "node:path";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import type { ActionReply, AxiEvidenceInput } from "../axi/engine.ts";
import { isUnrunCheck, readReport } from "../board/reports.ts";
import type { CardStore } from "../board/store.ts";
import { EvidenceSchema, readEvidence, type Evidence, type Entry } from "../board/types.ts";
import type { HostConfig } from "../config/schema.ts";
import { runOnHost, shellQuote } from "../runner/hosts.ts";

const MAX_FILES = 4;
const MAX_BYTES = 8 * 1024 * 1024;

type EvidenceFile = Evidence["files"][number];

export function liveHostEvidence(entries: readonly Entry[], head: string) {
  for (const entry of entries.toReversed()) {
    const evidence = readEvidence(entry);
    if (evidence?.head === head && evidence.kind === "live-proof" && evidence.result !== "fail" && entry.text.trim()) return { entry, evidence };
  }
  return undefined;
}

export function hostCheckGate(entries: readonly Entry[], head: string) {
  const checks = new Map<string, { result: NonNullable<Evidence["result"]>; text: string; by: string }>();
  const required = new Set<string>();
  for (const entry of entries) {
    const report = readReport(entry);
    if (report?.status === "done" || report?.status === "merged") {
      for (const check of report.checks ?? []) if (isUnrunCheck(check)) required.add(check.command);
    }
    const evidence = readEvidence(entry);
    if (evidence?.command && (entry.by === "system:host-check" || evidence.result === "fail")) required.add(evidence.command);
    if (evidence?.head !== head || !evidence.command || !evidence.result) continue;
    checks.set(evidence.command, {
      result: evidence.result,
      by: entry.by,
      text: `${evidence.command}: ${evidence.result} (${entry.by} on ${evidence.host}): ${entry.text}`,
    });
  }
  const missing = [...required].filter(command => !checks.has(command));
  const failed = [...checks].find(([, check]) => check.result === "fail")?.[0];
  return { checks, missing, failed };
}

async function readSource(path: string): Promise<Buffer> {
  if (!isAbsolute(path)) throw new Error("Evidence files must be absolute daemon-local paths.");
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error("Evidence must be a regular file no larger than 8 MiB.");
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead !== stat.size) throw new Error("Evidence file changed while reading it.");
    return bytes.subarray(0, bytesRead);
  } finally { await file.close(); }
}

export async function recordHostEvidence(opts: {
  cards: CardStore; dir: string; cardId: string; worktree: string; worktreeHost: HostConfig;
  by: string; args: AxiEvidenceInput; scrub: (s: string) => string;
}): Promise<ActionReply> {
  const { cards, cardId, dir, worktree, worktreeHost, by, args, scrub } = opts;
  const saved: string[] = [];
  const headAtWorktree = async () => {
    const result = await runOnHost(worktreeHost, `git -C ${shellQuote(worktree)} rev-parse --verify HEAD`, { timeoutMs: 10_000 });
    if (!result.ok) throw new Error("Could not resolve the card worktree's HEAD.");
    return result.stdout.trim();
  };
  try {
    if (args.files.length > MAX_FILES) throw new Error(`Attach at most ${MAX_FILES} files per entry.`);
    const head = await headAtWorktree();
    const staged: { file: EvidenceFile; bytes: Buffer }[] = [];
    let images: Awaited<ReturnType<typeof createNodePhotonImages>> | undefined;
    for (const path of args.files) {
      const bytes = await readSource(path);
      const name = scrub(basename(path));
      const id = randomUUID();
      const extension = extname(path).toLowerCase();
      if ([".png", ".jpg", ".jpeg"].includes(extension)) {
        // Re-encode from pixels so source metadata is not retained. The mate must redact visible secrets first.
        images ??= await createNodePhotonImages();
        const image = await images.prepare(bytes, "application/octet-stream", { maxWidth: 2000, maxHeight: 2000, maxBytes: 4 * 1024 * 1024 });
        if (!image || (image.mimeType !== "image/png" && image.mimeType !== "image/jpeg")) throw new Error("Could not sanitize evidence image.");
        staged.push({ file: { id, name, mime: image.mimeType }, bytes: Buffer.from(image.data, "base64") });
      } else {
        let text: string;
        try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
        catch { throw new Error("Evidence files must be UTF-8 text, PNG, or JPEG."); }
        if (text.includes("\0")) throw new Error("Evidence files must be UTF-8 text, PNG, or JPEG.");
        staged.push({ file: { id, name, mime: "text/plain" }, bytes: Buffer.from(scrub(text)) });
      }
    }
    const evidence = EvidenceSchema.parse({ kind: args.kind, head, host: scrub(args.host?.trim() || hostname()), command: args.command && scrub(args.command), result: args.result, files: staged.map(({ file }) => file) });
    if (staged.length && await headAtWorktree() !== head) throw new Error("Card HEAD changed while preparing evidence; verify the new commit and retry.");
    const card = cards.get(cardId);
    if (!card || card.worktreePath !== worktree || card.state === "done" || card.state === "canceled") throw new Error("Card no longer has the same active worktree.");
    if (staged.length) mkdirSync(join(dir, cardId), { recursive: true, mode: 0o700 });
    for (const { file, bytes } of staged) {
      const dest = join(dir, cardId, file.id);
      writeFileSync(dest, bytes, { mode: 0o600, flag: "wx" });
      saved.push(dest);
    }
    const entry = cards.addEntry(cardId, { kind: "evidence", by, text: scrub(args.summary), meta: evidence });
    return { status: "recorded", message: `Attached ${evidence.kind} to ${cardId} at ${head}.`, entry: entry.id, by, head };
  } catch (err) {
    for (const path of saved) rmSync(path, { force: true });
    return { status: "failed", message: scrub(err instanceof Error ? err.message : String(err)) };
  }
}
