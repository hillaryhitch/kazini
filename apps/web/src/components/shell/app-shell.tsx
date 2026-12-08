"use client";
import * as D from "@radix-ui/react-dialog";
import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { MeProvider } from "@/lib/permissions";
import { useMeQuery } from "@/lib/queries";
import { ApiError } from "@/lib/api";
import { ErrorState } from "@/components/ui/states";
import { Sidebar } from "./sidebar";
import { Topbar } from "./topbar";
import { CommandPalette, useCommandPalette } from "./command";
import { LogoMark } from "./logo";

export function AuthGate({ children }: { children: (me: NonNullable<ReturnType<typeof useMeQuery>["data"]>) => ReactNode }) {
  const me = useMeQuery();
  const router = useRouter();
  useEffect(() => {
    if (me.error instanceof ApiError && me.error.status === 401) router.replace(`/login?next=${encodeURIComponent(window.location.pathname)}`);
  }, [me.error, router]);
  if (me.data) return <MeProvider me={me.data}>{children(me.data)}</MeProvider>;
  if (me.error && !(me.error instanceof ApiError && me.error.status === 401)) return <div className="grid min-h-dvh place-items-center"><ErrorState error={me.error} onRetry={() => me.refetch()} /></div>;
  return (
    <div className="grid min-h-dvh place-items-center" aria-busy="true" aria-label="Loading Kazini">
      <LogoMark size={32} className="animate-pulse" />
    </div>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const palette = useCommandPalette();
  const [navOpen, setNavOpen] = useState(false);
  return (
    <AuthGate>
      {() => (
        <div className="min-h-dvh lg:grid lg:grid-cols-[232px_1fr]">
          <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-md focus:bg-surface focus:px-3 focus:py-2 focus:shadow-lg">Skip to content</a>
          <aside className="sticky top-0 hidden h-dvh border-r border-border bg-bg lg:block">
            <Sidebar />
          </aside>
          <D.Root open={navOpen} onOpenChange={setNavOpen}>
            <D.Portal>
              <D.Overlay className="fixed inset-0 z-40 bg-overlay lg:hidden" />
              <D.Content className="fixed inset-y-0 left-0 z-50 w-[272px] border-r border-border bg-bg shadow-lg lg:hidden data-[state=open]:animate-fade-in">
                <D.Title className="sr-only">Navigation</D.Title>
                <D.Description className="sr-only">Main navigation</D.Description>
                <Sidebar onNavigate={() => setNavOpen(false)} />
              </D.Content>
            </D.Portal>
          </D.Root>
          <div className="flex min-w-0 flex-col">
            <Topbar onOpenPalette={() => palette.setOpen(true)} onOpenNav={() => setNavOpen(true)} />
            <main id="main" className="min-w-0 flex-1">{children}</main>
          </div>
          <CommandPalette open={palette.open} onOpenChange={palette.setOpen} />
        </div>
      )}
    </AuthGate>
  );
}
