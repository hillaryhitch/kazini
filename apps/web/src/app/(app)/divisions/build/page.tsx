"use client";
import Link from "next/link";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Network } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { useCatalog, useHires } from "@/lib/queries";
import { useCan } from "@/lib/permissions";
import type { CustomDivisionInput } from "@/lib/types";
import { Page } from "@/components/shell/page";
import { Skeleton } from "@/components/ui/misc";
import { EmptyState } from "@/components/ui/states";
import { CustomDivisionForm } from "@/components/kz/custom-division";

export default function BuildDivisionPage() {
  const router = useRouter();
  const qc = useQueryClient();
  const canCreate = useCan("divisions.create");
  const canHire = useCan("hires.create");
  const money = useCan("benefits.view");
  const catalog = useCatalog();
  const hires = useHires();
  const [error, setError] = useState<string | null>(null);

  const create = useMutation({
    mutationFn: async (input: CustomDivisionInput) => {
      const d = await api.divisions.createCustom(input);
      await api.divisions.run(d.id);
      return d;
    },
    onSuccess: (d) => {
      qc.invalidateQueries({ queryKey: ["divisions"] }); qc.invalidateQueries({ queryKey: ["hires"] });
      toast.success(`${d.name} is starting`, { description: "The lead is planning the work." });
      router.push(`/divisions/${d.id}`);
    },
    onError: (e: Error) => setError(e.message),
  });

  if (!canCreate) return <Page><EmptyState icon={<Network />} title="Your role can't build divisions" description="Ask a manager or admin to build one, or to change your role." /></Page>;
  return (
    <Page>
      <Link href="/divisions" className="mb-5 inline-flex items-center gap-1.5 text-sm text-fg-subtle hover:text-fg"><ArrowLeft className="size-3.5" />Divisions</Link>
      <div className="mb-8"><h1 className="display text-2xl text-fg">Build a division</h1><p className="mt-1 text-base text-fg-subtle">Choose your own lead and specialists. Hire new agents here, or use ones you already have.</p></div>
      {catalog.isLoading || hires.isLoading ? <Skeleton className="h-96 rounded-lg" /> : (
        <CustomDivisionForm hires={hires.data ?? []} templates={catalog.data ?? []} canHire={canHire} money={money} submitting={create.isPending} error={error}
          onSubmit={(input) => { setError(null); create.mutate(input); }} />
      )}
    </Page>
  );
}
