"use client";
/**
 * Settings → Single sign-on (ARCHITECTURE §16.7). Read-only view of the providers, domain routing
 * and group → role mappings configured in env (SSO_PROVIDERS), plus the one per-org switch: turn off
 * local passwords for this workspace's SSO domains.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Info, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { qk } from "@/lib/queries";
import { useCan, useMe } from "@/lib/permissions";
import type { SsoProviderConfig } from "@/lib/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { Skeleton, Switch } from "@/components/ui/misc";
import { EmptyState, ErrorState } from "@/components/ui/states";
import { PROVIDER_KIND, ProviderGlyph } from "./provider-glyph";
import { cn } from "@/lib/utils";

const LABELS: Record<string, string> = {
  issuer: "Issuer", clientId: "Client ID", redirectUri: "Redirect URI", scopes: "Scopes", groupsClaim: "Group claims", clientSecret: "Client secret",
  tenantId: "Tenant ID", authority: "Authority", allowedTenants: "Trusted tenants (email claim)", entryPoint: "IdP sign-in URL", idpIssuer: "IdP issuer",
  spEntityId: "SP entity ID", acsUrl: "ACS URL", metadataUrl: "SP metadata", signedAssertions: "Signed assertions", idpCertificates: "IdP certificates",
  signsRequests: "Signs AuthnRequests", url: "Directory URL", baseDn: "Base DN", bindDn: "Lookup account", lookup: "User lookup", groups: "Groups", tls: "Transport",
};
const show = (v: unknown) => (Array.isArray(v) ? v.join(", ") : typeof v === "boolean" ? (v ? "Yes" : "No") : String(v ?? "–"));
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);

function ProviderCard({ p }: { p: SsoProviderConfig }) {
  const mapping = Object.entries(p.roleMapping);
  return (
    <Card>
      <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start">
        <ProviderGlyph type={p.type} large />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-md font-semibold text-fg">{p.label}</p>
            <Badge tone="outline">{PROVIDER_KIND[p.type]}</Badge>
            {p.appliesToThisOrg ? <Badge tone="accent">This workspace</Badge> : p.org ? <Badge tone="neutral">Workspace {p.org}</Badge> : <Badge tone="neutral">Invited users only</Badge>}
          </div>
          <p className="mt-1 text-sm text-fg-subtle">
            {p.domains.length ? <>Routes <span className="text-fg-muted">{p.domains.map((d) => `@${d}`).join(", ")}</span> here.</> : "No email domains routed; people pick it on the sign-in page."}
            {" "}{p.jit ? `New people are added on first sign-in as ${p.defaultRole} unless a group says otherwise.` : "Only invited people can sign in."}
          </p>
        </div>
        <Button asChild variant="secondary" size="sm" className="shrink-0"><a href={p.testUrl}><ExternalLink />Test sign-in</a></Button>
      </div>
      <div className="grid gap-6 border-t border-border p-4 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
        <dl className="grid grid-cols-[minmax(120px,auto)_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
          {Object.entries(p.details).map(([k, v]) => (
            <div key={k} className="contents"><dt className="text-fg-subtle">{LABELS[k] ?? k}</dt><dd className="min-w-0 break-words font-mono text-[12.5px] text-fg">{show(v)}</dd></div>
          ))}
        </dl>
        <div>
          <p className="text-sm font-medium text-fg">Group → role</p>
          <p className="text-xs text-fg-subtle">{mapping.length ? (p.syncRoles ? "Re-checked at every sign-in. No match gives the default role." : "Applied when someone first joins.") : "No mapping: roles are managed in Members & roles."}</p>
          {mapping.length > 0 && (
            <div className="mt-2 overflow-hidden rounded-lg border border-border">
              <table className="w-full text-sm">
                <thead><tr className="border-b border-border bg-surface-2 text-left text-xs text-fg-subtle"><th className="px-3 py-2 font-medium">IdP group or claim</th><th className="px-3 py-2 font-medium">Kazini role</th></tr></thead>
                <tbody className="divide-y divide-border-subtle">
                  {mapping.map(([g, r]) => <tr key={g}><td className="max-w-[280px] truncate px-3 py-2 font-mono text-[12px] text-fg-muted" title={g}>{g}</td><td className="px-3 py-2"><Badge tone={r === "owner" || r === "admin" ? "accent" : "neutral"}>{cap(r)}</Badge></td></tr>)}
                  <tr><td className="px-3 py-2 text-xs text-fg-subtle">Anything else</td><td className="px-3 py-2"><Badge tone="outline">{cap(p.defaultRole)}</Badge></td></tr>
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </Card>
  );
}

export function SsoSettings() {
  const me = useMe();
  const qc = useQueryClient();
  const canManage = useCan("org.manage");
  const cfg = useQuery({ queryKey: qk.ssoConfig, queryFn: api.auth.ssoConfig, enabled: canManage });
  const toggle = useMutation({
    mutationFn: (ssoOnly: boolean) => api.orgs.update({ settings: { auth: { ssoOnly } } }),
    onSuccess: (_o, ssoOnly) => { void qc.invalidateQueries({ queryKey: qk.ssoConfig }); toast.success(ssoOnly ? "Passwords are off for your SSO domains" : "Passwords are back on"); },
    onError: (e: Error) => toast.error(e.message),
  });
  if (!canManage) {
    return (
      <Card className="max-w-3xl">
        <CardHeader title="Single sign-on" description="How people in your workspace sign in." />
        <div className="border-t border-border px-4 py-5 text-sm text-fg-muted">You sign in as <b className="font-medium text-fg">{me.user.email}</b>. Admins manage single sign-on, domain routing and group mappings.</div>
      </Card>
    );
  }
  if (cfg.error) return <Card><ErrorState error={cfg.error} onRetry={() => cfg.refetch()} /></Card>;
  if (!cfg.data) return <div className="space-y-4"><Skeleton className="h-28 rounded-lg" /><Skeleton className="h-64 rounded-lg" /></div>;
  const c = cfg.data;
  const ssoOnly = c.ssoOnly;
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader title="Single sign-on" description="Microsoft Entra ID and OpenID Connect, SAML 2.0 (ADFS) and LDAPS directory sign-in. Configured by your operator; this page is read-only except for the password switch." />
        <div className="grid gap-px border-t border-border bg-border sm:grid-cols-3 [&>*]:bg-surface">
          <div className="px-4 py-3.5"><p className="text-xs text-fg-subtle">Providers</p><p className="tnum mt-0.5 text-xl font-semibold text-fg">{c.providers.length}</p></div>
          <div className="px-4 py-3.5"><p className="text-xs text-fg-subtle">This workspace&apos;s domains</p><p className="mt-0.5 truncate text-sm font-medium text-fg">{c.orgDomains.length ? c.orgDomains.map((d) => `@${d}`).join(", ") : "None routed"}</p></div>
          <div className="px-4 py-3.5"><p className="text-xs text-fg-subtle">Callback base</p><p className="mt-0.5 truncate font-mono text-[12.5px] text-fg">{c.callbackBase}</p></div>
        </div>
        <div className={cn("flex items-start gap-3 border-t border-border p-4", ssoOnly && "bg-success-soft/60")}>
          <ShieldCheck className={cn("mt-0.5 size-5 shrink-0", ssoOnly ? "text-success" : "text-fg-subtle")} />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-fg">Single sign-on only</p>
            <p className="text-sm text-fg-muted">{c.orgDomains.length
              ? <>Turn off local passwords for {c.orgDomains.map((d) => `@${d}`).join(", ")}. Owners and admins keep a break-glass password sign-in at <span className="font-mono text-[12.5px]">/login?local=1</span>, and every use is audited.</>
              : "Available once a provider with email domains is bound to this workspace."}</p>
          </div>
          <Switch aria-label="Single sign-on only" checked={ssoOnly} disabled={!c.orgDomains.length || toggle.isPending} onCheckedChange={(v) => toggle.mutate(Boolean(v))} />
        </div>
      </Card>
      {c.providers.length === 0 ? (
        <Card><EmptyState icon={<ShieldCheck />} title="No identity providers configured" description="People sign in with email and password. Your operator adds providers with the SSO_PROVIDERS setting (see the README for Entra ID, Okta, ADFS and LDAPS examples)." /></Card>
      ) : c.providers.map((p) => <ProviderCard key={p.id} p={p} />)}
      <p className="flex items-start gap-2 text-xs text-fg-subtle"><Info className="mt-0.5 size-3.5 shrink-0" />Secrets (client secrets, certificates, bind passwords) never leave the server and are not shown here. Every sign-in, failure and role change is in the audit log.</p>
    </div>
  );
}
