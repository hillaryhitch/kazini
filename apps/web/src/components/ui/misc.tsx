"use client";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import * as SwitchPrimitive from "@radix-ui/react-switch";
import * as CheckboxPrimitive from "@radix-ui/react-checkbox";
import * as TabsPrimitive from "@radix-ui/react-tabs";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import { Check } from "lucide-react";
import { forwardRef, type ReactNode, type ComponentPropsWithoutRef } from "react";
import { cn } from "@/lib/utils";

// ---------------- Tooltip
export const TooltipProvider = TooltipPrimitive.Provider;
export function Tooltip({ content, children, side = "top", shortcut }: { content: ReactNode; children: ReactNode; side?: "top" | "bottom" | "left" | "right"; shortcut?: string }) {
  return (
    <TooltipPrimitive.Root delayDuration={250}>
      <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content side={side} sideOffset={6} className="z-50 flex items-center gap-2 rounded-md bg-fg px-2 py-1 text-xs text-bg shadow-md animate-fade-in">
          {content}
          {shortcut && <kbd className="font-sans text-2xs opacity-60">{shortcut}</kbd>}
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
}

// ---------------- Switch
export const Switch = forwardRef<HTMLButtonElement, ComponentPropsWithoutRef<typeof SwitchPrimitive.Root>>(function Switch({ className, ...props }, ref) {
  return (
    <SwitchPrimitive.Root ref={ref} className={cn(
      "peer inline-flex h-[18px] w-8 shrink-0 items-center rounded-full border border-transparent bg-border-control transition-colors",
      "data-[state=checked]:bg-accent disabled:opacity-50 disabled:cursor-not-allowed", className)} {...props}>
      <SwitchPrimitive.Thumb className="pointer-events-none block size-3.5 translate-x-px rounded-full bg-white shadow-sm transition-transform data-[state=checked]:translate-x-[15px] data-[state=checked]:bg-accent-fg" />
    </SwitchPrimitive.Root>
  );
});

// ---------------- Checkbox
export const Checkbox = forwardRef<HTMLButtonElement, ComponentPropsWithoutRef<typeof CheckboxPrimitive.Root>>(function Checkbox({ className, ...props }, ref) {
  return (
    <CheckboxPrimitive.Root ref={ref} className={cn("flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-border-control bg-surface shadow-xs data-[state=checked]:border-accent data-[state=checked]:bg-accent data-[state=checked]:text-accent-fg disabled:opacity-50", className)} {...props}>
      <CheckboxPrimitive.Indicator><Check className="size-3" strokeWidth={3} /></CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  );
});

// ---------------- Tabs (underline style)
export const Tabs = TabsPrimitive.Root;
export function TabsList({ className, ...props }: ComponentPropsWithoutRef<typeof TabsPrimitive.List>) {
  return <TabsPrimitive.List className={cn("flex items-center gap-5 border-b border-border", className)} {...props} />;
}
export function TabsTrigger({ className, ...props }: ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>) {
  return (
    <TabsPrimitive.Trigger
      className={cn(
        "relative -mb-px flex h-9 items-center gap-1.5 border-b-2 border-transparent text-sm font-medium text-fg-subtle transition-colors hover:text-fg",
        "data-[state=active]:border-fg data-[state=active]:text-fg [&_svg]:size-3.5", className)}
      {...props}
    />
  );
}
export const TabsContent = TabsPrimitive.Content;

// ---------------- Segmented control
export function Segmented<T extends string>({ value, onChange, options, className, label }: { value: T; onChange: (v: T) => void; options: Array<{ value: T; label: ReactNode }>; className?: string; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className={cn("inline-flex h-8 items-center rounded-md border border-border bg-surface-2 p-0.5", className)}>
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={value === o.value} onClick={() => onChange(o.value)}
          className={cn("h-full rounded-[5px] px-2.5 text-sm font-medium text-fg-subtle transition-colors hover:text-fg", value === o.value && "bg-surface text-fg shadow-sm")}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

// ---------------- Popover
export const Popover = PopoverPrimitive.Root;
export const PopoverTrigger = PopoverPrimitive.Trigger;
export const PopoverAnchor = PopoverPrimitive.Anchor;
export function PopoverContent({ className, align = "start", ...props }: ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content align={align} sideOffset={6} className={cn("z-50 rounded-lg border border-border bg-surface p-1 shadow-lg animate-fade-in", className)} {...props} />
    </PopoverPrimitive.Portal>
  );
}

// ---------------- Kbd
export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return <kbd className={cn("inline-flex h-5 min-w-5 items-center justify-center rounded-[4px] border border-border bg-surface-2 px-1 font-sans text-2xs font-medium text-fg-subtle", className)}>{children}</kbd>;
}

// ---------------- Skeleton
export function Skeleton({ className }: { className?: string }) {
  return <div className={cn("skeleton h-4", className)} aria-hidden />;
}
