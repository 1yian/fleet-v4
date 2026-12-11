import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { CanvasMeta, CanvasRevision } from "../board/types.ts";

const TSX_TRANSPILER = new Bun.Transpiler({
  loader: "tsx",
  tsconfig: JSON.stringify({
    compilerOptions: { jsx: "react", jsxFactory: "__FleetReact.createElement", jsxFragmentFactory: "__FleetReact.Fragment" },
  }),
});

const ESM_SDK_MODULES: Record<string, string> = {
  "lucide-react": "node_modules/lucide-react/dist/esm/lucide-react.js",
  "@ui-sdk/core": "node_modules/@ui-sdk/core/dist/index.js",
  "@ui-sdk/react/primitive": "node_modules/@ui-sdk/react/dist/primitive.js",
  "@ui-sdk/react/tabs": "node_modules/@ui-sdk/react/dist/tabs.js",
  "@ui-sdk/react/slider": "node_modules/@ui-sdk/react/dist/slider.js",
  "@ui-sdk/react/select": "node_modules/@ui-sdk/react/dist/select.js",
  "@ui-sdk/react/checkbox": "node_modules/@ui-sdk/react/dist/checkbox.js",
  "@ui-sdk/react/switch": "node_modules/@ui-sdk/react/dist/switch.js",
  "@ui-sdk/react/accordion": "node_modules/@ui-sdk/react/dist/accordion.js",
  "@ui-sdk/react/collapsible": "node_modules/@ui-sdk/react/dist/collapsible.js",
  "@ui-sdk/react/popover": "node_modules/@ui-sdk/react/dist/popover.js",
  "@ui-sdk/react/resizable": "node_modules/@ui-sdk/react/dist/resizable.js",
  "@ui-sdk/react/segmented-control": "node_modules/@ui-sdk/react/dist/segmented-control.js",
  "@ui-sdk/react/combobox": "node_modules/@ui-sdk/react/dist/combobox.js",
};

const REPO_ROOT = resolve(import.meta.dirname, "../..");
let sdkBuildPromise: Promise<{ readonly dir: string; readonly importMap: Record<string, string> }> | null = null;

export function ensureCanvasSdk(): Promise<{ readonly dir: string; readonly importMap: Record<string, string> }> {
  if (!sdkBuildPromise) {
    sdkBuildPromise = (async () => {
      const baseDir = join(tmpdir(), "fleet-v4-canvas-sdk-v2");
      const shimDir = join(baseDir, "_shims");
      const outdir = join(baseDir, "dist");
      mkdirSync(shimDir, { recursive: true });
      mkdirSync(outdir, { recursive: true });
      const reactShim = join(shimDir, "react.js");
      const reactDomClientShim = join(shimDir, "react-dom-client.js");
      writeFileSync(reactShim, `import React from ${JSON.stringify(resolve(REPO_ROOT, "node_modules/react/index.js"))};
export default React;
export const { Children, Component, Fragment, Profiler, PureComponent, StrictMode, Suspense, act, cache, cloneElement, createContext, createElement, createRef, forwardRef, isValidElement, lazy, memo, startTransition, use, useActionState, useCallback, useContext, useDebugValue, useDeferredValue, useEffect, useId, useImperativeHandle, useInsertionEffect, useLayoutEffect, useMemo, useOptimistic, useReducer, useRef, useState, useSyncExternalStore, useTransition, version } = React;
`, "utf8");
      writeFileSync(reactDomClientShim, `import ReactDOMClient from ${JSON.stringify(resolve(REPO_ROOT, "node_modules/react-dom/client.js"))};
export default ReactDOMClient;
export const { createRoot, hydrateRoot } = ReactDOMClient;
`, "utf8");
      const esmEntries: Array<[string, string]> = [];
      for (const [spec, rel] of Object.entries(ESM_SDK_MODULES)) {
        const abs = resolve(REPO_ROOT, rel);
        if (!existsSync(abs)) continue;
        const file = join(shimDir, `${spec.replace(/^@/u, "").replace(/\//gu, "__")}.js`);
        writeFileSync(file, `export * from ${JSON.stringify(abs)};\n`, "utf8");
        esmEntries.push([spec, file]);
      }
      const allEntries: Array<[string, string]> = [["react", reactShim], ["react-dom/client", reactDomClientShim], ...esmEntries];
      const res = await Bun.build({
        entrypoints: allEntries.map(([, p]) => p),
        root: shimDir,
        outdir,
        splitting: true,
        format: "esm",
        target: "browser",
        minify: true,
        define: { "process.env.NODE_ENV": '"production"' },
      });
      if (!res.success) throw new Error(`Canvas SDK build failed: ${res.logs.map((l) => l.message).join("; ")}`);
      const importMap: Record<string, string> = {};
      for (const [spec, abs] of allEntries) {
        const name = abs.slice(shimDir.length + 1);
        if (existsSync(join(outdir, name))) importMap[spec] = `/api/canvas-sdk/${name}`;
      }
      return { dir: outdir, importMap };
    })().catch((err) => { sdkBuildPromise = null; throw err; });
  }
  return sdkBuildPromise;
}

export function transpileCanvasTsx(source: string): string {
  const js = TSX_TRANSPILER.transformSync(source);
  return `import * as __FleetReact from "react";\n${js}`;
}

export function validateCanvasSource(kind: "html" | "tsx", source: string): string | null {
  if (!source.trim()) return `Canvas ${kind} source cannot be empty.`;
  if (kind === "tsx") {
    try { transpileCanvasTsx(source); } catch (err) { return `TSX compile error: ${err instanceof Error ? err.message : String(err)}`; }
  }
  return null;
}

const FLEET_THEME_CSS = `<style id="fleet-canvas-theme">
:root {
  color-scheme: light;
  --bg-chrome: #f9f9f9; --bg-canvas: #ffffff; --bg-sidebar: #f9f9f9; --bg-surface: #ffffff;
  --bg-elevated: #f4f4f4; --bg-inset: #f7f7f8; --bg-hover: rgba(13, 13, 13, 0.05); --bg-active: rgba(13, 13, 13, 0.08);
  --border-hairline: rgba(13, 13, 13, 0.06); --border-subtle: rgba(13, 13, 13, 0.1); --border-strong: rgba(13, 13, 13, 0.18);
  --text-primary: #0d0d0d; --text-secondary: #5d5d5d; --text-muted: #636363;
  --accent-bg: #0d0d0d; --accent-fg: #ffffff; --brand: #4f46e5; --brand-soft: rgba(79, 70, 229, 0.09); --brand-border: rgba(79, 70, 229, 0.25);
  --ok: #006e30; --ok-soft: rgba(4, 184, 76, 0.12); --warn: #9c3b0a; --warn-soft: rgba(251, 106, 34, 0.12);
  --danger: #b42320; --danger-soft: rgba(250, 66, 62, 0.12); --info: #036a9e; --info-soft: rgba(2, 132, 199, 0.11);
}
.dark {
  color-scheme: dark;
  --bg-chrome: #000000; --bg-canvas: #0e0e0e; --bg-sidebar: #000000; --bg-surface: #181818;
  --bg-elevated: #232323; --bg-inset: #141414; --bg-hover: rgba(255, 255, 255, 0.06); --bg-active: #1a1a1a;
  --border-hairline: rgba(255, 255, 255, 0.07); --border-subtle: rgba(255, 255, 255, 0.1); --border-strong: rgba(255, 255, 255, 0.18);
  --text-primary: #ededed; --text-secondary: #afafaf; --text-muted: #9a9a9a;
  --accent-bg: #ffffff; --accent-fg: #0d0d0d; --brand: #818cf8; --brand-soft: rgba(129, 140, 248, 0.14); --brand-border: rgba(129, 140, 248, 0.32);
  --ok: #40c977; --ok-soft: rgba(4, 184, 76, 0.14); --warn: #fb923c; --warn-soft: rgba(251, 106, 34, 0.15);
  --danger: #ff6764; --danger-soft: rgba(250, 66, 62, 0.15); --info: #38bdf8; --info-soft: rgba(56, 189, 248, 0.14);
}
*, *::before, *::after { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--bg-canvas); color: var(--text-primary); font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", system-ui, sans-serif; font-size: 14px; line-height: 1.55; -webkit-font-smoothing: antialiased; }
body { padding: 16px; }
html.fleet-inline, html.fleet-inline body { height: auto !important; min-height: 0 !important; max-height: none !important; }
html.fleet-inline { overflow: auto !important; }
html.fleet-inline body { overflow: visible !important; }
* { scrollbar-color: var(--border-strong) transparent; scrollbar-width: thin; }
:where(.grid, .flex) > *, :where([style*="display: grid"], [style*="display:grid"], [style*="display: flex"], [style*="display:flex"]) > * { min-width: 0; }
:where(p, h1, h2, h3, h4, li, td, th) { overflow-wrap: anywhere; }
:where(img, svg, video, canvas) { max-width: 100%; height: auto; }
:where(audio) { max-width: 100%; }
:where(html.fleet-annotate-mode) [data-revision] { position: relative; outline: 1px dashed var(--brand-border); outline-offset: 4px; border-radius: 8px; }
#fleet-hover-ring { position: fixed; pointer-events: none; z-index: 99990; border: 1.5px dashed var(--brand); background: var(--brand-soft); border-radius: 6px; transition: all 60ms ease; display: none; }
#fleet-hover-tag { position: absolute; top: -21px; left: 0; background: var(--brand); color: #fff; font-size: 10.5px; font-weight: 600; padding: 1px 6px; border-radius: 4px; white-space: nowrap; max-width: 240px; overflow: hidden; text-overflow: ellipsis; }
.fleet-pin-dot { position: fixed; z-index: 99995; width: 22px; height: 22px; border-radius: 999px; background: var(--brand); color: #fff; font-size: 11px; font-weight: 700; display: grid; place-items: center; border: 2px solid var(--bg-canvas); box-shadow: 0 2px 8px rgba(0,0,0,0.3); cursor: pointer; transform: translate(-50%, -50%); }
.fleet-pin-pulse { outline: 2px solid var(--brand) !important; outline-offset: 3px !important; transition: outline-color 200ms ease; }
</style>`;

const FLEET_BRIDGE_JS = `<script id="fleet-canvas-bridge">
(function() {
  const params = new URLSearchParams(location.search);
  const channel = params.get("channel") || "";
  const isInline = params.get("mode") !== "expanded";
  if (params.get("theme") === "dark") document.documentElement.classList.add("dark");
  if (isInline) document.documentElement.classList.add("fleet-inline");
  let state = {};
  let annotateMode = false;
  const nativePlay = typeof HTMLMediaElement !== "undefined" ? HTMLMediaElement.prototype.play : null;
  const nativePause = typeof HTMLMediaElement !== "undefined" ? HTMLMediaElement.prototype.pause : null;
  const shouldGateStartup = Boolean(channel && isInline && window.parent && window.parent !== window);
  let mediaState = shouldGateStartup ? "pending" : "active";
  const pendingPlays = [];
  const pendingAutoplays = [];
  let startupTimer = 0;
  let pins = [];
  let pointerDown = null;
  let suppressNextClick = false;
  const post = (payload) => window.parent && window.parent.postMessage({ ...payload, channel }, "*");

  const abortPlayError = () => new DOMException("The play() request was interrupted by a call to pause().", "AbortError");
  const pauseNative = (media) => {
    if (nativePause) nativePause.call(media);
    else media.pause();
  };
  const settleMediaStartup = (inactive) => {
    if (mediaState !== "pending") return;
    mediaState = inactive ? "inactive" : "active";
    if (startupTimer) { clearTimeout(startupTimer); startupTimer = 0; }
    const queued = pendingPlays.splice(0);
    const autoplays = pendingAutoplays.splice(0);
    if (mediaState === "inactive") {
      document.querySelectorAll("video, audio").forEach(pauseNative);
      queued.forEach(({ media, reject }) => { pauseNative(media); reject(abortPlayError()); });
      autoplays.forEach(pauseNative);
    } else {
      queued.forEach(({ media, resolve, reject }) => {
        if (!nativePlay) { resolve(); return; }
        Promise.resolve(nativePlay.call(media)).then(resolve, reject);
      });
      autoplays.forEach((media) => {
        if (!nativePlay) return;
        Promise.resolve(nativePlay.call(media)).catch(() => {});
      });
    }
  };

  if (nativePlay && nativePause) {
    HTMLMediaElement.prototype.play = function () {
      if (mediaState === "active") return nativePlay.call(this);
      if (mediaState === "inactive") {
        pauseNative(this);
        return Promise.reject(abortPlayError());
      }
      return new Promise((resolve, reject) => {
        pendingPlays.push({ media: this, resolve, reject });
      });
    };
    HTMLMediaElement.prototype.pause = function () {
      for (let i = pendingPlays.length - 1; i >= 0; i--) {
        if (pendingPlays[i].media === this) {
          const [entry] = pendingPlays.splice(i, 1);
          entry.reject(abortPlayError());
        }
      }
      const autoIdx = pendingAutoplays.indexOf(this);
      if (autoIdx >= 0) pendingAutoplays.splice(autoIdx, 1);
      return nativePause.call(this);
    };
  }

  window.fleetCanvas = {
    getState: () => ({ ...state }),
    setState: (patch) => {
      if (!patch || typeof patch !== "object") return;
      state = { ...state, ...patch };
      post({ type: "fleet:state", patch });
    },
    emitAction: (label, detail) => post({ type: "fleet:action", label, detail }),
  };

  const ring = document.createElement("div");
  ring.id = "fleet-hover-ring";
  const tag = document.createElement("div");
  tag.id = "fleet-hover-tag";
  ring.appendChild(tag);

  const pinLayer = document.createElement("div");
  pinLayer.id = "fleet-pin-layer";

  const ensureOverlays = () => {
    if (document.body && !ring.parentNode) document.body.appendChild(ring);
    if (document.body && !pinLayer.parentNode) document.body.appendChild(pinLayer);
  };

  const cssPath = (el) => {
    if (!el || el === document.body || el === document.documentElement) return "body";
    if (el.id) return "#" + CSS.escape(el.id);
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.body && parts.length < 6) {
      let seg = cur.tagName.toLowerCase();
      if (cur.getAttribute("data-section")) seg += '[data-section="' + cur.getAttribute("data-section").replaceAll('"', '\\"') + '"]';
      else if (cur.parentElement) {
        const same = Array.from(cur.parentElement.children).filter((c) => c.tagName === cur.tagName);
        if (same.length > 1) seg += ":nth-of-type(" + (same.indexOf(cur) + 1) + ")";
      }
      parts.unshift(seg);
      cur = cur.parentElement;
    }
    return parts.join(" > ") || "body";
  };

  const targetLabel = (el) => {
    if (!el) return "Canvas";
    const sec = el.closest && el.closest("[data-section]");
    const secName = sec && sec.getAttribute("data-section");
    const heading = el.closest && el.closest("section,article,div")?.querySelector("h1,h2,h3,h4");
    const own = (el.getAttribute && (el.getAttribute("aria-label") || el.getAttribute("title"))) || "";
    const txt = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 60);
    if (secName && txt && txt !== secName && !secName.includes(txt)) return secName + " · " + txt.slice(0, 36);
    return secName || own || (heading && heading.textContent?.trim().slice(0, 48)) || txt || el.tagName.toLowerCase();
  };

  const renderPins = () => {
    ensureOverlays();
    pinLayer.innerHTML = "";
    if (!annotateMode) return;
    const { clientWidth: width, clientHeight: height } = document.documentElement;
    pins.forEach((p, idx) => {
      const el = p.selector ? document.querySelector(p.selector) : null;
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || r.right <= 0 || r.bottom <= 0 || r.left >= width || r.top >= height) return;
      const dot = document.createElement("button");
      dot.type = "button";
      dot.className = "fleet-pin-dot";
      dot.textContent = String(typeof p.num === "number" ? p.num : idx + 1);
      dot.title = p.comment || p.targetLabel || "Annotation";
      dot.style.left = Math.min(width - 14, Math.max(14, r.right - 6)) + "px";
      dot.style.top = Math.min(height - 14, Math.max(14, r.top + 6)) + "px";
      dot.addEventListener("click", (ev) => { ev.stopPropagation(); post({ type: "fleet:pin-focus", id: p.id }); });
      pinLayer.appendChild(dot);
    });
  };

  let lastSize = "";
  const reportHeight = () => {
    if (!isInline || !document.body) return;
    const rootEl = document.getElementById("fleet-canvas-root");
    if (rootEl && rootEl.childElementCount === 0) return;
    const htmlH = document.documentElement ? Math.ceil(document.documentElement.getBoundingClientRect().height) : 0;
    const bodyH = document.body ? Math.ceil(document.body.getBoundingClientRect().height) : 0;
    const bodyScrollH = document.body ? Math.ceil(document.body.scrollHeight) : 0;
    const rootH = rootEl ? Math.ceil(rootEl.getBoundingClientRect().height + 32) : 0;
    const height = Math.max(120, htmlH, bodyH, bodyScrollH, rootH);
    const viewportHeight = window.innerHeight;
    const viewportWidth = window.innerWidth;
    const size = [height, viewportHeight, viewportWidth].join(":");
    if (size === lastSize) return;
    lastSize = size;
    post({ type: "fleet:resize", height, viewportHeight, viewportWidth });
  };

  const isOverlay = (el) => !el || el === ring || el === tag || (pinLayer && pinLayer.contains(el));
  const isInteractive = (el) => {
    if (!el || !el.closest) return false;
    if (el.closest("button,a[href],input,select,textarea,option,optgroup,label,summary,video,audio,[contenteditable]:not([contenteditable='false']),[data-fleet-no-annotate]")) return true;
    const widget = el.closest("[role='button'],[role='checkbox'],[role='combobox'],[role='menuitem'],[role='menuitemcheckbox'],[role='menuitemradio'],[role='option'],[role='radio'],[role='switch'],[role='tab'],[role='slider'],[role='treeitem']");
    return Boolean(widget);
  };
  const pickAnnotatable = (el) => {
    if (!el || el.nodeType !== 1 || isOverlay(el) || el === document.documentElement || el === document.body) return null;
    if (el.id === "fleet-canvas-root") return null;
    return el;
  };

  document.addEventListener("pointerdown", (ev) => {
    if (!annotateMode) return;
    pointerDown = { x: ev.clientX, y: ev.clientY };
  }, true);

  document.addEventListener("mouseleave", () => { ring.style.display = "none"; }, true);

  document.addEventListener("mousemove", (ev) => {
    if (!annotateMode) { ring.style.display = "none"; return; }
    ensureOverlays();
    const el = pickAnnotatable(ev.target);
    if (!el || (!ev.altKey && isInteractive(el))) { ring.style.display = "none"; return; }
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) { ring.style.display = "none"; return; }
    ring.style.display = "block";
    ring.style.left = r.left + "px";
    ring.style.top = r.top + "px";
    ring.style.width = r.width + "px";
    ring.style.height = r.height + "px";
    tag.textContent = targetLabel(el);
  }, true);

  document.addEventListener("mouseup", (ev) => {
    if (!annotateMode) return;
    const selObj = window.getSelection();
    const sel = selObj?.toString().trim() || "";
    if (sel.length < 2) return;
    const el = pickAnnotatable(ev.target);
    if (!el || isInteractive(el)) return;
    suppressNextClick = true;
    setTimeout(() => { suppressNextClick = false; }, 0);
    const rect = selObj && selObj.rangeCount > 0 ? selObj.getRangeAt(0).getBoundingClientRect() : null;
    const x = rect && rect.width > 0 ? rect.right : ev.clientX;
    const y = rect && rect.height > 0 ? rect.bottom : ev.clientY;
    post({ type: "fleet:pin-request", targetLabel: targetLabel(el), selector: cssPath(el), quote: sel.slice(0, 180), clientX: x, clientY: y });
  }, true);

  document.addEventListener("click", (ev) => {
    if (suppressNextClick) { suppressNextClick = false; return; }
    if (!annotateMode) return;
    const el = pickAnnotatable(ev.target);
    if (!el) return;
    if (!ev.altKey && isInteractive(el)) return;
    const moved = pointerDown ? Math.hypot(ev.clientX - pointerDown.x, ev.clientY - pointerDown.y) : 0;
    const sel = window.getSelection()?.toString().trim() || "";
    if (moved > 6 && sel.length < 2) return;
    ev.preventDefault();
    ev.stopPropagation();
    const snippet = sel || (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 140);
    post({ type: "fleet:pin-request", targetLabel: targetLabel(el), selector: cssPath(el), quote: snippet, clientX: ev.clientX, clientY: ev.clientY });
  }, true);

  document.addEventListener("change", (ev) => {
    const el = ev.target;
    if (!el || !(el instanceof HTMLElement)) return;
    const key = el.getAttribute("data-fleet-state") || el.getAttribute("name");
    if (!key) return;
    const val = el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio") ? (el.type === "checkbox" ? el.checked : el.value) : el.value;
    window.fleetCanvas.setState({ [key]: val });
  }, true);

  window.addEventListener("message", (ev) => {
    const d = ev.data || {};
    if (d.channel && channel && d.channel !== channel) return;
    if (d.type === "fleet:theme") document.documentElement.classList.toggle("dark", d.theme === "dark");
    if (d.type === "fleet:init-state" && d.state && typeof d.state === "object") state = { ...state, ...d.state };
    if (d.type === "fleet:annotate-mode") {
      annotateMode = Boolean(d.enabled);
      document.documentElement.classList.toggle("fleet-annotate-mode", annotateMode);
      if (!annotateMode) ring.style.display = "none";
      renderPins();
    }
    if (ev.source === window.parent && d.channel === channel && (d.type === "fleet:media-startup" || d.type === "fleet:media-inactive")) {
      const nextInactive = d.inactive === true;
      if (mediaState === "pending") {
        settleMediaStartup(nextInactive);
      } else {
        mediaState = nextInactive ? "inactive" : "active";
        if (mediaState === "inactive") document.querySelectorAll("video, audio").forEach(pauseNative);
      }
    }
    if (d.type === "fleet:pins" && Array.isArray(d.pins)) { pins = d.pins; renderPins(); }
    if (d.type === "fleet:scroll-pin" && d.selector) {
      const el = document.querySelector(d.selector);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        el.classList.add("fleet-pin-pulse");
        setTimeout(() => el.classList.remove("fleet-pin-pulse"), 1400);
      }
    }
  });

  if (shouldGateStartup) {
    startupTimer = setTimeout(() => settleMediaStartup(false), 300);
    post({ type: "fleet:media-startup" });
  }

  window.addEventListener("scroll", renderPins, { passive: true });
  window.addEventListener("resize", () => { renderPins(); reportHeight(); });
  window.addEventListener("load", () => { reportHeight(); renderPins(); });
  document.addEventListener("DOMContentLoaded", () => { reportHeight(); renderPins(); post({ type: "fleet:ready" }); });
  document.addEventListener("play", (ev) => {
    const media = ev.target;
    if (!(media instanceof HTMLMediaElement)) return;
    if (mediaState === "inactive") {
      pauseNative(media);
    } else if (mediaState === "pending") {
      pauseNative(media);
      if (!pendingAutoplays.includes(media)) pendingAutoplays.push(media);
    }
  }, true);
  document.addEventListener("loadedmetadata", () => { reportHeight(); renderPins(); }, true);
  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => { reportHeight(); renderPins(); });
    const startRo = () => {
      if (document.documentElement) ro.observe(document.documentElement);
      if (document.body) ro.observe(document.body);
      const rootEl = document.getElementById("fleet-canvas-root");
      if (rootEl) ro.observe(rootEl);
      reportHeight();
    };
    if (document.body) startRo(); else document.addEventListener("DOMContentLoaded", startRo);
  } else if (document.body) {
    reportHeight();
  } else {
    document.addEventListener("DOMContentLoaded", reportHeight);
  }
  window.__fleetReportHeight = reportHeight;
})();
</script>`;

const htmlTrivia = /(?:\s|<!--(?:(?!-->)[\s\S])*-->)*/u.source;
const tagAttributes = /(?:[^"'<>]|"[^"]*"|'[^']*')*/u.source;
const htmlStart = new RegExp(`^${htmlTrivia}<!doctype\\s+html\\b${tagAttributes}>`, "iu");
const headStart = new RegExp(`${htmlStart.source}(?:${htmlTrivia}<html(?=[\\s/>])${tagAttributes}>)?(?:${htmlTrivia}<head(?=[\\s/>])${tagAttributes}>)?`, "iu");

export class CanvasStore {
  readonly rootDir: string;

  constructor(fleetHome: string) {
    this.rootDir = join(fleetHome, "board", "artifacts");
    mkdirSync(this.rootDir, { recursive: true });
  }

  private safeScope(scopeId: string): string {
    if (!/^[A-Za-z0-9._-]+$/u.test(scopeId)) throw new Error(`Invalid canvas scope '${scopeId}'.`);
    return scopeId;
  }

  private scopeDir(scopeId: string): string {
    return join(this.rootDir, this.safeScope(scopeId));
  }

  readManifest(scopeId: string): CanvasRevision[] {
    const p = join(this.scopeDir(scopeId), "manifest.json");
    if (!existsSync(p)) return [];
    try {
      const parsed = JSON.parse(readFileSync(p, "utf8")) as CanvasRevision[];
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  }

  save(scopeId: string, input: { readonly kind: "html" | "tsx"; readonly source: string; readonly title?: string; readonly summary?: string }): CanvasMeta {
    const err = validateCanvasSource(input.kind, input.source);
    if (err) throw new Error(err);
    const dir = this.scopeDir(scopeId);
    mkdirSync(dir, { recursive: true });
    const prev = this.readManifest(scopeId);
    const version = (prev.at(-1)?.version ?? 0) + 1;
    writeFileSync(join(dir, `v${version}.${input.kind}`), input.source, "utf8");
    const rev: CanvasRevision = {
      version,
      kind: input.kind,
      ...(input.title ? { title: input.title } : {}),
      ...(input.summary ? { summary: input.summary } : {}),
      createdAt: Date.now(),
    };
    const revisions = [...prev, rev];
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(revisions, null, 2), "utf8");
    return { scopeId: this.safeScope(scopeId), version, kind: input.kind, revisions };
  }

  readSource(scopeId: string, version?: number): { readonly revision: CanvasRevision; readonly source: string } | null {
    const revisions = this.readManifest(scopeId);
    const rev = version ? revisions.find((r) => r.version === version) : revisions.at(-1);
    if (!rev) return null;
    const p = join(this.scopeDir(scopeId), `v${rev.version}.${rev.kind}`);
    if (!existsSync(p)) return null;
    return { revision: rev, source: readFileSync(p, "utf8") };
  }

  async renderDocument(
    scopeId: string,
    version?: number,
    origin = "",
  ): Promise<string | null> {
    const found = this.readSource(scopeId, version);
    if (!found) return null;
    const { importMap } = await ensureCanvasSdk();
    const resolvedImports = Object.fromEntries(Object.entries(importMap).map(([k, v]) => [k, origin ? `${origin}${v}` : v]));
    const importMapTag = `<script type="importmap">${JSON.stringify({ imports: resolvedImports })}</script>`;
    const { revision, source } = found;
    if (revision.kind === "tsx") {
      const entryUrl = `${origin}/api/canvas/${encodeURIComponent(this.safeScope(scopeId))}/${revision.version}/entry.js`;
      return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
${FLEET_THEME_CSS}
${importMapTag}
${FLEET_BRIDGE_JS}
</head>
<body>
<div id="fleet-canvas-root"></div>
<script type="module">
import * as React from "react";
import { createRoot } from "react-dom/client";
class CanvasBoundary extends React.Component {
  constructor(p) { super(p); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  render() {
    if (this.state.error) return React.createElement("pre", { style: { color: "var(--danger)", background: "var(--danger-soft)", padding: "12px", borderRadius: "10px", fontSize: "12px", whiteSpace: "pre-wrap" } }, "Canvas render error: " + String(this.state.error?.message || this.state.error));
    return this.props.children;
  }
}
const root = document.getElementById("fleet-canvas-root");
try {
  const Mod = await import(${JSON.stringify(entryUrl)});
  const App = Mod.default || Mod.App || Object.values(Mod).find((v) => typeof v === "function");
  if (!App) {
    root.innerHTML = '<pre style="color:var(--danger);padding:12px">Canvas TSX module must export a default React component.</pre>';
  } else {
    createRoot(root).render(React.createElement(CanvasBoundary, null, React.createElement(App)));
    requestAnimationFrame(() => requestAnimationFrame(() => window.__fleetReportHeight?.()));
  }
} catch (err) {
  root.innerHTML = '<pre style="color:var(--danger);background:var(--danger-soft);padding:12px;border-radius:10px;font-size:12px;white-space:pre-wrap">Canvas load error: ' + String(err?.message || err) + '</pre>';
}
</script>
</body>
</html>`;
    }
    const html = source.replace(/^\uFEFF/u, "");
    const doc = htmlStart.test(html) ? html : `<!doctype html>
<html><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body>${html}</body></html>`;
    return doc.replace(headStart, (start) => `${start}\n${FLEET_THEME_CSS}\n${importMapTag}\n${FLEET_BRIDGE_JS}`);
  }

  renderEntryModule(scopeId: string, version: number): string | null {
    const found = this.readSource(scopeId, version);
    if (!found || found.revision.kind !== "tsx") return null;
    return transpileCanvasTsx(found.source);
  }
}
