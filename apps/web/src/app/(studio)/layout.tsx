"use client";
import { AuthGate } from "@/components/shell/app-shell";

export default function StudioLayout({ children }: { children: React.ReactNode }) {
  return <AuthGate>{() => children}</AuthGate>;
}
