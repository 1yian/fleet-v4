import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliRenderEvents, NativeImage, ScrollBoxRenderable, type BoxRenderable, type VideoRenderable } from "@opentui/core";
import { useRenderer, useTerminalDimensions } from "@opentui/react";
import { createContext, useContext, useEffect, useRef, useState, type RefObject } from "react";
import type { CardAttachment } from "../../board/types.ts";
import type { FleetClient } from "../client.ts";
import { Box, Image, Text, Video } from "../elements.ts";
import type { FleetTheme } from "../theme.ts";
import { openExternalUrl } from "../utils.ts";
import { Action } from "./action.tsx";

export const MediaContext = createContext<{ client: FleetClient; playing: RefObject<VideoRenderable | null> } | null>(null);

type MediaProps = {
  theme: FleetTheme;
  kind: "image" | "video";
  src: string;
  label: string;
  annotating?: boolean;
};

function useViewport() {
  const renderer = useRenderer();
  const row = useRef<BoxRenderable>(null);
  const [visible, setVisible] = useState(false);
  const reveal = useRef<() => void>(() => {});
  useEffect(() => {
    const node = row.current!;
    let scroll = node.parent;
    while (scroll && !(scroll instanceof ScrollBoxRenderable)) scroll = scroll.parent;
    if (!scroll) return;
    const viewport = scroll.viewport;
    reveal.current = () => scroll.scrollChildIntoView(node);
    let last = false;
    const check = () => {
      if (node.isDestroyed || viewport.isDestroyed) return;
      const next = node.height > 0 && node.y < viewport.y + viewport.height && node.y + node.height > viewport.y;
      if (next !== last) {
        last = next;
        setVisible(next);
      }
    };
    renderer.on(CliRenderEvents.FRAME, check);
    check();
    return () => { renderer.off(CliRenderEvents.FRAME, check); };
  }, [renderer]);
  return { row, visible, reveal };
}

export function Media(props: MediaProps) {
  const { client } = useContext(MediaContext)!;
  const { row, visible, reveal } = useViewport();
  const { src, kind, theme, label } = props;
  const { preview: url, web } = client.media(src);
  const preview = url && !(kind === "video" && /\.webm(?:\?|$)/iu.test(url));
  return (
    <Box ref={row} width="100%" minHeight={preview ? 6 : 1} backgroundColor={theme.backgroundPanel}>
      {preview && visible ? (
        <Preview key={url} {...props} src={url} web={web} reveal={reveal.current} />
      ) : !preview ? (
        <Box flexDirection="row" gap={1}>
          <Text fg={theme.text} flexGrow={1} wrapMode="none" truncate>{label}</Text>
          {props.annotating ? <Text fg={theme.primary}>Pin note</Text> : web ? (
            <Action theme={theme} label="Open in browser ↗" onClick={() => openExternalUrl(web)} />
          ) : <Text fg={theme.textMuted}>Unavailable</Text>}
        </Box>
      ) : null}
    </Box>
  );
}

export function CardMedia({ files, theme }: { files: readonly CardAttachment[]; theme: FleetTheme }) {
  return files.map(file => file.mimeType.startsWith("image/") || file.mimeType.startsWith("video/") ? (
    <Media key={file.id} theme={theme} label={file.name} src={file.url}
      kind={file.mimeType.startsWith("image/") ? "image" : "video"} />
  ) : null);
}

function Preview({ src, kind, label, theme, annotating, web, reveal }: MediaProps & { web: string; reveal: () => void }) {
  const { client, playing } = useContext(MediaContext)!;
  const dimensions = useTerminalDimensions();
  const player = useRef<VideoRenderable>(null);
  const [source, setSource] = useState<NativeImage | string>();
  const [failed, setFailed] = useState(false);
  const [deferred, setDeferred] = useState(false);
  const [requested, setRequested] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [active, setActive] = useState(false);
  const [duration, setDuration] = useState(0);
  const picture = useRef<Uint8Array | null>(null);
  const largeImage = expanded && kind === "image";

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let directory: string | undefined;
    let image: NativeImage | undefined;
    async function load() {
      if (!picture.current) {
        const res = await fetch(src, { signal, headers: { Referer: `${client.apiUrl}/` } });
        if (!res.ok) throw Error("Attachment unavailable");
        if (kind === "video") {
          if (!requested && Number(res.headers.get("Content-Length")) > 8 * 1024 ** 2) {
            await res.body?.cancel();
            if (!signal.aborted) setDeferred(true);
            return;
          }
          signal.throwIfAborted();
          directory = mkdtempSync(join(tmpdir(), "fleet-tui-video-"));
          const file = join(directory, "clip.mp4");
          await Bun.write(file, res);
          if (!signal.aborted) setSource(file);
          return;
        }
        const bytes = await res.bytes();
        signal.throwIfAborted();
        picture.current = bytes;
      }
      const original = NativeImage.decode(picture.current);
      try {
        const scale = Math.min(1, (largeImage ? 1600 : 448) / Math.max(original.width, original.height));
        image = original.resize({ width: Math.max(1, Math.round(original.width * scale)), height: Math.max(1, Math.round(original.height * scale)) });
        setSource(image);
      } finally {
        original.dispose();
      }
    }
    load().catch(() => { if (!signal.aborted) setFailed(true); });
    return () => {
      controller.abort();
      image?.dispose();
      if (directory) rmSync(directory, { recursive: true, force: true });
    };
  }, [client, src, kind, requested, largeImage]);

  const toggle = () => {
    const video = player.current;
    if (!video?.ready) return;
    if (playing.current !== video) playing.current?.pause();
    playing.current = video;
    if (video.ended) video.seek(0);
    video.toggle();
  };
  const expand = () => {
    setExpanded(!expanded);
    reveal();
  };
  const open = () => openExternalUrl(web);
  return (
    <Box flexDirection={expanded ? "column" : "row"} gap={1}>
      <Box
        width={expanded ? "100%" : "32%"}
        height={expanded ? Math.max(8, dimensions.height - 14) : 6}
        alignItems="center"
        justifyContent="center"
        backgroundColor={theme.backgroundElement}
        onMouseUp={e => {
          if (annotating || e.button !== 0 || e.isDragging) return;
          if (failed) open();
          else if (deferred && !requested) setRequested(true);
          else if (kind === "video") toggle();
          else expand();
        }}
      >
        {failed ? <Text fg={theme.textMuted}>No preview</Text> : typeof source === "string" ? (
          <Video ref={player} source={source} width="100%" height="100%" audio={false} maxFps={12}
            onReady={meta => setDuration(Math.ceil(meta.duration))} onError={() => setFailed(true)}
            onPlay={() => setActive(true)} onPause={() => setActive(false)} onEnd={() => setActive(false)} />
        ) : source ? (
          <Image source={source} width="100%" height="100%" onError={() => setFailed(true)} />
        ) : <Text fg={theme.textMuted}>{deferred && !requested ? "Video" : "Loading..."}</Text>}
      </Box>
      <Box flexGrow={1} minWidth={0} justifyContent="center" gap={1} paddingX={1}>
        <Box flexDirection="row" gap={1}>
          <Text fg={theme.text} wrapMode="none" truncate flexGrow={1}>{label}</Text>
          {duration > 0 && <Text fg={theme.textMuted}>{Math.floor(duration / 60)}:{String(duration % 60).padStart(2, "0")}</Text>}
        </Box>
        {annotating ? <Text fg={theme.primary}>Pin note</Text> : (
          <Box flexDirection="row" flexWrap="wrap" gap={1}>
            {deferred && !requested && <Action theme={theme} label="Load video" onClick={() => setRequested(true)} />}
            {source && !failed && kind === "video" && <Action theme={theme} active label={active ? "Pause" : "▶ Play"} onClick={toggle} />}
            {source && !failed && <Action theme={theme} label={expanded ? "Shrink" : "Expand"} onClick={expand} />}
            <Action theme={theme} quiet label="Open in browser ↗" onClick={open} />
          </Box>
        )}
      </Box>
    </Box>
  );
}
