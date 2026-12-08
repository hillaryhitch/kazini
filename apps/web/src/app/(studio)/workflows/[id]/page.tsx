"use client";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  addEdge, Background, BackgroundVariant, Controls, MiniMap, ReactFlow, ReactFlowProvider, useEdgesState, useNodesState, useReactFlow,
  type Connection, type Edge, type IsValidConnection,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { ArrowLeft, Check, Copy, KeyRound, Loader2, PanelLeft, PanelRight, Play, Plus, Rocket, Save, Settings2, Trash2, Webhook, Footprints } from "lucide-react";
import { toast } from "sonner";
import { useTheme } from "next-themes";
import { api, ApiError } from "@/lib/api";
import { Dialog, DialogContent, SheetContent } from "@/components/ui/dialog";
import * as DR from "@radix-ui/react-dialog";
import { TrailTimeline, TrailIntegrity } from "@/components/kz/trail";
import { Field, Input, Textarea } from "@/components/ui/input";
import { qk, useConnectors, useCredentials, useHires } from "@/lib/queries";
import { useCan } from "@/lib/permissions";
import { manualFields, manualInput, type ManualField } from "@/lib/node-settings";
import { nextNodeId, safeFromFlow, toFlow, uniqueName, type KzNode } from "@/lib/graph";
import { NODE_META, outputHandles } from "@/lib/nodes";
import { relTime } from "@/lib/format";
import { useRunStream } from "@/lib/use-run-stream";
import type { PublishResult, Workflow } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Kbd, Tooltip } from "@/components/ui/misc";
import { ErrorState } from "@/components/ui/states";
import { LogoMark } from "@/components/shell/logo";
import { RunStatusBadge } from "@/components/kz/status";
import { StudioContext } from "@/components/workflow/context";
import { WorkflowNodeView } from "@/components/workflow/node";
import { Inspector } from "@/components/workflow/inspector";
import { DND_MIME, NodePalette, type PaletteItem } from "@/components/workflow/palette";
import { cn } from "@/lib/utils";

const nodeTypes = { kz: WorkflowNodeView };

function Studio({ wf }: { wf: Workflow }) {
  const qc = useQueryClient();
  const { resolvedTheme } = useTheme();
  const canEdit = useCan("workflows.edit");
  const canPublish = useCan("workflows.publish");
  const canRun = useCan("workflows.run");
  const connectors = useConnectors();
  const hires = useHires();
  const credentials = useCredentials();
  const divisions = useQuery({ queryKey: qk.divisions, queryFn: api.divisions.list });
  const initial = useMemo(() => toFlow(wf.graph), [wf.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const [nodes, setNodes, onNodesChange] = useNodesState<KzNode>(initial.nodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>(initial.edges);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [name, setName] = useState(wf.name);
  const [dirty, setDirty] = useState(false);
  const [testRunId, setTestRunId] = useState<string | null>(null);
  const [runOpen, setRunOpen] = useState(false);
  const [trailOpen, setTrailOpen] = useState(false);
  const [secret, setSecret] = useState<NonNullable<PublishResult["webhook"]> | null>(null);
  // Existing workflows open on the canvas; the step palette is one click away.
  const [showPalette, setShowPalette] = useState(wf.graph.nodes.length === 0);
  const [showInspector, setShowInspector] = useState(true);
  // Small screens get the palette and inspector as sheets (the side panels need a wide screen).
  const [addOpen, setAddOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [selectedEdgeIds, setSelectedEdgeIds] = useState<string[]>([]);
  const rf = useReactFlow<KzNode, Edge>();
  const wrapper = useRef<HTMLDivElement>(null);
  const run = useRunStream(testRunId);

  const markDirty = () => setDirty(true);
  const selected = nodes.find((n) => n.id === selectedId) ?? null;
  const hasTrigger = nodes.some((n) => n.data.kzType.startsWith("trigger."));
  const nodeNames = nodes.map((n) => n.data.name);

  // ---- execution overlay from test-run events
  useEffect(() => {
    if (!run.data) return;
    const state = new Map<string, NonNullable<KzNode["data"]["exec"]>>();
    for (const e of run.data.events) {
      const id = String(e.data.nodeId ?? "");
      if (!id) continue;
      if (e.type === "node_started") state.set(id, { status: "running" });
      if (e.type === "approval_requested") state.set(id, { status: "waiting" });
      if (e.type === "node_finished") state.set(id, { status: e.data.status === "error" ? "error" : "success", durationMs: Number(e.data.durationMs ?? 0), output: e.data.output, error: e.data.error ? String(e.data.error) : undefined });
    }
    setNodes((ns) => ns.map((n) => ({ ...n, data: { ...n.data, exec: state.get(n.id) } })));
  }, [run.data?.events.length, run.data?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  const clearExec = () => setNodes((ns) => ns.map((n) => (n.data.exec ? { ...n, data: { ...n.data, exec: undefined } } : n)));

  // ---- graph editing
  const isValidConnection: IsValidConnection<Edge> = useCallback((c) => {
    if (c.source === c.target) return false;
    const target = rf.getNode(c.target!);
    if (target?.data.kzType.startsWith("trigger.")) return false;
    return !edges.some((e) => e.source === c.source && e.target === c.target && (e.sourceHandle ?? null) === (c.sourceHandle ?? null));
  }, [edges, rf]);
  const onConnect = useCallback((c: Connection) => {
    setEdges((es) => addEdge({ ...c, id: `e_${c.source}_${c.target}${c.sourceHandle ? "_" + c.sourceHandle : ""}`, type: "smoothstep" }, es));
    markDirty();
  }, [setEdges]);

  const addNode = useCallback((item: Pick<PaletteItem, "type" | "name" | "config">, at?: { x: number; y: number }) => {
    if (!canEdit) return;
    if (item.type.startsWith("trigger.") && nodes.some((n) => n.data.kzType.startsWith("trigger."))) { toast.error("A workflow can have one trigger."); return; }
    const id = nextNodeId(nodes.map((n) => n.id));
    const anchor = selected ?? nodes[nodes.length - 1];
    const position = at ?? (anchor ? { x: anchor.position.x + 300, y: anchor.position.y } : { x: 0, y: 120 });
    const newNode: KzNode = { id, type: "kz", position, data: { kzType: item.type, name: uniqueName(item.name, nodeNames), config: structuredClone(item.config) } };
    setNodes((ns) => [...ns.map((n) => ({ ...n, selected: false })), { ...newNode, selected: true }]);
    if (!at && anchor && outputHandles(anchor.data.kzType, anchor.data.config).length > 0 && !item.type.startsWith("trigger.")) {
      const handle = outputHandles(anchor.data.kzType, anchor.data.config)[0]!.id;
      setEdges((es) => [...es, { id: `e_${anchor.id}_${id}${handle ? "_" + handle : ""}`, source: anchor.id, target: id, ...(handle ? { sourceHandle: handle } : {}), type: "smoothstep" }]);
    }
    setSelectedId(id);
    markDirty();
  }, [canEdit, nodes, nodeNames, selected, setEdges, setNodes]);

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    const raw = e.dataTransfer.getData(DND_MIME);
    if (!raw) return;
    const item = JSON.parse(raw) as Pick<PaletteItem, "type" | "name" | "config">;
    const pos = rf.screenToFlowPosition({ x: e.clientX - 124, y: e.clientY - 30 });
    addNode(item, pos);
  };

  const updateSelected = (patch: Partial<KzNode["data"]>) => {
    if (!selectedId) return;
    setNodes((ns) => ns.map((n) => (n.id === selectedId ? { ...n, data: { ...n.data, ...patch } } : n)));
    markDirty();
  };
  /** Opens the step's settings: the side panel on wide screens, a sheet on small ones. */
  const openSettings = (id?: string) => {
    if (id) setSelectedId(id);
    setShowInspector(true);
    if (typeof window !== "undefined" && !window.matchMedia("(min-width: 1024px)").matches) setEditOpen(true);
  };
  /** Removes the selected step, or the selected join(s) when only a join is selected. */
  const removeSelected = () => {
    if (selectedId) { deleteSelected(); return; }
    if (selectedEdgeIds.length) { setEdges((es) => es.filter((e) => !selectedEdgeIds.includes(e.id))); setSelectedEdgeIds([]); markDirty(); }
  };
  const deleteSelected = () => {
    if (!selectedId) return;
    setNodes((ns) => ns.filter((n) => n.id !== selectedId));
    setEdges((es) => es.filter((e) => e.source !== selectedId && e.target !== selectedId));
    setSelectedId(null);
    markDirty();
  };

  // ---- persistence
  const save = useMutation({
    mutationFn: async () => {
      const g = safeFromFlow(rf.getNodes(), rf.getEdges());
      if (!g.ok) throw new Error(g.errors[0] ?? "The workflow graph is invalid.");
      return api.workflows.update(wf.id, { name: name.trim() || wf.name, graph: g.graph });
    },
    onSuccess: (w) => { setDirty(false); qc.setQueryData(qk.workflow(wf.id), w); qc.invalidateQueries({ queryKey: qk.workflows }); },
  });
  const doSave = async (quiet = false) => {
    try { const w = await save.mutateAsync(); if (!quiet) toast.success(`Draft v${w.version} saved`); return w; }
    catch (e) { toast.error((e as Error).message); return null; }
  };
  const publish = useMutation({
    mutationFn: async () => { const w = dirty ? await save.mutateAsync() : current; return api.workflows.publish(w.id); },
    onSuccess: (r) => {
      setDirty(false);
      qc.setQueryData(qk.workflow(wf.id), r.workflow);
      qc.invalidateQueries({ queryKey: qk.workflows });
      const t = r.workflow.trigger?.type;
      toast.success(`Published v${r.version}`, { description: t === "webhook" || t === "email" ? "The inbound address now runs this version." : t === "schedule" ? "The schedule now runs this version." : "Runs now use this version." });
      if (r.webhook?.secret) setSecret(r.webhook);
    },
    onError: (e: Error) => toast.error("Couldn't publish", { description: e.message }),
  });
  /** Runs always execute the latest published version (api contract). */
  const startRun = async (input: Record<string, unknown>) => {
    clearExec();
    try { const { runId } = await api.workflows.run(wf.id, input); setTestRunId(runId); setRunOpen(false); toast.success("Run started", { description: `Running published v${current.publishedVersion ?? ""}`.trim() }); }
    catch (e) {
      if (e instanceof ApiError && e.code === "workflow_not_published") { qc.setQueryData(qk.workflow(wf.id), { ...current, publishedVersion: null, hasUnpublishedChanges: true }); setRunOpen(true); toast.error("Publish before running", { description: e.message }); }
      else toast.error("Couldn't start the run", { description: (e as Error).message });
    }
  };
  const publishAndRun = async (input: Record<string, unknown>) => {
    try { await publish.mutateAsync(); } catch { return; }
    await startRun(input);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") { e.preventDefault(); if (canEdit) void doSave(); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (dirty) e.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const current = qc.getQueryData<Workflow>(qk.workflow(wf.id)) ?? wf;
  const needsPublish = dirty || current.publishedVersion === null || Boolean(current.hasUnpublishedChanges);
  const agentHireIds = [...new Set(nodes.filter((n) => n.data.kzType === "ai.agent" && n.data.config.hireId).map((n) => String(n.data.config.hireId)))];
  const setups = useQueries({ queries: agentHireIds.map((id) => ({ queryKey: ["hire-setup", id], queryFn: () => api.connections.setup(id), staleTime: 30_000, retry: false })) });
  const agentSetup: Record<string, string[]> = {};
  agentHireIds.forEach((id, i) => { const d = setups[i]?.data; if (d?.needsSetup) agentSetup[id] = d.items.filter((x) => !x.satisfied).map((x) => x.alternatives.length ? x.alternatives.join(" or ") : x.requirement); });
  const execSteps = nodes.filter((n) => n.data.exec?.status === "success").length;
  const studio = { connectors: connectors.data ?? [], hires: hires.data ?? [], divisions: divisions.data ?? [], credentials: credentials.data ?? [], webhookUrl: current.trigger?.webhookUrl ?? null, agentSetup };

  return (
    <StudioContext.Provider value={studio}>
      <div className="flex h-dvh flex-col bg-bg">
        <header className="flex h-[52px] shrink-0 items-center gap-2 border-b border-border bg-surface px-3">
          <Tooltip content="All workflows"><Button asChild variant="ghost" size="icon" aria-label="Back to workflows"><Link href="/workflows"><ArrowLeft /></Link></Button></Tooltip>
          <LogoMark size={22} className="hidden sm:block" />
          <label htmlFor="wf-name" className="sr-only">Workflow name</label>
          <input id="wf-name" value={name} disabled={!canEdit} onChange={(e) => { setName(e.target.value); markDirty(); }} className="min-w-0 max-w-[320px] flex-1 rounded-md bg-transparent px-1.5 py-1 text-md font-semibold text-fg outline-none hover:bg-surface-2 focus:bg-surface-2" />
          <Badge tone={current.publishedVersion === current.version && !dirty ? "success" : "neutral"}>
            {current.publishedVersion === current.version && !dirty ? `Published v${current.version}` : `Draft v${current.version}`}
          </Badge>
          {current.publishedVersion && current.publishedVersion !== current.version && <span className="hidden text-xs text-fg-subtle md:inline">Live: v{current.publishedVersion}</span>}
          <span className="hidden text-xs text-fg-subtle md:inline" aria-live="polite">{save.isPending ? <span className="flex items-center gap-1"><Loader2 className="size-3 animate-spin" />Saving</span> : dirty ? "Unsaved changes" : <span className="flex items-center gap-1"><Check className="size-3" />Saved {relTime(current.updatedAt)}</span>}</span>
          <div className="ml-auto flex items-center gap-1.5">
            <Tooltip content={showPalette ? "Hide steps" : "Show steps"}><Button variant="ghost" size="icon" aria-pressed={showPalette} aria-label="Toggle steps panel" onClick={() => setShowPalette((s) => !s)}><PanelLeft /></Button></Tooltip>
            <Tooltip content={showInspector ? "Hide inspector" : "Show inspector"}><Button variant="ghost" size="icon" aria-pressed={showInspector} aria-label="Toggle inspector" onClick={() => setShowInspector((s) => !s)}><PanelRight /></Button></Tooltip>
            <Tooltip content="Agent trail for this workflow"><Button variant="ghost" size="icon" aria-label="Open agent trail" onClick={() => setTrailOpen(true)}><Footprints /></Button></Tooltip>
            <span className="mx-1 h-5 w-px bg-border" />
            {selected && <Tooltip content="Step settings"><Button variant="ghost" size="icon" aria-label="Edit step settings" onClick={() => openSettings()}><Settings2 /></Button></Tooltip>}
            {canEdit && (selectedId || selectedEdgeIds.length > 0) && <Tooltip content="Remove selected" shortcut="Del"><Button variant="ghost" size="icon" aria-label="Remove selected" onClick={removeSelected}><Trash2 /></Button></Tooltip>}
            {canEdit && <Button className="md:hidden" size="icon" aria-label="Add a step" onClick={() => setAddOpen(true)}><Plus /></Button>}
            {canRun && <Button onClick={() => setRunOpen(true)} disabled={run.isLive}><Play />Run</Button>}
            {canEdit && <Tooltip content="Save draft" shortcut="⌘S"><Button onClick={() => void doSave()} loading={save.isPending && !publish.isPending} disabled={!dirty}><Save />Save</Button></Tooltip>}
            {canPublish ? <Button variant="primary" onClick={() => publish.mutate()} loading={publish.isPending}><Rocket />Publish</Button>
              : <Tooltip content="Managers and admins publish"><span><Button variant="primary" disabled><Rocket />Publish</Button></span></Tooltip>}
          </div>
        </header>

        <div className="flex min-h-0 flex-1">
          {showPalette && canEdit && (
            <aside aria-label="Steps" className="hidden w-[260px] shrink-0 border-r border-border bg-surface md:block">
              <NodePalette onAdd={(i) => addNode(i)} hasTrigger={hasTrigger} />
            </aside>
          )}
          <div ref={wrapper} className="relative min-w-0 flex-1" onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = "move"; }} onDrop={onDrop}>
            <ReactFlow<KzNode, Edge>
              nodes={nodes} edges={edges} nodeTypes={nodeTypes}
              onNodesChange={(c) => { onNodesChange(c); if (c.some((x) => x.type === "position" && x.dragging === false) || c.some((x) => x.type === "remove")) markDirty(); }}
              onEdgesChange={(c) => { onEdgesChange(c); if (c.some((x) => x.type === "remove")) markDirty(); }}
              onConnect={onConnect} isValidConnection={isValidConnection}
              onSelectionChange={({ nodes: sel, edges: es }) => { setSelectedId(sel[0]?.id ?? null); const ids = es.map((e) => e.id); setSelectedEdgeIds((prev) => (prev.length === ids.length && prev.every((x, i) => x === ids[i]) ? prev : ids)); }}
              onNodeDoubleClick={(_, n) => openSettings(n.id)} connectOnClick connectionRadius={36} edgesReconnectable={false}
              onPaneClick={() => setSelectedId(null)}
              nodesDraggable={canEdit} nodesConnectable={canEdit} elementsSelectable deleteKeyCode={canEdit ? ["Backspace", "Delete"] : null}
              fitView fitViewOptions={{ padding: 0.08, maxZoom: 1 }} minZoom={0.25} maxZoom={1.75}
              defaultEdgeOptions={{ type: "smoothstep" }} colorMode={resolvedTheme === "dark" ? "dark" : "light"} proOptions={{ hideAttribution: true }}>
              <Background variant={BackgroundVariant.Dots} gap={18} size={1.2} color="var(--grid-dot)" />
              <Controls position="bottom-left" showInteractive={false} />
              <MiniMap position="bottom-right" pannable zoomable nodeColor={(n) => ((n.data as KzNode["data"]).exec?.status === "error" ? "var(--danger)" : (n.data as KzNode["data"]).exec?.status === "success" ? "var(--success)" : "var(--border-strong)")} maskColor="color-mix(in srgb, var(--bg) 70%, transparent)" className="!hidden lg:!block" />
            </ReactFlow>
            {canEdit && nodes.length > 0 && <p className="pointer-events-none absolute left-3 top-3 hidden max-w-[360px] rounded-md bg-surface/90 px-2.5 py-1.5 text-xs text-fg-subtle shadow-xs backdrop-blur sm:block">Drag from the dot on the right of a step to the dot on the left of another, or tap one dot and then the other. Select a step or a line to remove it.</p>}
            {selected && <Button className="absolute bottom-3 left-1/2 z-10 -translate-x-1/2 shadow-md lg:hidden" size="sm" onClick={() => openSettings()}>Edit {selected.data.name}</Button>}
            {nodes.length === 0 && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                <div className="rounded-xl border border-dashed border-border-strong bg-surface/80 px-6 py-5 text-center backdrop-blur">
                  <p className="text-md font-medium text-fg">Start with a trigger</p>
                  <p className="mt-1 text-sm text-fg-subtle">Drag one in from the left, or click it to add.</p>
                </div>
              </div>
            )}
            {run.data && (
              <div className="absolute left-1/2 top-3 flex -translate-x-1/2 items-center gap-3 rounded-full border border-border bg-surface py-1.5 pr-1.5 pl-3 text-sm shadow-md animate-fade-in">
                <span className="text-fg-muted">Run of v{run.data.workflowVersion ?? current.publishedVersion}</span>
                <RunStatusBadge status={run.data.status} />
                <span className="tnum text-xs text-fg-subtle">{execSteps} of {nodes.length} steps</span>
                <Button asChild size="xs" variant="ghost"><Link href={`/runs/${run.data.id}`}>Open run</Link></Button>
                {!run.isLive && <Button size="xs" variant="ghost" onClick={() => { setTestRunId(null); clearExec(); }}>Clear</Button>}
              </div>
            )}
          </div>
          {showInspector && (
            <aside aria-label="Inspector" className="hidden w-[360px] shrink-0 border-l border-border bg-surface lg:block">
              {selected ? (
                <Inspector key={selected.id} node={selected} onChange={updateSelected} onDelete={deleteSelected} nodeNames={nodeNames} />
              ) : (
                <WorkflowPanel wf={current} nodes={nodes.length} edges={edges.length} />
              )}
            </aside>
          )}
        </div>
      </div>
      <RunDialog open={runOpen} onOpenChange={setRunOpen} wf={current} manual={manualFields(nodes.find((n) => n.data.kzType === "trigger.manual")?.data.config ?? {})} dirty={dirty} needsPublish={needsPublish} canPublish={canPublish}
        publishing={publish.isPending} onRun={startRun} onPublishAndRun={publishAndRun} />
      <DR.Root open={addOpen} onOpenChange={setAddOpen}>
        <SheetContent title="Add a step" description="Tap a step to add it after the selected one." width={420}>
          <div className="-mx-4 h-[70vh]"><NodePalette onAdd={(i) => { addNode(i); setAddOpen(false); }} hasTrigger={hasTrigger} /></div>
        </SheetContent>
      </DR.Root>
      <DR.Root open={editOpen && !!selected} onOpenChange={setEditOpen}>
        <SheetContent title={selected?.data.name ?? "Step"} description="Edit this step." width={420}>
          {selected && <Inspector key={selected.id} node={selected} onChange={updateSelected} onDelete={() => { deleteSelected(); setEditOpen(false); }} nodeNames={nodeNames} />}
        </SheetContent>
      </DR.Root>
      <DR.Root open={trailOpen} onOpenChange={setTrailOpen}>
        <SheetContent title="Agent trail" description={`Everything recorded for ${current.name}, newest run first.`} width={640}>
          <div className="mb-4"><TrailIntegrity /></div>
          {trailOpen && <TrailTimeline query={{ workflowId: wf.id }} emptyText="Nothing recorded yet. Run the workflow to see each step, decision and tool call." />}
        </SheetContent>
      </DR.Root>
      <Dialog open={!!secret} onOpenChange={(o) => !o && setSecret(null)}>
        <DialogContent title="Save the webhook secret" description="Callers must send it in a header. It is shown once: Kazini only keeps a hash."
          footer={<Button variant="primary" onClick={() => setSecret(null)}>I've saved it</Button>}>
          {secret && (
            <dl className="space-y-3 text-sm">
              <div><dt className="text-xs text-fg-subtle">URL</dt><dd><CopyField value={secret.url} label="webhook URL" /></dd></div>
              <div><dt className="text-xs text-fg-subtle">Header</dt><dd><CopyField value={secret.secretHeader} label="header name" /></dd></div>
              <div><dt className="flex items-center gap-1 text-xs text-fg-subtle"><KeyRound className="size-3" />Secret</dt><dd><CopyField value={secret.secret ?? ""} label="secret" /></dd></div>
            </dl>
          )}
        </DialogContent>
      </Dialog>
    </StudioContext.Provider>
  );
}

function CopyField({ value, label }: { value: string; label: string }) {
  return (
    <div className="mt-1 flex items-center gap-1.5">
      <code className="min-w-0 flex-1 truncate rounded-md border border-border bg-surface-2 px-2 py-1.5 font-mono text-[11.5px] text-fg-muted">{value}</code>
      <Button size="icon-sm" aria-label={`Copy ${label}`} onClick={() => { void navigator.clipboard?.writeText(value); toast.success(`Copied the ${label}`); }}><Copy /></Button>
    </div>
  );
}

function RunDialog({ open, onOpenChange, wf, manual, dirty, needsPublish, canPublish, publishing, onRun, onPublishAndRun }: {
  open: boolean; onOpenChange: (o: boolean) => void; wf: Workflow; manual: ManualField[]; dirty: boolean; needsPublish: boolean; canPublish: boolean; publishing: boolean;
  onRun: (input: Record<string, unknown>) => Promise<void>; onPublishAndRun: (input: Record<string, unknown>) => Promise<void>;
}) {
  const [text, setText] = useState("{}");
  const [busy, setBusy] = useState(false);
  const [vals, setVals] = useState<Record<string, string | boolean>>({});
  let input: Record<string, unknown> | null = null;
  let error: string | undefined;
  const form = manual.length ? manualInput(manual, vals) : null;
  if (form) { input = Object.keys(form.errors).length ? null : form.input; }
  else try { const v = JSON.parse(text || "{}"); if (v && typeof v === "object" && !Array.isArray(v)) input = v; else error = "Input must be a JSON object, like {\"url\": \"https://…\"}"; }
  catch { error = "That isn't valid JSON yet."; }
  const go = async (fn: typeof onRun) => { if (!input) return; setBusy(true); try { await fn(input); } finally { setBusy(false); } };
  const published = wf.publishedVersion;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="Run workflow" description={published ? `Runs use the published version (v${published}).` : "This workflow hasn't been published yet."}
        footer={<>
          <Button onClick={() => onOpenChange(false)}>Cancel</Button>
          {needsPublish && published !== null && <Button disabled={!input || busy} loading={busy && !publishing} onClick={() => go(onRun)}>Run v{published}</Button>}
          {needsPublish && canPublish ? <Button variant="primary" disabled={!input || busy} loading={publishing} onClick={() => go(onPublishAndRun)}><Rocket />Publish and run</Button>
            : !needsPublish ? <Button variant="primary" disabled={!input || busy} loading={busy} onClick={() => go(onRun)}><Play />Run v{published}</Button> : null}
        </>}>
        <div className="space-y-4">
          {needsPublish && (
            <div role="status" className="flex gap-3 rounded-lg border border-[color-mix(in_srgb,var(--warning)_25%,transparent)] bg-warning-soft p-3 text-sm">
              <Rocket className="mt-0.5 size-4 shrink-0 text-warning" />
              <div>
                <p className="font-medium text-fg">{published === null ? "Publish to run it" : dirty ? "You have unsaved changes" : "Your latest changes aren't published"}</p>
                <p className="mt-0.5 text-fg-muted">{published === null
                  ? canPublish ? "Publishing checks the graph (one trigger, every step reachable, required settings) and makes it runnable." : "Ask a manager or admin to publish it. Members can edit and run published workflows."
                  : canPublish ? `Publish them to run the new version, or run the live v${published} as it is.` : `You can run the live v${published}. A manager or admin must publish your changes.`}</p>
              </div>
            </div>
          )}
{form ? (
            <div className="space-y-3" data-testid="run-inputs">
              {manual.map((f) => f.type === "boolean" ? (
                <label key={f.key} className="flex items-center gap-2 text-sm text-fg"><input type="checkbox" className="accent-[var(--accent)]" checked={vals[f.key] === true} onChange={(e) => setVals({ ...vals, [f.key]: e.target.checked })} />{f.label || f.key}</label>
              ) : (
                <Field key={f.key} label={f.label || f.key}><Input aria-label={f.label || f.key} type={f.type === "number" ? "number" : "text"} value={typeof vals[f.key] === "string" ? (vals[f.key] as string) : ""} onChange={(e) => setVals({ ...vals, [f.key]: e.target.value })} /></Field>
              ))}
              {Object.keys(form.errors).length > 0 && <p className="text-xs text-fg-subtle">Fill in every field to run.</p>}
            </div>
          ) : (
                    <Field label="Input" help="Available to steps as {{ $trigger.field }}. Leave {} when the workflow needs no input.">
            <Textarea rows={6} className="font-mono text-[12px]" value={text} onChange={(e) => setText(e.target.value)} aria-invalid={error ? true : undefined} />
          </Field>
          )}
          {error && <p role="alert" className="-mt-2 text-xs text-danger">{error}</p>}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function WorkflowPanel({ wf, nodes, edges }: { wf: Workflow; nodes: number; edges: number }) {
  const url = wf.trigger?.webhookUrl ? (typeof window !== "undefined" ? window.location.origin : "") + wf.trigger.webhookUrl : null;
  return (
    <div className="space-y-6 p-4">
      <div>
        <p className="text-xs text-fg-subtle">Workflow</p>
        <p className="mt-1 text-sm text-fg-muted">{wf.description || "No description yet."}</p>
      </div>
      <dl className="grid grid-cols-2 gap-3 text-sm">
        <div><dt className="text-xs text-fg-subtle">Steps</dt><dd className="tnum font-medium text-fg">{nodes}</dd></div>
        <div><dt className="text-xs text-fg-subtle">Connections</dt><dd className="tnum font-medium text-fg">{edges}</dd></div>
        <div><dt className="text-xs text-fg-subtle">Runs this month</dt><dd className="tnum font-medium text-fg">{wf.runsThisMonth}</dd></div>
        <div><dt className="text-xs text-fg-subtle">Owner</dt><dd className="font-medium text-fg">{wf.createdByName}</dd></div>
      </dl>
      {url && (
        <div>
          <p className="flex items-center gap-1.5 text-sm font-medium text-fg"><Webhook className="size-4 text-fg-subtle" />{wf.trigger?.type === "email" ? "Inbound address" : "Webhook URL"}</p>
          <div className="mt-1.5 flex items-center gap-1.5">
            <code className="min-w-0 flex-1 truncate rounded-md border border-border bg-surface-2 px-2 py-1.5 font-mono text-[11.5px] text-fg-muted">{url}</code>
            <Button size="icon-sm" aria-label="Copy webhook URL" onClick={() => { void navigator.clipboard?.writeText(url); toast.success("Webhook URL copied"); }}><Copy /></Button>
          </div>
        </div>
      )}
      <div className="rounded-lg border border-border bg-surface-2/60 p-3 text-xs text-fg-subtle">
        <p className="font-medium text-fg-muted">Tips</p>
        <ul className="mt-1.5 space-y-1">
          <li>Select a step to configure it.</li>
          <li>Drag from a handle to connect steps.</li>
          <li>Type <code className="font-mono">{"{{"}</code> in any field to use data from earlier steps.</li>
          <li><Kbd>⌫</Kbd> deletes the selected step. <Kbd>⌘</Kbd><Kbd>S</Kbd> saves.</li>
        </ul>
      </div>
      <p className="text-xs text-fg-subtle">{NODE_META["human.approval"].label} steps and high-risk connector actions pause runs until someone decides in Approvals.</p>
    </div>
  );
}

export default function WorkflowStudioPage() {
  const { id } = useParams<{ id: string }>();
  const wf = useQuery({ queryKey: qk.workflow(id), queryFn: () => api.workflows.get(id), staleTime: Infinity });
  if (wf.error) return <div className="grid h-dvh place-items-center"><ErrorState error={wf.error} onRetry={() => wf.refetch()} /></div>;
  if (!wf.data) return <div className={cn("grid h-dvh place-items-center")}><LogoMark size={28} className="animate-pulse" /></div>;
  return <ReactFlowProvider><Studio wf={wf.data} /></ReactFlowProvider>;
}
