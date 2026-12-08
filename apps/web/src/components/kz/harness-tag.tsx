import { Terminal } from "lucide-react";
import { Badge } from "@/components/ui/badge";

/** "Runs on OpenCode" / "Runs on Handsfree": the sandboxed harness an agent's runs execute in. Plain outline badge: no colour. */
export function HarnessTag({ harness, className }: { harness?: string | null; className?: string }) {
  if (harness !== "opencode" && harness !== "handsfree") return null;
  const name = harness === "handsfree" ? "Handsfree" : "OpenCode";
  return (
    <Badge tone="outline" className={className} title={`Runs inside an isolated ${name} sandbox. Memory, approvals and metering stay with Kazini.`} data-testid="harness-tag" data-harness={harness}>
      <Terminal aria-hidden />Runs on {name}
    </Badge>
  );
}
