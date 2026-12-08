import { cn } from "@/lib/utils";

/** Kazini mark: a K cut from a rounded tile, the arm reads as an open door / a step forward. */
export function LogoMark({ size = 24, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" className={cn("shrink-0", className)} aria-hidden>
      <rect width="32" height="32" rx="8" fill="var(--accent)" />
      <path d="M9 8h4.5v16H9z" fill="var(--accent-fg)" />
      <path d="M13.5 16 21 8h5.2l-7.6 8 7.6 8H21z" fill="var(--accent-fg)" opacity="0.92" />
    </svg>
  );
}
export function Wordmark({ className }: { className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-2", className)}>
      <LogoMark />
      <span className="text-[15px] font-semibold tracking-[-0.02em] text-fg">Kazini</span>
    </span>
  );
}
