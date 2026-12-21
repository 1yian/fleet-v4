import * as CheckboxPrimitive from "@radix-ui/react-checkbox";
import { Check } from "lucide-react";
import type { ComponentProps } from "react";
import { twMerge } from "tailwind-merge";

export const fieldStyle = "rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-strong)] focus:outline-none transition-colors disabled:cursor-not-allowed disabled:opacity-50";
const field = {
  default: `${fieldStyle} text-[14px]`,
  dialog: `${fieldStyle} rounded-xl text-base sm:text-[13.5px]`,
  inline: "bg-transparent text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none",
};

type InputProps = Omit<ComponentProps<"input">, "type"> & {
  type?: "text" | "password" | "search" | "url" | "email" | "number";
  variant?: keyof typeof field;
};

export function Input({ variant = "default", className, ...props }: InputProps) {
  return <input data-slot="input" className={twMerge("w-full", variant !== "inline" && "h-9 px-3", field[variant], className)} {...props} />;
}

export function FileInput(props: Pick<ComponentProps<"input">, "ref" | "multiple" | "onChange" | "accept" | "disabled">) {
  return <input data-slot="file-input" hidden type="file" {...props} />;
}

export function Textarea({ variant = "default", className, ...props }: ComponentProps<"textarea"> & { variant?: "default" | "dialog" | "capture" }) {
  const style = variant === "capture" ? "pointer-events-none absolute top-0 left-1/2 size-px text-[16px] opacity-0" : twMerge("w-full p-3", field[variant]);
  return <textarea data-slot="textarea" className={twMerge(style, className)} {...props} />;
}

export function Checkbox({ className, ...props }: ComponentProps<typeof CheckboxPrimitive.Root>) {
  return (
    <CheckboxPrimitive.Root data-slot="checkbox" className={twMerge("inline-grid size-4 shrink-0 cursor-pointer place-items-center rounded border border-[var(--border-strong)] bg-[var(--bg-canvas)] data-[state=checked]:border-[var(--brand)] data-[state=checked]:bg-[var(--brand)] data-[state=checked]:text-[var(--bg-canvas)] disabled:cursor-not-allowed disabled:opacity-50", className)} {...props}>
      <CheckboxPrimitive.Indicator><Check className="size-3.5" strokeWidth={3} /></CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  );
}
