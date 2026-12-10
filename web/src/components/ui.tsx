import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ButtonHTMLAttributes, type CSSProperties, type InputHTMLAttributes, type ReactNode, type Ref, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";

const MERIDIAN_PALETTE = {
  light: {
    neA: ["#818cf8", "#4f46e5"],
    neB: ["#4338ca", "#1e1b4b"],
    swA: ["#18181b", "#09090b"],
    swB: ["#71717a", "#27272a"],
    fnA: ["#18181b", "#09090b"],
    fnB: ["#52525b", "#27272a"],
  },
  dark: {
    neA: ["#c7d2fe", "#6366f1"],
    neB: ["#6366f1", "#312e81"],
    swA: ["#ffffff", "#cbd5e1"],
    swB: ["#94a3b8", "#334155"],
    fnA: ["#f4f4f5", "#a1a1aa"],
    fnB: ["#71717a", "#3f3f46"],
  },
} as const;

export function FleetMark({ theme, className = "h-[23px] w-[23px] shrink-0", svgRef }: { theme: "dark" | "light"; className?: string; svgRef?: Ref<SVGSVGElement> }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const suffix = theme === "dark" ? "d" : "l";
  const c = MERIDIAN_PALETTE[theme];
  const id = (name: string) => `${uid}-${name}-${suffix}`;
  return (
    <svg ref={svgRef} xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none" aria-hidden="true" data-fleet-mark={theme} className={className}>
      <defs>
        <linearGradient id={id("ne-a")} x1="59" y1="5" x2="26" y2="30" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={c.neA[0]} />
          <stop offset="100%" stopColor={c.neA[1]} />
        </linearGradient>
        <linearGradient id={id("ne-b")} x1="59" y1="5" x2="36" y2="38" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={c.neB[0]} />
          <stop offset="100%" stopColor={c.neB[1]} />
        </linearGradient>
        <linearGradient id={id("sw-a")} x1="29" y1="26" x2="5" y2="59" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={c.swA[0]} />
          <stop offset="100%" stopColor={c.swA[1]} />
        </linearGradient>
        <linearGradient id={id("sw-b")} x1="38" y1="35" x2="5" y2="59" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={c.swB[0]} />
          <stop offset="100%" stopColor={c.swB[1]} />
        </linearGradient>
        <linearGradient id={id("fn-a")} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor={c.fnA[0]} />
          <stop offset="100%" stopColor={c.fnA[1]} />
        </linearGradient>
        <linearGradient id={id("fn-b")} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor={c.fnB[0]} />
          <stop offset="100%" stopColor={c.fnB[1]} />
        </linearGradient>
      </defs>
      <g className="fleet-mark-needle">
        <polygon fill={`url(#${id("ne-a")})`} points="59,5 26,18 34.5,29.5" />
        <polygon fill={`url(#${id("ne-b")})`} points="59,5 46,38 34.5,29.5" />
        <polygon fill={`url(#${id("sw-a")})`} points="5,59 18,26 29.5,34.5" />
        <polygon fill={`url(#${id("sw-b")})`} points="5,59 38,46 29.5,34.5" />
      </g>
      <g className="fleet-mark-fins">
        <polygon fill={`url(#${id("fn-a")})`} points="6,6 24.5,13 18.5,18.5" />
        <polygon fill={`url(#${id("fn-b")})`} points="6,6 13,24.5 18.5,18.5" />
        <polygon fill={`url(#${id("fn-a")})`} points="58,58 51,39.5 45.5,45.5" />
        <polygon fill={`url(#${id("fn-b")})`} points="58,58 39.5,51 45.5,45.5" />
      </g>
    </svg>
  );
}

interface SidebarToggleContextValue {
  theme: "dark" | "light";
  collapsed: boolean;
  flightHidden: boolean;
  toggle: () => void;
  registerShell: (el: HTMLDivElement | null) => void;
  registerSidebarMark: (el: SVGSVGElement | null) => void;
  registerHeaderMark: (el: SVGSVGElement | null) => void;
  registerSidebarButton: (el: HTMLButtonElement | null) => void;
  registerHeaderButton: (el: HTMLButtonElement | null) => void;
}

export const SidebarToggleContext = createContext<SidebarToggleContextValue | null>(null);
export const useSidebarToggleContext = () => useContext(SidebarToggleContext);

interface MarkFlight {
  id: number;
  direction: "close" | "open";
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  size: number;
}

export function useSidebarToggle(theme: "dark" | "light") {
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("fleet-sidebar-collapsed") === "1");
  const [flight, setFlight] = useState<MarkFlight | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const sidebarMarkRef = useRef<SVGSVGElement | null>(null);
  const headerMarkRef = useRef<SVGSVGElement | null>(null);
  const sidebarButtonRef = useRef<HTMLButtonElement | null>(null);
  const headerButtonRef = useRef<HTMLButtonElement | null>(null);
  const flightElRef = useRef<HTMLDivElement | null>(null);
  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;
  const prevCollapsedRef = useRef(collapsed);
  const pendingFromRef = useRef<DOMRect | null>(null);
  const restoreFocusRef = useRef(false);
  const flightSeqRef = useRef(0);

  useEffect(() => { localStorage.setItem("fleet-sidebar-collapsed", collapsed ? "1" : "0"); }, [collapsed]);

  const setSidebarState = useCallback((next: boolean) => {
    if (next === collapsedRef.current) return;
    const active = document.activeElement;
    const outgoingButton = collapsedRef.current ? headerButtonRef.current : sidebarButtonRef.current;
    restoreFocusRef.current = Boolean(outgoingButton && active === outgoingButton && outgoingButton.matches(":focus-visible"));
    const sourceEl = flightElRef.current ?? (collapsedRef.current ? headerMarkRef.current : sidebarMarkRef.current);
    pendingFromRef.current = sourceEl ? sourceEl.getBoundingClientRect() : null;
    setCollapsed(next);
  }, []);

  const toggle = useCallback(() => setSidebarState(!collapsedRef.current), [setSidebarState]);
  const collapse = useCallback(() => setSidebarState(true), [setSidebarState]);

  useLayoutEffect(() => {
    if (prevCollapsedRef.current === collapsed) return;
    prevCollapsedRef.current = collapsed;
    const from = pendingFromRef.current;
    pendingFromRef.current = null;
    if (restoreFocusRef.current) {
      restoreFocusRef.current = false;
      (collapsed ? headerButtonRef.current : sidebarButtonRef.current)?.focus();
    }
    if (!from || !matchMedia("(min-width: 48rem)").matches || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setFlight(null);
      return;
    }
    if (collapsed) {
      const dest = headerMarkRef.current?.getBoundingClientRect();
      if (!dest || dest.width === 0) { setFlight(null); return; }
      const shellWidth = shellRef.current?.getBoundingClientRect().width ?? 0;
      setFlight({ id: ++flightSeqRef.current, direction: "close", fromX: from.left, fromY: from.top, toX: dest.left - shellWidth, toY: dest.top, size: dest.width });
    } else {
      const dest = sidebarMarkRef.current?.getBoundingClientRect();
      if (!dest || dest.width === 0) { setFlight(null); return; }
      setFlight({ id: ++flightSeqRef.current, direction: "open", fromX: from.left, fromY: from.top, toX: dest.left, toY: dest.top, size: dest.width });
    }
  }, [collapsed]);

  useEffect(() => {
    if (!flight) return;
    const timer = window.setTimeout(() => setFlight((cur) => (cur?.id === flight.id ? null : cur)), 340);
    return () => window.clearTimeout(timer);
  }, [flight]);

  const registerShell = useCallback((el: HTMLDivElement | null) => { shellRef.current = el; }, []);
  const registerSidebarMark = useCallback((el: SVGSVGElement | null) => { sidebarMarkRef.current = el; }, []);
  const registerHeaderMark = useCallback((el: SVGSVGElement | null) => { headerMarkRef.current = el; }, []);
  const registerSidebarButton = useCallback((el: HTMLButtonElement | null) => { sidebarButtonRef.current = el; }, []);
  const registerHeaderButton = useCallback((el: HTMLButtonElement | null) => { headerButtonRef.current = el; }, []);

  const context = useMemo<SidebarToggleContextValue>(() => ({
    theme,
    collapsed,
    flightHidden: flight !== null,
    toggle,
    registerShell,
    registerSidebarMark,
    registerHeaderMark,
    registerSidebarButton,
    registerHeaderButton,
  }), [theme, collapsed, flight, toggle, registerShell, registerSidebarMark, registerHeaderMark, registerSidebarButton, registerHeaderButton]);

  const overlay = flight ? (
    <div
      key={flight.id}
      ref={flightElRef}
      aria-hidden="true"
      data-fleet-mark-flight={flight.direction}
      onAnimationEnd={(e) => { if (e.target === e.currentTarget) setFlight((cur) => (cur?.id === flight.id ? null : cur)); }}
      className="fleet-mark-flight pointer-events-none fixed z-50"
      style={{
        left: flight.toX,
        top: flight.toY,
        width: flight.size,
        height: flight.size,
        "--dx": `${flight.fromX - flight.toX}px`,
        "--dy": `${flight.fromY - flight.toY}px`,
      } as CSSProperties}
    >
      <FleetMark theme={theme} className="h-full w-full" />
    </div>
  ) : null;

  return { collapsed, toggle, collapse, context, overlay };
}

export function SidebarOpenButton() {
  const ctx = useSidebarToggleContext();
  if (!ctx || !ctx.collapsed) return null;
  return (
    <button
      ref={ctx.registerHeaderButton}
      type="button"
      onClick={ctx.toggle}
      title="Open sidebar (Cmd+B)"
      aria-label="Open sidebar"
      aria-expanded={false}
      data-sidebar-toggle="open"
      className={`fleet-press fleet-sidebar-toggle hidden md:inline-flex items-center justify-center rounded-lg p-1.5 cursor-pointer${ctx.flightHidden ? "" : " hover:bg-[var(--bg-hover)]"}`}
    >
      <FleetMark theme={ctx.theme} svgRef={ctx.registerHeaderMark} className={`h-[23px] w-[23px] shrink-0${ctx.flightHidden ? " opacity-0" : ""}`} />
    </button>
  );
}

export const Chevron = ({ open, className = "", size }: { open: boolean; className?: string; size?: number }) => (
  <ChevronRight size={size} aria-hidden className={`${size ? "" : "h-3.5 w-3.5"} shrink-0 transition-transform duration-200 ease-[var(--ease-enter)] ${open ? "rotate-90" : ""} ${className}`} />
);

export function usePresence(open: boolean, exitMs = 180): { mounted: boolean; state: "entering" | "open" | "exiting" } {
  const [mounted, setMounted] = useState(open);
  const [state, setState] = useState<"entering" | "open" | "exiting">(open ? "open" : "exiting");
  useEffect(() => {
    if (open) {
      setMounted(true); setState("entering");
      let raf2 = 0;
      const raf1 = requestAnimationFrame(() => { raf2 = requestAnimationFrame(() => setState("open")); });
      return () => { cancelAnimationFrame(raf1); cancelAnimationFrame(raf2); };
    }
    if (!mounted) return;
    setState("exiting");
    const timer = window.setTimeout(() => setMounted(false), exitMs);
    return () => window.clearTimeout(timer);
  }, [open, exitMs, mounted]);
  return { mounted, state };
}

export const Collapsible = ({ open, children, className = "" }: { open: boolean; children: ReactNode; className?: string }) => (
  <div className={`fleet-collapse ${className}`} data-open={open ? "true" : "false"} inert={!open}><div className="fleet-collapse-inner">{children}</div></div>
);

export const ShimmerText = ({ active = true, className = "", children }: { active?: boolean; className?: string; children: ReactNode }) => (
  <span className={[active && "fleet-shimmer", className].filter(Boolean).join(" ")}>{children}</span>
);

export function SegmentedControl<T extends string>({ options, value, onChange, size = "sm", ariaLabel }: { options: Array<{ value: T; label: ReactNode }>; value: T; onChange: (value: T) => void; size?: "xs" | "sm"; ariaLabel?: string }) {
  const containerRef = useRef<HTMLDivElement>(null), itemRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [thumb, setThumb] = useState({ left: 0, width: 0, ready: false });
  useLayoutEffect(() => {
    const measure = () => { const btn = itemRefs.current[value]; if (btn) setThumb({ left: btn.offsetLeft, width: btn.offsetWidth, ready: true }); };
    measure();
    if (!containerRef.current || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure); ro.observe(containerRef.current); return () => ro.disconnect();
  }, [value, options]);
  const pad = size === "xs" ? "px-3 py-1 text-[12.5px]" : "px-3.5 py-1.5 text-[13px]";
  return (
    <div ref={containerRef} role="tablist" aria-label={ariaLabel} className="relative inline-flex items-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5 select-none">
      {thumb.ready && <span aria-hidden="true" className="absolute top-0.5 bottom-0.5 rounded-[9px] bg-[var(--bg-segment-thumb)] shadow-[var(--shadow-card)] pointer-events-none" style={{ width: thumb.width, transform: `translateX(${thumb.left - 2}px)`, transition: "transform 240ms var(--ease-enter), width 240ms var(--ease-enter)" }} />}
      {options.map((opt) => {
        const active = opt.value === value;
        return <button key={opt.value} ref={(el) => { itemRefs.current[opt.value] = el; }} type="button" role="tab" aria-selected={active} onClick={() => onChange(opt.value)} className={`relative z-10 inline-flex items-center gap-1.5 rounded-[9px] font-medium transition-colors duration-150 cursor-pointer ${pad} ${active ? "text-[var(--text-primary)]" : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"}`}>{opt.label}</button>;
      })}
    </div>
  );
}

type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
type ButtonSize = "xs" | "sm" | "md";
type Tone = "neutral" | "ok" | "warn" | "danger" | "info" | "brand";
const BTN_V: Record<ButtonVariant, string> = {
  primary: "bg-[var(--accent-bg)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] border border-transparent",
  secondary: "bg-[var(--bg-surface)] text-[var(--text-primary)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)]",
  ghost: "bg-transparent text-[var(--text-secondary)] border border-transparent hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]",
  danger: "bg-transparent text-[var(--danger)] border border-[var(--border-subtle)] hover:bg-[var(--danger-soft)] hover:border-transparent",
};
const BTN_S: Record<ButtonSize, string> = { xs: "h-8 px-3 text-[13px] rounded-lg gap-1.5", sm: "h-9 px-3.5 text-[13.5px] rounded-lg gap-2", md: "h-10 px-4 text-[14px] rounded-xl gap-2" };
const BADGE_T: Record<Tone, string> = { neutral: "bg-[var(--bg-elevated)] text-[var(--text-secondary)] border-[var(--border-subtle)]", ok: "bg-[var(--ok-soft)] text-[var(--ok)] border-transparent", warn: "bg-[var(--warn-soft)] text-[var(--warn)] border-transparent", danger: "bg-[var(--danger-soft)] text-[var(--danger)] border-transparent", info: "bg-[var(--info-soft)] text-[var(--info)] border-transparent", brand: "bg-[var(--brand-soft)] text-[var(--brand)] border-[var(--brand-border)]" };
const DOT_T: Record<Tone, string> = { neutral: "bg-[var(--text-muted)]", ok: "bg-[var(--ok)]", warn: "bg-[var(--warn)]", danger: "bg-[var(--danger)]", info: "bg-[var(--info)]", brand: "bg-[var(--brand)]" };
const FIELD_BASE = "rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-strong)] focus:outline-none transition-colors";
const FIELD_CLS = `text-[14px] ${FIELD_BASE}`;

export const Button = ({ variant = "secondary", size = "sm", className = "", type = "button", ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; size?: ButtonSize; ref?: Ref<HTMLButtonElement> }) => (
  <button type={type} className={`fleet-press inline-flex items-center justify-center font-medium cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand)] ${BTN_V[variant]} ${BTN_S[size]} ${className}`} {...props} />
);
export const Badge = ({ tone = "neutral", className = "", children }: { tone?: Tone; className?: string; children: ReactNode }) => (
  <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[12px] font-medium leading-5 whitespace-nowrap ${BADGE_T[tone]} ${className}`}>{children}</span>
);
export const StatusDot = ({ tone = "neutral", pulse = false }: { tone?: Tone; pulse?: boolean }) => (
  <span className={`inline-block h-2 w-2 rounded-full shrink-0 ${DOT_T[tone]} ${pulse ? "animate-pulse-soft" : ""}`} />
);
export const Input = ({ className = "", ...props }: InputHTMLAttributes<HTMLInputElement>) => <input className={`h-9 w-full px-3 ${FIELD_CLS} ${className}`} {...props} />;
export const Select = ({ className = "", ...props }: SelectHTMLAttributes<HTMLSelectElement>) => (
  <span className={`relative inline-flex items-center text-[14px] ${className}`}>
    <select className={`h-9 w-full appearance-none pl-3 pr-8 text-[inherit] cursor-pointer ${FIELD_BASE}`} {...props} />
    <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
  </span>
);
export const Textarea = ({ className = "", ...props }: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea className={`w-full p-3 ${FIELD_CLS} ${className}`} {...props} />;

export const SettingSection = ({ title, description, action, children }: { title: string; description?: string; action?: ReactNode; children: ReactNode }) => (
  <section className="space-y-3">
    <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
      <div className="flex-1 min-w-[min(100%,16rem)]">
        <h2 className="text-[15.5px] font-semibold tracking-tight text-[var(--text-primary)]">{title}</h2>
        {description && <p className="mt-0.5 text-[13px] text-[var(--text-muted)]">{description}</p>}
      </div>
      {action}
    </div>
    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] divide-y divide-[var(--border-hairline)] overflow-hidden transition-colors">{children}</div>
  </section>
);

export const SettingRow = ({ label, description, children, vertical = false, truncateLabel = false }: { label: string; description?: string; children: ReactNode; vertical?: boolean; truncateLabel?: boolean }) => (
  <div className={vertical ? "px-5 py-4 space-y-2.5" : "px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4"}>
    <div className="min-w-0">
      <div {...(truncateLabel ? { title: label } : {})} className={`text-[14.5px] font-medium text-[var(--text-primary)] ${truncateLabel ? "truncate" : ""}`}>{label}</div>
      {description && <div className="mt-0.5 text-[13px] text-[var(--text-muted)]">{description}</div>}
    </div>
    <div className={vertical ? "" : "shrink-0 flex items-center gap-2.5"}>{children}</div>
  </div>
);
