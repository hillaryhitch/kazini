import Link from "next/link";

/** A run that is paused on a question: it is not retrying and it is not billed while it waits. */
export function WaitingBanner({ approvals }: { approvals: Array<{ id: string; reason: string; desktop?: boolean }> }) {
  const desktop = approvals.some((a) => a.desktop);
  return (
    <div role="status" className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[color-mix(in_srgb,var(--warning)_30%,transparent)] bg-warning-soft px-4 py-3 text-sm text-fg">
      <div>
        <p className="font-medium">Waiting for your approval</p>
        <p className="text-fg-muted">{approvals[0]?.reason || "The agent is paused until you decide."} It is not retrying and it is not being billed while it waits.{desktop ? " The question is on the Devices page." : ""}</p>
      </div>
      <Link href={desktop ? "/devices" : "/approvals"} className="font-medium underline underline-offset-4">{desktop ? "Open Devices" : "Open approvals"}</Link>
    </div>
  );
}
