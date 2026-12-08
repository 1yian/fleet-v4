import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from "react";

export function usePresence(open: boolean, exitMs = 180): { mounted: boolean; state: "entering" | "open" | "exiting" } {
  const [mounted, setMounted] = useState(open);
  const [state, setState] = useState<"entering" | "open" | "exiting">(open ? "open" : "exiting");

  useEffect(() => {
    if (open) {
      setMounted(true);
      setState("entering");
      let raf2 = 0;
      const raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => setState("open"));
      });
      return () => {
        cancelAnimationFrame(raf1);
        cancelAnimationFrame(raf2);
      };
    }
    if (!mounted) return;
    setState("exiting");
    const timer = window.setTimeout(() => setMounted(false), exitMs);
    return () => window.clearTimeout(timer);
  }, [open, exitMs, mounted]);

  return { mounted, state };
}

export function Collapsible({
  open,
  children,
  className = "",
}: {
  open: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`fleet-collapse ${className}`} data-open={open ? "true" : "false"} aria-hidden={!open}>
      <div className="fleet-collapse-inner">{children}</div>
    </div>
  );
}

export function ShimmerText({
  active = true,
  className = "",
  children,
}: {
  active?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return <span className={`${active ? "fleet-shimmer" : ""} ${className}`}>{children}</span>;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  size = "sm",
  ariaLabel,
}: {
  options: Array<{ value: T; label: ReactNode }>;
  value: T;
  onChange: (value: T) => void;
  size?: "xs" | "sm";
  ariaLabel?: string;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [thumb, setThumb] = useState<{ left: number; width: number; ready: boolean }>({
    left: 0,
    width: 0,
    ready: false,
  });

  useLayoutEffect(() => {
    const measure = () => {
      const btn = itemRefs.current[value];
      if (!btn) return;
      setThumb({ left: btn.offsetLeft, width: btn.offsetWidth, ready: true });
    };
    measure();
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(container);
    return () => ro.disconnect();
  }, [value, options]);

  const pad = size === "xs" ? "px-3 py-1 text-[12.5px]" : "px-3.5 py-1.5 text-[13px]";

  return (
    <div
      ref={containerRef}
      role="tablist"
      aria-label={ariaLabel}
      className="relative inline-flex items-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5 select-none"
    >
      {thumb.ready && (
        <span
          aria-hidden="true"
          className="absolute top-0.5 bottom-0.5 rounded-[9px] bg-[var(--bg-segment-thumb)] shadow-[var(--shadow-card)] pointer-events-none"
          style={{
            width: thumb.width,
            transform: `translateX(${thumb.left - 2}px)`,
            transition: "transform 240ms var(--ease-enter), width 240ms var(--ease-enter)",
          }}
        />
      )}
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            ref={(el) => {
              itemRefs.current[opt.value] = el;
            }}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(opt.value)}
            className={`relative z-10 inline-flex items-center gap-1.5 rounded-[9px] font-medium transition-colors duration-150 cursor-pointer ${pad} ${
              active ? "text-[var(--text-primary)]" : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
type ButtonSize = "xs" | "sm" | "md";

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary:
    "bg-[var(--accent-bg)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] border border-transparent",
  secondary:
    "bg-[var(--bg-surface)] text-[var(--text-primary)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)]",
  ghost:
    "bg-transparent text-[var(--text-secondary)] border border-transparent hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]",
  danger:
    "bg-transparent text-[var(--danger)] border border-[var(--border-subtle)] hover:bg-[var(--danger-soft)] hover:border-transparent",
};

const BUTTON_SIZES: Record<ButtonSize, string> = {
  xs: "h-8 px-3 text-[13px] rounded-lg gap-1.5",
  sm: "h-9 px-3.5 text-[13.5px] rounded-lg gap-2",
  md: "h-10 px-4 text-[14px] rounded-xl gap-2",
};

export function Button({
  variant = "secondary",
  size = "sm",
  className = "",
  type = "button",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; size?: ButtonSize }) {
  return (
    <button
      type={type}
      className={`fleet-press inline-flex items-center justify-center font-medium cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand)] ${BUTTON_VARIANTS[variant]} ${BUTTON_SIZES[size]} ${className}`}
      {...props}
    />
  );
}

type Tone = "neutral" | "ok" | "warn" | "danger" | "info" | "brand";

const BADGE_TONES: Record<Tone, string> = {
  neutral: "bg-[var(--bg-elevated)] text-[var(--text-secondary)] border-[var(--border-subtle)]",
  ok: "bg-[var(--ok-soft)] text-[var(--ok)] border-transparent",
  warn: "bg-[var(--warn-soft)] text-[var(--warn)] border-transparent",
  danger: "bg-[var(--danger-soft)] text-[var(--danger)] border-transparent",
  info: "bg-[var(--info-soft)] text-[var(--info)] border-transparent",
  brand: "bg-[var(--brand-soft)] text-[var(--brand)] border-[var(--brand-border)]",
};

export function Badge({
  tone = "neutral",
  className = "",
  children,
}: {
  tone?: Tone;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[12px] font-medium leading-5 whitespace-nowrap ${BADGE_TONES[tone]} ${className}`}
    >
      {children}
    </span>
  );
}

const DOT_TONES: Record<Tone, string> = {
  neutral: "bg-[var(--text-muted)]",
  ok: "bg-[var(--ok)]",
  warn: "bg-[var(--warn)]",
  danger: "bg-[var(--danger)]",
  info: "bg-[var(--info)]",
  brand: "bg-[var(--brand)]",
};

export function StatusDot({ tone = "neutral", pulse = false }: { tone?: Tone; pulse?: boolean }) {
  return <span className={`inline-block h-2 w-2 rounded-full shrink-0 ${DOT_TONES[tone]} ${pulse ? "animate-pulse-soft" : ""}`} />;
}

export function Input({ className = "", ...props }: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={`h-9 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-[14px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-strong)] focus:outline-none transition-colors ${className}`}
      {...props}
    />
  );
}

export function Select({ className = "", ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      className={`h-9 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-[14px] text-[var(--text-primary)] focus:border-[var(--border-strong)] focus:outline-none transition-colors ${className}`}
      {...props}
    />
  );
}

export function Textarea({ className = "", ...props }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      className={`w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 text-[14px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-strong)] focus:outline-none transition-colors ${className}`}
      {...props}
    />
  );
}

export function SettingSection({
  title,
  description,
  action,
  children,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="space-y-3">
      <div className="flex items-end justify-between gap-3">
        <div>
          <h2 className="text-[15.5px] font-semibold tracking-tight text-[var(--text-primary)]">{title}</h2>
          {description && <p className="mt-0.5 text-[13px] text-[var(--text-muted)]">{description}</p>}
        </div>
        {action}
      </div>
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] divide-y divide-[var(--border-hairline)] overflow-hidden transition-colors">
        {children}
      </div>
    </section>
  );
}

export function SettingRow({
  label,
  description,
  children,
  vertical = false,
}: {
  label: string;
  description?: string;
  children: ReactNode;
  vertical?: boolean;
}) {
  if (vertical) {
    return (
      <div className="px-5 py-4 space-y-2.5">
        <div>
          <div className="text-[14.5px] font-medium text-[var(--text-primary)]">{label}</div>
          {description && <div className="mt-0.5 text-[13px] text-[var(--text-muted)]">{description}</div>}
        </div>
        <div>{children}</div>
      </div>
    );
  }
  return (
    <div className="px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
      <div className="min-w-0">
        <div className="text-[14.5px] font-medium text-[var(--text-primary)]">{label}</div>
        {description && <div className="mt-0.5 text-[13px] text-[var(--text-muted)]">{description}</div>}
      </div>
      <div className="shrink-0 flex items-center gap-2.5">{children}</div>
    </div>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="inline-flex items-center rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
      {children}
    </kbd>
  );
}
