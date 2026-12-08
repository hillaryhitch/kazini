"use client";
/** Alert preferences: which events reach you, on which channel (in the app, e-mail, browser push), plus a test button. */
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { BellRing } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { qk, useAlertPrefs } from "@/lib/queries";
import { disablePush, enablePush, pushSupported } from "@/lib/push";
import type { AlertPrefT } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton, Switch } from "@/components/ui/misc";

type Channel = "inApp" | "email" | "push";

export function AlertPrefs() {
  const qc = useQueryClient();
  const q = useAlertPrefs();
  const [busy, setBusy] = useState(false);
  const save = useMutation({
    mutationFn: (prefs: AlertPrefT[]) => api.notifications.setPrefs(prefs.map(({ event, inApp, email, push }) => ({ event, inApp, email, push }))),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: qk.alertPrefs }); },
    onError: (e: Error) => toast.error(e.message),
  });
  const test = useMutation({ mutationFn: api.notifications.test, onSuccess: () => toast.success("Test alert sent on every channel that is set up"), onError: (e: Error) => toast.error(e.message) });
  if (q.isLoading || !q.data) return <Skeleton className="h-40" />;
  const d = q.data;
  const set = (event: AlertPrefT["event"], ch: Channel, v: boolean) => save.mutate(d.prefs.map((p) => (p.event === event ? { ...p, [ch]: v } : p)));
  const canPush = d.pushAvailable && d.vapidPublicKey && pushSupported();
  const turnOnPush = async () => {
    setBusy(true);
    try {
      const r = await enablePush(d.vapidPublicKey!, (s) => api.notifications.subscribePush(s));
      if (r === "denied") toast.error("Your browser blocked notifications. Allow them for this site and try again."); else toast.success("Alerts will reach this browser");
      void qc.invalidateQueries({ queryKey: qk.alertPrefs });
    } catch (e) { toast.error((e as Error).message); } finally { setBusy(false); }
  };
  const turnOffPush = async () => {
    setBusy(true);
    try { await disablePush((endpoint) => api.notifications.unsubscribePush(endpoint)); toast.success("This browser will no longer get alerts"); void qc.invalidateQueries({ queryKey: qk.alertPrefs }); } catch (e) { toast.error((e as Error).message); } finally { setBusy(false); }
  };
  const cell = (p: AlertPrefT, ch: Channel, enabled: boolean, label: string) => (
    <td className="px-3 py-2 text-center"><Switch checked={p[ch]} disabled={!enabled || save.isPending} onCheckedChange={(v) => set(p.event, ch, v)} aria-label={`${label}: ${p.label}`} /></td>
  );
  return (
    <Card className="space-y-4 p-4">
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead><tr className="text-left text-xs text-fg-subtle"><th className="px-3 py-2 font-medium">Tell me when</th><th className="px-3 py-2 text-center font-medium">In the app</th><th className="px-3 py-2 text-center font-medium">E-mail</th><th className="px-3 py-2 text-center font-medium">Browser push</th></tr></thead>
          <tbody className="divide-y divide-border-subtle">
            {d.prefs.map((p) => (
              <tr key={p.event}><th scope="row" className="px-3 py-2 text-left font-normal text-fg">{p.label}</th>{cell(p, "inApp", true, "In the app")}{cell(p, "email", d.emailAvailable, "E-mail")}{cell(p, "push", d.pushAvailable, "Browser push")}</tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
        <p className="text-fg-subtle">
          {!d.emailAvailable && "E-mail is not set up on this server. "}{!d.pushAvailable && "Browser push is not set up on this server. "}
          {d.pushAvailable && `${d.pushSubscriptions} browser${d.pushSubscriptions === 1 ? "" : "s"} subscribed.`}
        </p>
        <div className="flex flex-wrap gap-2">
          {canPush && <Button onClick={turnOnPush} loading={busy}><BellRing />Enable push on this browser</Button>}
          {canPush && d.pushSubscriptions > 0 && <Button variant="ghost" onClick={turnOffPush} loading={busy}>Stop push on this browser</Button>}
          <Button onClick={() => test.mutate()} loading={test.isPending}>Send a test alert</Button>
        </div>
      </div>
    </Card>
  );
}
