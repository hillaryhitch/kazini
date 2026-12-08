"use client";
import * as S from "@radix-ui/react-select";
import { Check, ChevronDown } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export interface SelectOption { value: string; label: ReactNode; hint?: ReactNode; disabled?: boolean }
export function Select({ value, onValueChange, options, placeholder = "Select…", className, id, disabled, "aria-label": ariaLabel, size = "md", ...rest }: {
  value: string | undefined; onValueChange: (v: string) => void; options: SelectOption[]; placeholder?: string; className?: string; id?: string; disabled?: boolean; "aria-label"?: string; size?: "sm" | "md"; "aria-invalid"?: boolean; "aria-describedby"?: string;
}) {
  return (
    <S.Root value={value || undefined} onValueChange={onValueChange} disabled={disabled}>
      <S.Trigger id={id} aria-label={ariaLabel} {...rest}
        className={cn("inline-flex w-full items-center justify-between gap-2 rounded-md border border-border-control bg-surface px-2.5 text-sm text-fg shadow-xs hover:border-fg-subtle focus:outline-none focus:border-fg focus:ring-3 focus:ring-[var(--ring)]/40 data-[placeholder]:text-fg-faint disabled:opacity-60", size === "sm" ? "h-7" : "h-8", className)}>
        <span className="truncate"><S.Value placeholder={placeholder} /></span>
        <S.Icon><ChevronDown className="size-3.5 text-fg-subtle" /></S.Icon>
      </S.Trigger>
      <S.Portal>
        <S.Content position="popper" sideOffset={4} className="z-50 max-h-72 min-w-[var(--radix-select-trigger-width)] overflow-hidden rounded-lg border border-border bg-surface shadow-lg animate-fade-in">
          <S.Viewport className="p-1">
            {options.map((o) => (
              <S.Item key={o.value} value={o.value} disabled={o.disabled} className="relative flex h-8 cursor-default select-none items-center gap-2 rounded-md pl-7 pr-2 text-sm text-fg outline-none data-[highlighted]:bg-surface-2 data-[disabled]:opacity-50">
                <S.ItemIndicator className="absolute left-2"><Check className="size-3.5 text-accent-text" /></S.ItemIndicator>
                <S.ItemText>{o.label}</S.ItemText>
                {o.hint && <span className="ml-auto pl-3 text-xs text-fg-subtle">{o.hint}</span>}
              </S.Item>
            ))}
          </S.Viewport>
        </S.Content>
      </S.Portal>
    </S.Root>
  );
}
