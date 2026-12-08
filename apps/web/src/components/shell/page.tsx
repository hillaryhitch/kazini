import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export function PageHeader({ title, description, actions, className, meta }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; className?: string; meta?: ReactNode }) {
  return (
    <header className={cn("flex flex-col gap-4 pb-6 sm:flex-row sm:items-end sm:justify-between", className)}>
      <div className="min-w-0">
        {meta && <div className="mb-2 flex items-center gap-2 text-sm text-fg-subtle">{meta}</div>}
        <h1 className="display text-2xl text-fg">{title}</h1>
        {description && <p className="mt-1 max-w-2xl text-base text-fg-subtle">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}
export function Page({ children, className, wide }: { children: ReactNode; className?: string; wide?: boolean }) {
  return <div className={cn("mx-auto w-full px-4 py-6 sm:px-6 lg:px-8 lg:py-8", wide ? "max-w-[1440px]" : "max-w-[1240px]", className)}>{children}</div>;
}
export function Section({ title, description, actions, children, className }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn("space-y-3", className)}>
      <div className="flex items-end justify-between gap-4">
        <div>
          <h2 className="text-md font-semibold text-fg">{title}</h2>
          {description && <p className="text-sm text-fg-subtle">{description}</p>}
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}
