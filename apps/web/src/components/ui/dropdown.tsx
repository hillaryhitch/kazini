"use client";
import * as M from "@radix-ui/react-dropdown-menu";
import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { cn } from "@/lib/utils";

export const Menu = M.Root;
export const MenuTrigger = M.Trigger;
export const MenuGroup = M.Group;
export function MenuContent({ className, align = "end", ...props }: ComponentPropsWithoutRef<typeof M.Content>) {
  return (
    <M.Portal>
      <M.Content align={align} sideOffset={6} className={cn("z-50 min-w-48 rounded-lg border border-border bg-surface p-1 shadow-lg animate-fade-in", className)} {...props} />
    </M.Portal>
  );
}
export function MenuItem({ className, icon, danger, shortcut, children, ...props }: ComponentPropsWithoutRef<typeof M.Item> & { icon?: ReactNode; danger?: boolean; shortcut?: string }) {
  return (
    <M.Item
      className={cn("flex h-8 cursor-default select-none items-center gap-2 rounded-md px-2 text-sm text-fg outline-none data-[highlighted]:bg-surface-2 data-[disabled]:opacity-50 [&_svg]:size-4 [&_svg]:text-fg-subtle", danger && "text-danger [&_svg]:text-danger", className)}
      {...props}
    >
      {icon}<span className="flex-1">{children}</span>{shortcut && <span className="text-xs text-fg-subtle">{shortcut}</span>}
    </M.Item>
  );
}
export function MenuLabel({ children }: { children: ReactNode }) {
  return <M.Label className="px-2 pt-1.5 pb-1 text-xs text-fg-subtle">{children}</M.Label>;
}
export function MenuSeparator() { return <M.Separator className="my-1 h-px bg-border" />; }
