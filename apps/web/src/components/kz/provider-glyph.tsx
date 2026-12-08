import type { ReactNode } from "react";
import { Building2, KeyRound, Server } from "lucide-react";
import type { AuthProviderType } from "@/lib/types";
import { cn } from "@/lib/utils";

function MicrosoftLogo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 21 21" className={className} aria-hidden>
      {/* One-colour version of the four-square mark (permitted by Microsoft's brand guidelines): ink on light, white on dark. */}
      <rect x="1" y="1" width="9" height="9" fill="currentColor" /><rect x="11" y="1" width="9" height="9" fill="currentColor" />
      <rect x="1" y="11" width="9" height="9" fill="currentColor" /><rect x="11" y="11" width="9" height="9" fill="currentColor" />
    </svg>
  );
}
export function ProviderGlyph({ type, large }: { type: AuthProviderType; large?: boolean }): ReactNode {
  const box = large ? "size-12 rounded-xl [&_svg]:size-6" : "size-6 rounded-md [&_svg]:size-3.5";
  const icon = type === "entra" ? <MicrosoftLogo /> : type === "saml" ? <Building2 /> : type === "ldap" ? <Server /> : <KeyRound />;
  return <span className={cn("flex shrink-0 items-center justify-center bg-surface text-fg ring-1 ring-border", box, large && "shadow-sm")}>{icon}</span>;
}

export const PROVIDER_KIND: Record<AuthProviderType, string> = { oidc: "OpenID Connect", entra: "Microsoft Entra ID", saml: "SAML 2.0", ldap: "LDAP / Active Directory" };
