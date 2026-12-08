"use client";
import * as LabelPrimitive from "@radix-ui/react-label";
import { forwardRef, useId, type InputHTMLAttributes, type ReactNode, type TextareaHTMLAttributes, cloneElement, isValidElement, type ReactElement } from "react";
import { cn } from "@/lib/utils";

export const inputBase =
  "w-full rounded-md border border-border-control bg-surface px-2.5 text-sm text-fg placeholder:text-fg-faint shadow-xs transition-[border,box-shadow] " +
  "hover:border-fg-subtle focus:outline-none focus:border-fg focus:ring-3 focus:ring-[var(--ring)]/40 " +
  "disabled:opacity-60 disabled:cursor-not-allowed aria-[invalid=true]:border-danger aria-[invalid=true]:focus:ring-danger/20";

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement> & { leading?: ReactNode; trailing?: ReactNode }>(
  function Input({ className, leading, trailing, ...props }, ref) {
    if (leading || trailing) {
      return (
        <div className="relative flex items-center">
          {leading && <span className="pointer-events-none absolute left-2.5 flex text-fg-subtle [&_svg]:size-4">{leading}</span>}
          <input ref={ref} className={cn(inputBase, "h-8", leading && "pl-8", trailing && "pr-10", className)} {...props} />
          {trailing && <span className="absolute right-2 flex items-center text-fg-subtle">{trailing}</span>}
        </div>
      );
    }
    return <input ref={ref} className={cn(inputBase, "h-8", className)} {...props} />;
  },
);

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea({ className, ...props }, ref) {
  return <textarea ref={ref} className={cn(inputBase, "min-h-20 py-2 leading-5 resize-y", className)} {...props} />;
});

export function Label({ className, ...props }: LabelPrimitive.LabelProps) {
  return <LabelPrimitive.Root className={cn("text-sm font-medium text-fg", className)} {...props} />;
}

/** Field: label + control + help/error, wiring ids and aria for the child control. */
export function Field({ label, help, error, children, className, optional, id: idProp }: {
  label: ReactNode; help?: ReactNode; error?: string; children: ReactElement<Record<string, unknown>>; className?: string; optional?: boolean; id?: string;
}) {
  const auto = useId();
  const id = idProp ?? auto;
  const helpId = `${id}-help`;
  const errId = `${id}-err`;
  const child = isValidElement(children)
    ? cloneElement(children, { id, "aria-invalid": error ? true : undefined, "aria-describedby": [help ? helpId : null, error ? errId : null].filter(Boolean).join(" ") || undefined })
    : children;
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      <Label htmlFor={id} className="flex items-baseline justify-between">
        <span>{label}</span>
        {optional && <span className="text-xs font-normal text-fg-subtle">Optional</span>}
      </Label>
      {child}
      {help && !error && <p id={helpId} className="text-xs text-fg-subtle">{help}</p>}
      {error && <p id={errId} role="alert" className="text-xs text-danger">{error}</p>}
    </div>
  );
}
