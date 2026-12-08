"use client";
import { Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { Download, FolderOpen, Laptop, Globe, ShieldCheck } from "lucide-react";
import { api } from "@/lib/api";
import { BrowserDevice, BrowserKeys, type BrowserRoot, type DirHandleLike } from "@/lib/browser-device";
import { Page, PageHeader } from "@/components/shell/page";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input, Field } from "@/components/ui/input";

// A Tier 0 connection lives only as long as this tab, so keep one per page load.
let active: BrowserDevice | null = null;

type Picker = () => Promise<DirHandleLike & { name: string }>;
const picker = (): Picker | null => (typeof window !== "undefined" && "showDirectoryPicker" in window ? () => (window as unknown as { showDirectoryPicker(o: object): Promise<DirHandleLike & { name: string }> }).showDirectoryPicker({ mode: "readwrite" }) : null);
const osName = () => { const u = typeof navigator === "undefined" ? "" : navigator.userAgent; return /Windows/i.test(u) ? "windows" : /Mac/i.test(u) ? "macos" : "linux"; };

function PairInner() {
  const sp = useSearchParams();
  const [code, setCode] = useState(sp.get("code") ?? "");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ deviceId: string; folder: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const pick = picker();
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const deep = `kazini://pair?code=${encodeURIComponent(code.trim())}&server=${encodeURIComponent(origin)}`;
  const os = osName();

  async function tier0() {
    setErr(null);
    if (!pick) return;
    let dir: DirHandleLike & { name: string };
    try { dir = await pick(); } catch { return; } // the person closed the picker
    setBusy(true);
    try {
      const keys = await BrowserKeys.create();
      const paired = await api.devices.pair({ code: code.trim(), name: `${os} browser tab`, os: "browser", version: "web", publicKey: keys.publicKeyB64, tier: 0 });
      const roots = new Map<string, BrowserRoot>([[dir.name, { handle: dir, writable: true }]]);
      active?.stop();
      active = new BrowserDevice({ apiBase: paired.apiBase, wsUrl: paired.wsUrl, deviceId: paired.deviceId, token: paired.deviceToken, keys, serverPublicKey: paired.serverPublicKey, roots });
      await active.start();
      setDone({ deviceId: paired.deviceId, folder: dir.name });
    } catch (e) { setErr((e as Error).message); toast.error((e as Error).message); } finally { setBusy(false); }
  }

  return (
    <Page>
      <PageHeader title="Connect this computer" description="A web page cannot see your computer by itself. That is a feature. Pick how much you want to share." />
      <div className="space-y-5">
        <Field label="Pairing code" help="From the link you were sent. It works once and expires in 15 minutes."><Input value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} className="max-w-xs font-mono" aria-label="Pairing code" /></Field>
        {done ? (
          <Card className="space-y-2 p-4" role="status">
            <p className="flex items-center gap-2 text-sm font-semibold text-fg"><ShieldCheck className="size-4" />Connected to the folder “{done.folder}”.</p>
            <p className="text-sm text-fg-muted">Leave this tab open while the agent works. Closing it disconnects, and so does the pause button on the Devices page. Nothing is shared until you turn on a permission there.</p>
            <Button asChild variant="primary"><a href="/devices">Go to Devices</a></Button>
          </Card>
        ) : (
          <div className="grid gap-4 lg:grid-cols-2">
            <Card className="flex flex-col gap-3 p-4" data-testid="tier-0">
              <div className="flex items-center gap-2"><Globe className="size-5" aria-hidden /><h2 className="text-md font-semibold">In this browser tab</h2><Badge>No install</Badge></div>
              <ul className="list-disc space-y-1 pl-5 text-sm text-fg-muted"><li>You pick one folder. The agent sees only that folder.</li><li>Works only while this tab stays open.</li><li>No commands, no other apps, no screen control.</li><li>Needs Chrome, Edge or another browser that can open folders.</li></ul>
              {pick ? <Button variant="primary" onClick={tier0} loading={busy} disabled={code.trim().length < 6}><FolderOpen />Choose a folder</Button> : <p className="text-sm text-warning">This browser cannot open folders for a web page. Use the app instead.</p>}
              {err && <p role="alert" className="text-sm text-danger">{err}</p>}
            </Card>
            <Card className="flex flex-col gap-3 p-4" data-testid="tier-1">
              <div className="flex items-center gap-2"><Laptop className="size-5" aria-hidden /><h2 className="text-md font-semibold">Kazini Link app</h2><Badge tone="accent">Recommended</Badge></div>
              <ul className="list-disc space-y-1 pl-5 text-sm text-fg-muted"><li>A small background app that stays connected, even when this tab is closed.</li><li>Works in the folders you grant, runs only the commands you allow, and asks before anything risky.</li><li>Has a pause button and shows a notice on this computer for every request.</li><li>Needs your IT or security team’s approval on a work laptop.</li></ul>
              <ol className="list-decimal space-y-2 pl-5 text-sm text-fg-muted">
                <li>Install the app. <span className="block font-mono text-xs text-fg">{os === "windows" ? `iwr ${origin}/install/install.ps1 | iex` : `curl -fsSL ${origin}/install/install.sh | sh`}</span><a className="inline-flex items-center gap-1 text-accent-text hover:underline" href={os === "windows" ? "/install/install.ps1" : "/install/install.sh"} download><Download className="size-3.5" />Download the installer</a></li>
                <li>Open the app with this code.<div><Button asChild variant="primary" size="sm"><a href={deep}>Open Kazini Link</a></Button></div></li>
                <li>Or type it in: <span className="block font-mono text-xs text-fg">kazini-link pair {code.trim() || "YOURCODE"}</span></li>
              </ol>
            </Card>
          </div>
        )}
        <p className="text-xs text-fg-subtle">Both options start with everything off. After connecting you choose, per computer, whether the agent may work on copies on our server, and whether it may work on your machine. You can switch either off, pause, or disconnect at any time.</p>
      </div>
    </Page>
  );
}
export default function PairPage() { return <Suspense><PairInner /></Suspense>; }
