"use client";
import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { HARNESS_HELP } from "@kazini/shared";
import { api } from "@/lib/api";
import { qk, useHarnesses } from "@/lib/queries";
import { useCan } from "@/lib/permissions";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { Field, Textarea } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/misc";

const parse = (s: string) => [...new Set(s.split(/[\n,]/).map((m) => m.trim()).filter(Boolean))];

/** Admin: which models count as "strong". The hire flow pre-selects Handsfree for them; nothing is switched automatically. */
export function AgentSettingsTab() {
  const qc = useQueryClient();
  const canManage = useCan("org.manage");
  const h = useHarnesses();
  const [text, setText] = useState<string | null>(null);
  useEffect(() => { if (h.data && text === null) setText(h.data.strongModels.join("\n")); }, [h.data, text]);
  const save = useMutation({
    mutationFn: () => api.harnesses.setStrongModels(parse(text ?? "")),
    onSuccess: () => { toast.success("Strong models saved"); void qc.invalidateQueries({ queryKey: qk.harnesses }); },
    onError: (e: Error) => toast.error("Couldn't save", { description: e.message }),
  });
  if (!h.data) return <Skeleton className="h-40 w-full max-w-3xl rounded-lg" />;
  const dirty = parse(text ?? "").join("\n") !== h.data.strongModels.join("\n");
  const handsfree = h.data.items.find((i) => i.id === "handsfree");
  return (
    <Card className="max-w-3xl">
      <CardHeader title="Agent settings" description="Where agents run, and which models are strong enough for Handsfree." />
      <form className="space-y-5 border-t border-border px-4 py-5" onSubmit={(e) => { e.preventDefault(); if (dirty && canManage) save.mutate(); }}>
        <p className="text-sm text-fg-muted">{HARNESS_HELP}</p>
        <Field label="Strong models" help={h.data.strongModelsConfigured ? "One model name per line, exactly as LiteLLM names it. When an agent runs on one of these, Handsfree is pre-selected in the hire form. It is a recommendation: nothing is switched for you." : "Using the server's default list. Save to set your own. When an agent runs on one of these, Handsfree is pre-selected in the hire form; nothing is switched for you."}>
          <Textarea rows={6} value={text ?? ""} disabled={!canManage} onChange={(e) => setText(e.target.value)} placeholder="claude-sonnet-5-5" />
        </Field>
        {handsfree && !handsfree.enabled && <p className="text-xs text-fg-subtle" data-testid="handsfree-off">Handsfree is switched off on this server (HANDSFREE_ENABLED=0). Agents set to Handsfree run on OpenCode until it is switched on.</p>}
        <div className="flex justify-end"><Button type="submit" variant="primary" disabled={!dirty || !canManage} loading={save.isPending}>Save</Button></div>
      </form>
    </Card>
  );
}
