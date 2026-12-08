"use client";
import * as D from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export const Dialog = D.Root;
export const DialogTrigger = D.Trigger;
export const DialogClose = D.Close;

function Overlay() {
  return <D.Overlay className="fixed inset-0 z-40 bg-overlay backdrop-blur-[2px] data-[state=open]:animate-fade-in" />;
}

export function DialogContent({ title, description, children, className, footer, size = "md" }: {
  title: ReactNode; description?: ReactNode; children?: ReactNode; className?: string; footer?: ReactNode; size?: "sm" | "md" | "lg";
}) {
  return (
    <D.Portal>
      <Overlay />
      <D.Content
        className={cn(
          "fixed left-1/2 top-[12vh] z-50 flex max-h-[80vh] w-[calc(100vw-32px)] -translate-x-1/2 flex-col rounded-xl border border-border bg-surface shadow-lg outline-none data-[state=open]:animate-fade-in",
          size === "sm" ? "max-w-[420px]" : size === "lg" ? "max-w-[720px]" : "max-w-[540px]", className,
        )}
      >
        <div className="flex items-start justify-between gap-4 px-5 pt-4 pb-3">
          <div>
            <D.Title className="text-lg font-semibold text-fg">{title}</D.Title>
            {description ? <D.Description className="mt-1 text-sm text-fg-subtle">{description}</D.Description> : <D.Description className="sr-only">Dialog</D.Description>}
          </div>
          <D.Close className="-mr-1 rounded-md p-1 text-fg-subtle hover:bg-surface-2 hover:text-fg" aria-label="Close"><X className="size-4" /></D.Close>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-4 scrollbar-thin">{children}</div>
        {footer && <div className="flex items-center justify-end gap-2 border-t border-border px-5 py-3">{footer}</div>}
      </D.Content>
    </D.Portal>
  );
}

export function SheetContent({ title, description, children, footer, className, width = 520 }: {
  title: ReactNode; description?: ReactNode; children?: ReactNode; footer?: ReactNode; className?: string; width?: number;
}) {
  return (
    <D.Portal>
      <Overlay />
      <D.Content
        style={{ maxWidth: width }}
        className={cn("fixed inset-y-2 right-2 z-50 flex w-[calc(100vw-16px)] flex-col rounded-xl border border-border bg-surface shadow-lg outline-none data-[state=open]:animate-[sheet-in_220ms_cubic-bezier(0.2,0.8,0.2,1)]", className)}
      >
        <div className="flex items-start justify-between gap-4 border-b border-border px-5 py-4">
          <div className="min-w-0">
            <D.Title className="text-lg font-semibold text-fg">{title}</D.Title>
            {description ? <D.Description className="mt-0.5 text-sm text-fg-subtle">{description}</D.Description> : <D.Description className="sr-only">Panel</D.Description>}
          </div>
          <D.Close className="-mr-1 rounded-md p-1 text-fg-subtle hover:bg-surface-2 hover:text-fg" aria-label="Close"><X className="size-4" /></D.Close>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 scrollbar-thin">{children}</div>
        {footer && <div className="flex items-center justify-end gap-2 border-t border-border px-5 py-3">{footer}</div>}
      </D.Content>
    </D.Portal>
  );
}
