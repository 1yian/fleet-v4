import { useLayoutEffect, useRef, type ComponentProps, type RefObject } from "react";
import { twMerge } from "tailwind-merge";

type DialogProps = Pick<ComponentProps<"dialog">, "children" | "className" | "aria-hidden"> & {
  "aria-label": string;
  ref?: RefObject<HTMLDialogElement | null>;
  open: boolean;
  onDismiss: () => void;
  busy?: boolean;
  initialFocus?: RefObject<HTMLElement | null>;
  variant?: "modal" | "drawer";
};

export function Dialog({ ref, open, onDismiss, busy, initialFocus, variant = "modal", className, ...props }: DialogProps) {
  const local = useRef<HTMLDialogElement>(null);
  const dialog = ref ?? local;
  useLayoutEffect(() => {
    const node = dialog.current;
    if (!open || !node) return;
    node.showModal();
    initialFocus?.current?.focus({ preventScroll: true });
    return () => node.close();
  }, [dialog, open, initialFocus]);

  return (
    <dialog
      {...props}
      ref={dialog}
      data-slot="dialog"
      inert={!open}
      onCancel={event => { event.preventDefault(); if (!busy) onDismiss(); }}
      onClick={event => { if (!busy && event.target === event.currentTarget) onDismiss(); }}
      className={twMerge(variant === "drawer"
        ? "fleet-mobile-drawer fixed inset-0 m-0 h-dvh w-full max-h-none max-w-none overflow-hidden bg-transparent text-[var(--text-primary)] backdrop:bg-transparent"
        : "fleet-dialog fixed inset-x-0 top-[min(14dvh,6rem)] mx-auto w-[calc(100%-2rem)] rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-popover)] backdrop:bg-black/45", className)}
    />
  );
}
