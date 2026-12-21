import * as SelectPrimitive from "@radix-ui/react-select";
import { Check, ChevronDown, ChevronUp } from "lucide-react";
import { useState } from "react";
import { twMerge } from "tailwind-merge";
import { fieldStyle } from "./fields.tsx";

interface SelectProps {
  id?: string;
  "aria-label"?: string;
  value: string;
  options: readonly { value: string; label: string; disabled?: boolean }[];
  onValueChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
}

const scrollButton = "flex justify-center py-1 text-[var(--text-muted)]";

export function Select({ value, options, onValueChange, disabled, className, ...props }: SelectProps) {
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  const selected = options.find(option => option.value === value);
  return (
    <SelectPrimitive.Root value={value} onValueChange={onValueChange} disabled={disabled}>
      <SelectPrimitive.Trigger
        {...props}
        ref={setTrigger}
        data-slot="select-trigger"
        className={twMerge(fieldStyle, "inline-flex h-9 min-w-0 max-w-full cursor-pointer items-center justify-between gap-2 px-3 text-left text-[14px] data-[state=open]:border-[var(--border-strong)]", className)}
      >
        <span className="truncate"><SelectPrimitive.Value placeholder={selected?.label}>{selected?.label ?? value}</SelectPrimitive.Value></span>
        <SelectPrimitive.Icon asChild><ChevronDown className="size-3.5 shrink-0 text-[var(--text-muted)]" /></SelectPrimitive.Icon>
      </SelectPrimitive.Trigger>
      <SelectPrimitive.Portal container={trigger?.closest("dialog")}>
        <SelectPrimitive.Content
          data-slot="select-content"
          position="popper" align="start" sideOffset={4} collisionPadding={8}
          className="z-50 max-h-[min(20rem,var(--radix-select-content-available-height))] min-w-[var(--radix-select-trigger-width)] max-w-[var(--radix-select-content-available-width)] overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-popover)]"
        >
          <SelectPrimitive.ScrollUpButton className={scrollButton}><ChevronUp className="size-4" /></SelectPrimitive.ScrollUpButton>
          <SelectPrimitive.Viewport className="p-1">
            {options.map(option => (
              <SelectPrimitive.Item key={option.value} value={option.value} disabled={option.disabled}
                className="relative flex min-h-11 cursor-pointer items-center rounded-lg py-1.5 pl-2.5 pr-8 text-[14px] wrap-anywhere select-none outline-none! data-disabled:pointer-events-none data-disabled:opacity-50 data-highlighted:bg-[var(--bg-hover)] sm:min-h-8">
                <SelectPrimitive.ItemText>{option.label}</SelectPrimitive.ItemText>
                <SelectPrimitive.ItemIndicator className="absolute right-2.5"><Check className="size-4" /></SelectPrimitive.ItemIndicator>
              </SelectPrimitive.Item>
            ))}
          </SelectPrimitive.Viewport>
          <SelectPrimitive.ScrollDownButton className={scrollButton}><ChevronDown className="size-4" /></SelectPrimitive.ScrollDownButton>
        </SelectPrimitive.Content>
      </SelectPrimitive.Portal>
    </SelectPrimitive.Root>
  );
}
