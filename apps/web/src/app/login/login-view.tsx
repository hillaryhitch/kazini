"use client";
/**
 * Enterprise sign-in (ARCHITECTURE §16.6).
 *  1. Work email first. Home realm discovery (POST /v1/auth/discover) sends people whose domain
 *     belongs to an identity provider straight there (OIDC / Entra ID / SAML), or to their
 *     directory password (LDAP / AD).
 *  2. Anyone else gets their password, plus a button for every configured provider
 *     (GET /v1/auth/providers).
 * `?local=1` is the documented break-glass path for owners/admins of SSO-only organisations;
 * `?provider=<id>` opens a directory (LDAP) sign-in directly (the Settings "test sign-in" link).
 */
import { useRouter, useSearchParams } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ArrowLeft, ArrowRight, Loader2, LockKeyhole, Server, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { api, ApiError, MOCK } from "@/lib/api";
import { qk } from "@/lib/queries";
import type { AuthProvider, DiscoverResult, Me } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import { Wordmark } from "@/components/shell/logo";
import { AgentPortrait } from "@/components/kz/portrait";
import { LiveDot } from "@/components/kz/status";
import { cn } from "@/lib/utils";
import { ProviderGlyph } from "@/components/kz/provider-glyph";

function safeNext(n: string | null) {
  return n && n.startsWith("/") && !n.startsWith("//") && !n.startsWith("/login") ? n : "/";
}
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Reasons the api puts on /login?error=sso_failed&reason=… */
const SSO_REASONS: Record<string, string> = {
  not_invited: "Your account isn't set up for Kazini yet. Ask an admin to invite you.",
  no_verified_email: "Your identity provider didn't confirm your email address.",
  email_domain_not_allowed: "That account's email domain isn't allowed for this sign-in method.",
  tenant_not_allowed: "That Microsoft tenant isn't allowed to sign in here.",
  invalid_assertion: "The sign-in response couldn't be verified. Try again from the start.",
  missing_state: "The sign-in took too long or was opened in another browser. Try again.",
  token_exchange: "Your identity provider didn't complete the sign-in. Try again.",
  idp_unreachable: "Your identity provider can't be reached right now. Try again shortly.",
  disabled: "This account is disabled. Contact your Kazini admin.",
  no_membership: "You aren't a member of any Kazini workspace yet.",
};

type Step =
  | { kind: "email" }
  | { kind: "password"; email: string; ssoProvider: AuthProvider | null }
  | { kind: "directory"; provider: AuthProvider; username: string }
  | { kind: "redirect"; provider: AuthProvider }
  | { kind: "sso-only"; email: string; provider: AuthProvider | null };

export function LoginView() {
  const router = useRouter();
  const params = useSearchParams();
  const qc = useQueryClient();
  const next = safeNext(params.get("next"));
  const breakGlass = params.get("local") === "1";
  const providers = useQuery({ queryKey: qk.authProviders, queryFn: api.auth.providers, staleTime: 5 * 60_000 });
  const list = providers.data?.providers ?? [];
  const redirectProviders = list.filter((p) => p.kind === "redirect");
  const directoryProviders = list.filter((p) => p.kind === "password");

  const initialError = params.get("error") === "sso_failed" ? (SSO_REASONS[params.get("reason") ?? ""] ?? "Single sign-on didn't complete. Try again or use another sign-in method.") : null;
  const [error, setError] = useState<string | null>(initialError);
  const [step, setStep] = useState<Step>(breakGlass ? { kind: "password", email: "", ssoProvider: null } : { kind: "email" });
  const [email, setEmail] = useState(MOCK ? "owner@kazini.local" : "");
  const [emailErr, setEmailErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // ?provider=<id> opens that provider directly (directory form, or redirect).
  const forced = params.get("provider");
  useEffect(() => {
    if (!forced || !list.length) return;
    const p = list.find((x) => x.id === forced);
    if (p) setStep(p.kind === "password" ? { kind: "directory", provider: p, username: "" } : { kind: "redirect", provider: p });
  }, [forced, list.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const signedIn = (me: Me) => { qc.setQueryData(qk.me, me); router.replace(next); };
  const go = (p: AuthProvider, hint?: string) => {
    setError(null);
    if (p.kind === "password") { setStep({ kind: "directory", provider: p, username: hint ?? "" }); return; }
    setStep({ kind: "redirect", provider: p });
  };

  const onEmail = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const v = email.trim();
    if (!EMAIL.test(v)) { setEmailErr(v ? "Enter a valid email address" : "Enter your work email"); return; }
    setEmailErr(null);
    setBusy(true);
    let d: DiscoverResult;
    try { d = await api.auth.discover(v); } catch (err) {
      setBusy(false);
      setError(err instanceof ApiError ? err.message : "Couldn't check your email. Try again.");
      return;
    }
    setBusy(false);
    if (d.provider && d.provider.kind === "password") { setStep({ kind: "directory", provider: d.provider, username: v }); return; }
    // Mapped domain: straight to that IdP (break-glass admins use /login?local=1).
    if (d.provider) { setStep({ kind: "redirect", provider: d.provider }); return; }
    if (!d.password) { setStep({ kind: "sso-only", email: v, provider: d.provider }); return; }
    setStep({ kind: "password", email: v, ssoProvider: d.provider });
  };

  const changeEmail = () => { setError(null); setStep({ kind: "email" }); };

  return (
    <div className="grid min-h-dvh lg:grid-cols-[minmax(460px,1fr)_1.15fr]">
      <div className="flex flex-col px-5 py-6 sm:px-12 sm:py-8 lg:px-16">
        <Wordmark />
        <main className="mx-auto my-auto w-full max-w-[380px] py-10 sm:py-14">
          <div>
            {step.kind === "redirect" ? <Redirecting provider={step.provider} next={next} email={email} onCancel={changeEmail} /> : (<>
              <h1 className="display text-[28px] leading-9 text-fg sm:text-3xl">{breakGlass ? "Administrator sign-in" : "Sign in to Kazini"}</h1>
              <p className="mt-2 text-base text-fg-subtle">
                {breakGlass ? "Break-glass access with a local password. Only owners and admins of single sign-on organisations can use it, and every use is audited."
                  : step.kind === "directory" ? `Use your ${step.provider.label} account.`
                    : "Use your work email. We'll take you to your company's sign-in."}
              </p>

              {error && <p role="alert" className="mt-6 rounded-lg border border-[color-mix(in_srgb,var(--danger)_25%,transparent)] bg-danger-soft px-3 py-2.5 text-sm text-danger">{error}</p>}

              <div className="mt-7">
                {step.kind === "email" && (
                  <form onSubmit={onEmail} noValidate className="space-y-4">
                    <Field label="Work email" error={emailErr ?? undefined}>
                      <Input type="email" inputMode="email" autoComplete="username" autoFocus placeholder="you@company.co.ke" className="h-11 text-base sm:h-10 sm:text-sm"
                        value={email} onChange={(e) => { setEmail(e.target.value); if (emailErr) setEmailErr(null); }} />
                    </Field>
                    <Button type="submit" variant="primary" size="lg" className="h-11 w-full sm:h-10" loading={busy}>Continue{!busy && <ArrowRight />}</Button>
                  </form>
                )}
                {step.kind === "password" && <PasswordStep email={step.email} breakGlass={breakGlass} ssoProvider={step.ssoProvider} onChange={changeEmail} onError={setError} onSignedIn={signedIn} onSso={(p) => go(p)} />}
                {step.kind === "directory" && <DirectoryStep provider={step.provider} initial={step.username} onBack={changeEmail} onError={setError} onSignedIn={signedIn} />}
                {step.kind === "sso-only" && (
                  <div className="space-y-4">
                    <EmailChip email={step.email} onChange={changeEmail} />
                    <p className="text-sm text-fg-muted">Your organisation signs in with single sign-on only.</p>
                    {step.provider ? <ProviderButton p={step.provider} primary onClick={() => go(step.provider!)} /> : <p className="text-sm text-fg-subtle">Ask your Kazini admin which sign-in to use.</p>}
                  </div>
                )}
              </div>

              {(step.kind === "email" || (step.kind === "password" && !breakGlass)) && (redirectProviders.length > 0 || directoryProviders.length > 0) && (
                <div className="mt-8">
                  <div className="mb-4 flex items-center gap-3 text-xs text-fg-subtle"><span className="h-px flex-1 bg-border" />or sign in with<span className="h-px flex-1 bg-border" /></div>
                  <div className={cn("grid gap-2", list.length > 1 && "sm:grid-cols-2")}>
                    {list.map((p) => <ProviderButton key={p.id} p={p} onClick={() => go(p)} />)}
                  </div>
                </div>
              )}
              {providers.isLoading && step.kind === "email" && <div className="mt-8 grid gap-2 sm:grid-cols-2" aria-hidden>{[0, 1].map((i) => <div key={i} className="skeleton h-10 rounded-lg" />)}</div>}
              {MOCK && step.kind === "password" && <p className="mt-4 text-xs text-fg-subtle">Demo mode: any password of 8+ characters signs you in.</p>}
            </>)}
          </div>
        </main>
        <footer className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-fg-subtle">
          <span className="flex items-center gap-1.5"><ShieldCheck className="size-3.5" />Sessions expire after 12 hours idle. Every sign-in is audited.</span>
          {!breakGlass && step.kind !== "redirect" && <a href="/login?local=1" className="underline decoration-border-strong underline-offset-4 hover:text-fg">Administrator sign-in</a>}
          {breakGlass && <a href="/login" className="underline decoration-border-strong underline-offset-4 hover:text-fg">Back to single sign-on</a>}
        </footer>
      </div>
      <BrandPanel />
    </div>
  );
}

function EmailChip({ email, onChange }: { email: string; onChange: () => void }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-surface-2 px-3 py-2">
      <span className="min-w-0 truncate text-sm text-fg">{email}</span>
      <button type="button" onClick={onChange} className="shrink-0 text-sm font-medium text-accent-text hover:underline underline-offset-4">Change</button>
    </div>
  );
}

function PasswordStep({ email: initialEmail, breakGlass, ssoProvider, onChange, onError, onSignedIn, onSso }: {
  email: string; breakGlass: boolean; ssoProvider: AuthProvider | null; onChange: () => void; onError: (m: string | null) => void; onSignedIn: (me: Me) => void; onSso: (p: AuthProvider) => void;
}) {
  const [email, setEmail] = useState(initialEmail);
  const [password, setPassword] = useState("");
  const [err, setErr] = useState<{ email?: string; password?: string }>({});
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { if (initialEmail) ref.current?.focus(); }, [initialEmail]);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    onError(null);
    const errs: typeof err = {};
    if (!EMAIL.test(email.trim())) errs.email = "Enter a valid email address";
    if (password.length < 8) errs.password = "Passwords are at least 8 characters";
    setErr(errs);
    if (Object.keys(errs).length) return;
    setBusy(true);
    try { onSignedIn(await api.auth.login(email.trim(), password)); } catch (x) {
      setBusy(false);
      if (x instanceof ApiError && x.code === "sso_required") onError(ssoProvider ? `Your organisation signs in with ${ssoProvider.label}.` : x.message);
      else onError(x instanceof ApiError ? x.message : "Sign-in failed. Try again.");
    }
  };
  return (
    <form onSubmit={submit} noValidate className="space-y-4">
      {initialEmail && !breakGlass ? <EmailChip email={initialEmail} onChange={onChange} /> : (
        <Field label="Work email" error={err.email}>
          <Input type="email" autoComplete="username" placeholder="you@company.co.ke" className="h-11 text-base sm:h-10 sm:text-sm" value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
      )}
      <Field label="Password" error={err.password}>
        <Input ref={ref} type="password" autoComplete="current-password" className="h-11 text-base sm:h-10 sm:text-sm" value={password} onChange={(e) => setPassword(e.target.value)} />
      </Field>
      <Button type="submit" variant="primary" size="lg" className="h-11 w-full sm:h-10" loading={busy}>Sign in</Button>
      {ssoProvider && !breakGlass && (
        <p className="text-center text-sm text-fg-subtle">Your company also uses <button type="button" onClick={() => onSso(ssoProvider)} className="font-medium text-accent-text hover:underline underline-offset-4">{ssoProvider.label}</button></p>
      )}
    </form>
  );
}

function DirectoryStep({ provider, initial, onBack, onError, onSignedIn }: { provider: AuthProvider; initial: string; onBack: () => void; onError: (m: string | null) => void; onSignedIn: (me: Me) => void }) {
  const [username, setUsername] = useState(initial);
  const [password, setPassword] = useState("");
  const [err, setErr] = useState<{ username?: string; password?: string }>({});
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    onError(null);
    const errs: typeof err = {};
    if (!username.trim()) errs.username = "Enter your username or work email";
    if (!password) errs.password = "Enter your password";
    setErr(errs);
    if (Object.keys(errs).length) return;
    setBusy(true);
    try { onSignedIn(await api.auth.ldapLogin(provider.id, username.trim(), password)); } catch (x) {
      setBusy(false);
      onError(x instanceof ApiError ? x.message : "Sign-in failed. Try again.");
    }
  };
  return (
    <form onSubmit={submit} noValidate className="space-y-4">
      <div className="flex items-center gap-3 rounded-lg border border-border bg-surface-2 px-3 py-2.5">
        <span className="flex size-8 items-center justify-center rounded-md bg-surface text-fg-muted shadow-xs ring-1 ring-border"><Server className="size-4" /></span>
        <span className="min-w-0 flex-1"><span className="block text-sm font-medium text-fg">{provider.label}</span><span className="block text-xs text-fg-subtle">Directory sign-in over LDAPS</span></span>
      </div>
      <Field label="Username" help="DOMAIN\username, username, or your work email">
        <Input autoComplete="username" autoFocus={!initial} className="h-11 text-base sm:h-10 sm:text-sm" value={username} onChange={(e) => setUsername(e.target.value)} />
      </Field>
      {err.username && <p role="alert" className="-mt-2 text-xs text-danger">{err.username}</p>}
      <Field label="Directory password" error={err.password}>
        <Input type="password" autoComplete="current-password" autoFocus={Boolean(initial)} className="h-11 text-base sm:h-10 sm:text-sm" value={password} onChange={(e) => setPassword(e.target.value)} />
      </Field>
      <Button type="submit" variant="primary" size="lg" className="h-11 w-full sm:h-10" loading={busy}><LockKeyhole />Sign in</Button>
      <button type="button" onClick={onBack} className="flex items-center gap-1.5 text-sm text-fg-subtle hover:text-fg"><ArrowLeft className="size-3.5" />Use a different email</button>
    </form>
  );
}

function Redirecting({ provider, next, email, onCancel }: { provider: AuthProvider; next: string; email: string; onCancel: () => void }) {
  const url = useMemo(() => api.auth.ssoStartUrl(provider.id, next, EMAIL.test(email) ? email : undefined), [provider.id, next, email]);
  useEffect(() => {
    if (MOCK) {
      toast(`In production this opens ${provider.label}.`, { description: "Mock mode: use a password sign-in instead." });
      const t = setTimeout(onCancel, 1600);
      return () => clearTimeout(t);
    }
    const t = setTimeout(() => window.location.assign(url), 350);
    return () => clearTimeout(t);
  }, [url]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div aria-live="polite" className="flex flex-col items-start">
      <ProviderGlyph type={provider.type} large />
      <h1 className="display mt-6 text-[28px] leading-9 text-fg sm:text-3xl">Continuing to {provider.label}</h1>
      <p className="mt-2 flex items-center gap-2 text-base text-fg-subtle"><Loader2 className="size-4 animate-spin" />Taking you to your company&apos;s sign-in…</p>
      <div className="mt-8 flex flex-wrap gap-2">
        <Button asChild variant="secondary"><a href={url}>Continue now</a></Button>
        <Button variant="ghost" onClick={onCancel}><ArrowLeft />Use a different email</Button>
      </div>
    </div>
  );
}

function ProviderButton({ p, onClick, primary }: { p: AuthProvider; onClick: () => void; primary?: boolean }) {
  return (
    <Button type="button" variant={primary ? "primary" : "secondary"} size="lg" onClick={onClick} className={cn("h-11 w-full justify-start gap-2.5 px-3 sm:h-10", primary && "justify-center")}>
      {!primary && <ProviderGlyph type={p.type} />}
      <span className="truncate">{primary ? `Continue with ${p.label}` : p.label}</span>
    </Button>
  );
}

/** The brand moment: a candidate CV, because on Kazini you hire agents like people. */
export function BrandPanel() {
  const dims = [["Alert precision", 91], ["Tool use", 92], ["Safety & data handling", 98]] as const;
  return (
    <div aria-hidden className="relative hidden overflow-hidden border-l border-border bg-surface-2 lg:block">
      <div className="dot-grid absolute inset-0 opacity-70" />
      <div className="relative flex h-full flex-col justify-center px-16 xl:px-24">
        <p className="display max-w-[16ch] text-5xl text-fg">Hire AI talent the way you hire people.</p>
        <p className="mt-5 max-w-md text-md text-fg-subtle">Read the CV. Check the evaluation. Request the agent your team needs. Approve anything risky before it happens.</p>

        <div className="relative mt-12 h-[300px] max-w-[520px]">
          <div className="absolute left-0 top-0 w-[460px] rounded-xl border border-border bg-surface p-5 shadow-lg">
            <div className="flex items-start gap-3.5">
              <AgentPortrait seed="00000000-0000-4000-8200-000000000007" category="risk" size={52} name="Fraud Analyst" />
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline justify-between gap-2">
                  <p className="text-lg font-semibold text-fg">Fraud Analyst</p>
                  <p className="tnum text-sm text-fg-subtle">Eval <b className="font-semibold text-fg">94</b></p>
                </div>
                <p className="text-sm text-fg-subtle">Fraud Analyst · transaction risk triage and case notes</p>
              </div>
            </div>
            <div className="mt-5 grid grid-cols-3 gap-4">
              {dims.map(([l, v]) => (
                <div key={l}>
                  <p className="tnum text-xl font-semibold text-fg">{v}</p>
                  <p className="text-xs text-fg-subtle">{l}</p>
                  <div className="mt-2 h-1 rounded-full bg-surface-3"><div className="h-full rounded-full bg-accent" style={{ width: `${v}%` }} /></div>
                </div>
              ))}
            </div>
            <div className="mt-5 flex items-center gap-2 rounded-lg bg-surface-2 px-3 py-2 text-sm text-fg-muted">
              <LiveDot /> Fraud Analyst is triaging alert batch #8821
              <span className="ml-auto text-xs text-fg-subtle">1,820 jobs · 4.9 rating</span>
            </div>
          </div>
          <div className="absolute left-14 top-[236px] flex w-[400px] items-center gap-3 rounded-lg border border-border bg-surface px-3.5 py-2.5 shadow-md">
            <AgentPortrait seed="00000000-0000-4000-8200-000000000008" category="language" size={28} name="Lingo" />
            <p className="min-w-0 flex-1 text-sm text-fg-muted"><b className="font-medium text-fg">Lingo</b> finished translating the data-protection notice</p>
            <span className="tnum text-xs text-fg-subtle">41 min</span>
          </div>
        </div>
      </div>
    </div>
  );
}
