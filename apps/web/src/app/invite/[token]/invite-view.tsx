"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { ShieldCheck } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import { Segmented } from "@/components/ui/misc";
import { Wordmark } from "@/components/shell/logo";
import { BrandPanel } from "@/app/login/login-view";

/** New accounts must meet the api password policy (12+ characters). */
export const NewAccountSchema = z.object({
  name: z.string().trim().min(1, "Enter your name").max(120),
  password: z.string().min(12, "Use at least 12 characters").max(512),
  confirm: z.string(),
}).refine((v) => v.password === v.confirm, { message: "The passwords don't match", path: ["confirm"] });
const ExistingSchema = z.object({ password: z.string().min(1, "Enter your current Kazini password") });

export function InviteView({ token }: { token: string }) {
  const router = useRouter();
  const qc = useQueryClient();
  const [mode, setMode] = useState<"new" | "existing">("new");
  const [error, setError] = useState<string | null>(null);
  const tokenOk = /^[A-Za-z0-9_-]{20,200}$/.test(token);
  const fresh = useForm<z.infer<typeof NewAccountSchema>>({ resolver: zodResolver(NewAccountSchema), defaultValues: { name: "", password: "", confirm: "" } });
  const existing = useForm<z.infer<typeof ExistingSchema>>({ resolver: zodResolver(ExistingSchema), defaultValues: { password: "" } });
  const accept = async (body: { name?: string; password?: string }) => {
    setError(null);
    try {
      const me = await api.auth.acceptInvitation({ token, ...body });
      qc.setQueryData(["me"], me);
      router.replace("/");
    } catch (e) {
      const err = e instanceof ApiError ? e : null;
      setError(err?.code === "invalid_invitation" ? "This invitation is invalid, already used or expired. Ask whoever invited you for a new link."
        : err?.status === 401 ? "That password doesn't match the existing account for this email. Sign in first, or try again."
        : err?.message ?? "Couldn't accept the invitation. Try again.");
    }
  };
  return (
    <div className="grid min-h-dvh lg:grid-cols-[minmax(440px,1fr)_1.15fr]">
      <div className="flex flex-col px-6 py-8 sm:px-12 lg:px-16">
        <Wordmark />
        <div className="my-auto w-full max-w-[380px] py-12">
          <h1 className="display text-3xl text-fg">Join your team on Kazini</h1>
          <p className="mt-2 text-base text-fg-subtle">You&apos;ve been invited to a workspace. Set up your account to accept.</p>
          {!tokenOk ? (
            <p role="alert" className="mt-8 rounded-md border border-[color-mix(in_srgb,var(--danger)_25%,transparent)] bg-danger-soft px-3 py-2 text-sm text-danger">This link is incomplete. Copy the whole invitation link and open it again.</p>
          ) : (
            <>
              <Segmented className="mt-8" label="Account" value={mode} onChange={(v) => { setMode(v); setError(null); }} options={[{ value: "new", label: "I'm new to Kazini" }, { value: "existing", label: "I have an account" }]} />
              {mode === "new" ? (
                <form noValidate className="mt-6 space-y-4" onSubmit={fresh.handleSubmit((v) => accept({ name: v.name, password: v.password }))}>
                  <Field label="Your name" error={fresh.formState.errors.name?.message}><Input autoComplete="name" className="h-10" {...fresh.register("name")} /></Field>
                  <Field label="Password" help="At least 12 characters." error={fresh.formState.errors.password?.message}><Input type="password" autoComplete="new-password" className="h-10" {...fresh.register("password")} /></Field>
                  <Field label="Confirm password" error={fresh.formState.errors.confirm?.message}><Input type="password" autoComplete="new-password" className="h-10" {...fresh.register("confirm")} /></Field>
                  {error && <p role="alert" className="rounded-md border border-[color-mix(in_srgb,var(--danger)_25%,transparent)] bg-danger-soft px-3 py-2 text-sm text-danger">{error}</p>}
                  <Button type="submit" variant="primary" size="lg" className="w-full" loading={fresh.formState.isSubmitting}>Create account and join</Button>
                </form>
              ) : (
                <form noValidate className="mt-6 space-y-4" onSubmit={existing.handleSubmit((v) => accept({ password: v.password }))}>
                  <p className="text-sm text-fg-subtle">Confirm it&apos;s you with the password of the Kazini account for the invited email.</p>
                  <Field label="Password" error={existing.formState.errors.password?.message}><Input type="password" autoComplete="current-password" className="h-10" {...existing.register("password")} /></Field>
                  {error && <p role="alert" className="rounded-md border border-[color-mix(in_srgb,var(--danger)_25%,transparent)] bg-danger-soft px-3 py-2 text-sm text-danger">{error}</p>}
                  <Button type="submit" variant="primary" size="lg" className="w-full" loading={existing.formState.isSubmitting}>Accept invitation</Button>
                </form>
              )}
            </>
          )}
        </div>
        <p className="flex items-center gap-1.5 text-xs text-fg-subtle"><ShieldCheck className="size-3.5" />Invitations work once and expire after 7 days.</p>
      </div>
      <BrandPanel />
    </div>
  );
}
