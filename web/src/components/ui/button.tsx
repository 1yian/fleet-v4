import type { ComponentProps } from "react";
import { twMerge } from "tailwind-merge";

const variants = {
  primary: "bg-[var(--accent-bg)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] border border-transparent",
  secondary: "bg-[var(--bg-surface)] text-[var(--text-primary)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)]",
  ghost: "bg-transparent text-[var(--text-secondary)] border border-transparent hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]",
  danger: "bg-transparent text-[var(--danger)] border border-[var(--border-subtle)] hover:bg-[var(--danger-soft)] hover:border-transparent",
  link: "underline",
  menu: "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]",
  plain: "",
};
const sizes = {
  xs: "h-8 px-3 text-[13px] rounded-lg gap-1.5",
  sm: "h-9 px-3.5 text-[13.5px] rounded-lg gap-2",
};

type ButtonProps = ComponentProps<"button"> & { variant?: keyof typeof variants; size?: keyof typeof sizes };

export function Button({ variant = "secondary", size = "sm", className, type = "button", ...props }: ButtonProps) {
  const action = variant !== "plain" && variant !== "link" && variant !== "menu";
  return (
    <button
      data-slot="button"
      type={type}
      className={twMerge(
        "cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand)]",
        action && "fleet-press inline-flex items-center justify-center font-medium",
        action && sizes[size], variants[variant], className,
      )}
      {...props}
    />
  );
}

const iconSizes = {
  default: "size-[44px] sm:size-8",
  sm: "size-8",
  toolbar: "size-9 md:size-8 text-[var(--text-secondary)] disabled:opacity-45",
  auto: "",
};
type IconButtonProps = ComponentProps<"button"> & { size?: keyof typeof iconSizes } & ({ "aria-label": string } | { title: string });

export function IconButton({ size = "default", className, title, "aria-label": label = title, ...props }: IconButtonProps) {
  return <Button variant="plain" data-slot="icon-button" title={title} aria-label={label} className={twMerge(
    "fleet-press inline-grid shrink-0 place-items-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]",
    iconSizes[size], className,
  )} {...props} />;
}
