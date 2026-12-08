"use client";
import { useEffect, useId, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

/**
 * Destructive confirmation that only enables the action once the person types `phrase` exactly
 * (case-sensitive, surrounding spaces ignored). Used for bulk memory forgetting.
 */
export function TypedConfirmDialog({ open, onOpenChange, title, description, phrase, confirmLabel, onConfirm, loading, children }: {
  open: boolean; onOpenChange: (o: boolean) => void; title: ReactNode; description?: ReactNode; phrase: string; confirmLabel: string;
  onConfirm: () => void; loading?: boolean; children?: ReactNode;
}) {
  const [value, setValue] = useState("");
  const id = useId();
  useEffect(() => { if (!open) setValue(""); }, [open]);
  const matches = value.trim() === phrase.trim() && phrase.trim().length > 0;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="sm" title={title} description={description}
        footer={<><Button onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="danger" disabled={!matches} loading={loading} onClick={() => matches && onConfirm()}>{confirmLabel}</Button></>}>
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (matches) onConfirm(); }}>
          {children}
          <label htmlFor={id} className="block text-sm text-fg-muted">Type <b className="select-all rounded bg-surface-2 px-1 font-mono text-[12.5px] font-medium text-fg">{phrase}</b> to confirm</label>
          <Input id={id} value={value} onChange={(e) => setValue(e.target.value)} autoComplete="off" spellCheck={false} aria-describedby={`${id}-hint`} />
          <p id={`${id}-hint`} className="text-xs text-fg-subtle">{matches ? "Ready. This can't be undone after the 7-day purge." : "The button unlocks when the text matches exactly."}</p>
        </form>
      </DialogContent>
    </Dialog>
  );
}
