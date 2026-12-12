import { createContext, createRef, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ButtonHTMLAttributes, type CSSProperties, type InputHTMLAttributes, type ReactNode, type Ref, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";

export const errorMessage = (e: unknown) => e instanceof Error ? e.message : String(e);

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
  const gradient = (name: string, [start, end]: readonly [string, string], coords?: { x1: number; y1: number; x2: number; y2: number }) => (
    <linearGradient id={id(name)} gradientUnits={coords && "userSpaceOnUse"} {...(coords ?? { x1: "0%", y1: "0%", x2: "100%", y2: "100%" })}>
      <stop offset="0%" stopColor={start} />
      <stop offset="100%" stopColor={end} />
    </linearGradient>
  );
  return (
    <svg ref={svgRef} xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none" aria-hidden="true" data-fleet-mark={theme} className={className}>
      <defs>
        {gradient("ne-a", c.neA, { x1: 59, y1: 5, x2: 26, y2: 30 })}
        {gradient("ne-b", c.neB, { x1: 59, y1: 5, x2: 36, y2: 38 })}
        {gradient("sw-a", c.swA, { x1: 29, y1: 26, x2: 5, y2: 59 })}
        {gradient("sw-b", c.swB, { x1: 38, y1: 35, x2: 5, y2: 59 })}
        {gradient("fn-a", c.fnA)}
        {gradient("fn-b", c.fnB)}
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

export const SidebarToggleContext = createContext<ReturnType<typeof useSidebarToggle>["context"] | null>(null);
export const useSidebarToggleContext = () => useContext(SidebarToggleContext);

const toggleRefs = () => ({ button: createRef<HTMLButtonElement>(), mark: createRef<SVGSVGElement>() });

export function useSidebarToggle(theme: "dark" | "light") {
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("fleet-sidebar-collapsed") === "1");
  const [flight, setFlight] = useState<{ id: number; direction: "close" | "open"; style: CSSProperties } | null>(null);
  const [refs] = useState(() => ({ shell: createRef<HTMLDivElement>(), sidebar: toggleRefs(), header: toggleRefs() }));
  const flightElRef = useRef<HTMLDivElement>(null);
  const flightSeq = useRef(0);
  const pending = useRef<{ from?: DOMRect; focus: boolean } | null>(null);

  useEffect(() => { localStorage.setItem("fleet-sidebar-collapsed", collapsed ? "1" : "0"); }, [collapsed]);

  const current = useRef(collapsed);
  current.current = collapsed;
  const toggle = useCallback(() => {
    const source = current.current ? refs.header : refs.sidebar;
    const button = source.button.current;
    pending.current = {
      from: (flightElRef.current ?? source.mark.current)?.getBoundingClientRect(),
      focus: !!button && document.activeElement === button && button.matches(":focus-visible"),
    };
    setCollapsed(!current.current);
  }, [refs]);

  useLayoutEffect(() => {
    if (!pending.current) return;
    const { from, focus } = pending.current;
    pending.current = null;
    const target = collapsed ? refs.header : refs.sidebar;
    if (focus) target.button.current?.focus();
    const dest = target.mark.current?.getBoundingClientRect();
    if (!from || !dest?.width || !matchMedia("(min-width: 48rem)").matches || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setFlight(null);
      return;
    }
    const left = dest.left - (collapsed ? refs.shell.current?.getBoundingClientRect().width ?? 0 : 0);
    const style = {
      left, top: dest.top, width: dest.width, height: dest.width,
      "--dx": `${from.left - left}px`,
      "--dy": `${from.top - dest.top}px`,
    };
    setFlight({ id: ++flightSeq.current, direction: collapsed ? "close" : "open", style });
  }, [collapsed, refs]);

  const finish = useCallback(() => setFlight((current) => current === flight ? null : current), [flight]);
  useEffect(() => {
    if (!flight) return;
    const timer = window.setTimeout(finish, 340);
    return () => window.clearTimeout(timer);
  }, [flight, finish]);

  const context = useMemo(() => ({ ...refs, theme, collapsed, flightHidden: !!flight, toggle }), [refs, theme, collapsed, flight, toggle]);

  const overlay = flight ? (
    <div
      key={flight.id}
      ref={flightElRef}
      aria-hidden="true"
      data-fleet-mark-flight={flight.direction}
      onAnimationEnd={(e) => { if (e.target === e.currentTarget) finish(); }}
      className="fleet-mark-flight pointer-events-none fixed z-50"
      style={flight.style}
    >
      <FleetMark theme={theme} className="h-full w-full" />
    </div>
  ) : null;

  return { collapsed, toggle, collapse: collapsed ? undefined : toggle, context, overlay };
}

export function SidebarOpenButton() {
  const ctx = useSidebarToggleContext();
  if (!ctx || !ctx.collapsed) return null;
  return (
    <button
      ref={ctx.header.button}
      type="button"
      onClick={ctx.toggle}
      title="Open sidebar (Cmd+B)"
      aria-label="Open sidebar"
      aria-expanded={false}
      data-sidebar-toggle="open"
      className={`fleet-press fleet-sidebar-toggle hidden md:inline-flex items-center justify-center rounded-lg p-1.5 cursor-pointer${ctx.flightHidden ? "" : " hover:bg-[var(--bg-hover)]"}`}
    >
      <FleetMark theme={ctx.theme} svgRef={ctx.header.mark} className={`h-[23px] w-[23px] shrink-0${ctx.flightHidden ? " opacity-0" : ""}`} />
    </button>
  );
}

export function PageFrame({ title, subtle, children }: { title: string; subtle?: boolean; children: ReactNode }) {
  return (
    <div className="flex flex-col h-full min-w-0 bg-[var(--bg-canvas)]">
      <header className={`h-14 shrink-0 px-4 sm:px-7 border-b ${subtle ? "border-transparent" : "border-[var(--border-hairline)]"} flex items-center gap-2`}>
        <SidebarOpenButton />
        <h1 className={`font-semibold tracking-tight ${subtle ? "m-0 text-[15px] text-[var(--text-secondary)]" : "text-[16px] text-[var(--text-primary)]"}`}>{title}</h1>
      </header>
      {children}
    </div>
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

export const Collapsible = ({ open, children }: { open: boolean; children: ReactNode }) => (
  <div className="fleet-collapse" data-open={open ? "true" : "false"} inert={!open}><div className="fleet-collapse-inner">{children}</div></div>
);

export const ShimmerText = ({ active = true, className = "", children }: { active?: boolean; className?: string; children: ReactNode }) => (
  <span className={[active && "fleet-shimmer", className].filter(Boolean).join(" ")}>{children}</span>
);

export function SegmentedControl<T extends string>({ options, value, onChange, ariaLabel }: { options: Array<{ value: T; label: ReactNode }>; value: T; onChange: (value: T) => void; ariaLabel: string }) {
  const containerRef = useRef<HTMLDivElement>(null), itemRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [thumb, setThumb] = useState({ left: 0, width: 0, ready: false });
  useLayoutEffect(() => {
    const measure = () => { const btn = itemRefs.current[value]; if (btn) setThumb({ left: btn.offsetLeft, width: btn.offsetWidth, ready: true }); };
    measure();
    if (!containerRef.current || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure); ro.observe(containerRef.current); return () => ro.disconnect();
  }, [value, options]);
  return (
    <div ref={containerRef} role="tablist" aria-label={ariaLabel} className="relative inline-flex items-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5 select-none">
      {thumb.ready && <span aria-hidden="true" className="absolute top-0.5 bottom-0.5 rounded-[9px] bg-[var(--bg-segment-thumb)] shadow-[var(--shadow-card)] pointer-events-none" style={{ width: thumb.width, transform: `translateX(${thumb.left - 2}px)`, transition: "transform 240ms var(--ease-enter), width 240ms var(--ease-enter)" }} />}
      {options.map((opt) => {
        const active = opt.value === value;
        return <button key={opt.value} ref={(el) => { itemRefs.current[opt.value] = el; }} type="button" role="tab" aria-selected={active} onClick={() => onChange(opt.value)} className={`relative z-10 inline-flex items-center gap-1.5 rounded-[9px] font-medium transition-colors duration-150 cursor-pointer px-3 py-1 text-[12.5px] ${active ? "text-[var(--text-primary)]" : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"}`}>{opt.label}</button>;
      })}
    </div>
  );
}

type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
type ButtonSize = "xs" | "sm";
type Tone = "neutral" | "ok" | "warn" | "danger" | "info" | "brand";
const BTN_V: Record<ButtonVariant, string> = {
  primary: "bg-[var(--accent-bg)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] border border-transparent",
  secondary: "bg-[var(--bg-surface)] text-[var(--text-primary)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)]",
  ghost: "bg-transparent text-[var(--text-secondary)] border border-transparent hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]",
  danger: "bg-transparent text-[var(--danger)] border border-[var(--border-subtle)] hover:bg-[var(--danger-soft)] hover:border-transparent",
};
const BTN_S: Record<ButtonSize, string> = { xs: "h-8 px-3 text-[13px] rounded-lg gap-1.5", sm: "h-9 px-3.5 text-[13.5px] rounded-lg gap-2" };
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
