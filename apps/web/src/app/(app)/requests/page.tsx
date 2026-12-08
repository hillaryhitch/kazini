"use client";
import Link from "next/link";
import { ClipboardList, UserPlus } from "lucide-react";
import { useCan } from "@/lib/permissions";
import { Page, PageHeader } from "@/components/shell/page";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/states";
import { HireRequestsPanel } from "@/components/kz/hire-requests";

export default function RequestsPage() {
  const canRequest = useCan("hires.request");
  const decides = useCan("hires.create");
  return (
    <Page wide>
      <PageHeader title="My requests" description="Agents and divisions you've asked an admin to hire, and what they decided."
        actions={<>
          {decides && <Button asChild variant="secondary"><Link href="/approvals?tab=requests">Review everyone&apos;s requests</Link></Button>}
          {canRequest && <Button asChild variant="primary"><Link href="/hire"><UserPlus />Request an agent</Link></Button>}
        </>} />
      {canRequest ? <HireRequestsPanel mode="mine" /> : (
        <Card><EmptyState icon={<ClipboardList />} title="Requests aren't available for your role" description="Viewers can browse the catalogue. Ask an admin to change your role to request agents." /></Card>
      )}
    </Page>
  );
}
