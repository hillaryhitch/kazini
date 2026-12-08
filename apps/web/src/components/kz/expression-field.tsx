"use client";
import { useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Braces } from "lucide-react";
import { activeExpressionAt, expressionErrors, expressionSuggestions, type Suggestion } from "@/lib/expressions";
import { cn } from "@/lib/utils";
import { inputBase } from "@/components/ui/input";

export interface ExpressionFieldProps {
  value: string;
  onChange: (v: string) => void;
  nodeNames?: string[];
  fields?: string[];
  multiline?: boolean;
  rows?: number;
  placeholder?: string;
  id?: string;
  mono?: boolean;
  "aria-label"?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean;
}

/**
 * Text input that understands {{ expressions }}: autocompletes $json / $trigger / $node["…"] / $now
 * when the caret is inside `{{`, and validates every expression (path access only).
 */
export function ExpressionField({ value, onChange, nodeNames = [], fields = [], multiline, rows = 3, placeholder, id: idProp, mono, ...aria }: ExpressionFieldProps) {
  const autoId = useId();
  const id = idProp ?? autoId;
  const listId = `${id}-suggestions`;
  const errId = `${id}-errors`;
  const ref = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const [caret, setCaret] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState(false);

  const ctx = caret == null ? null : activeExpressionAt(value, caret);
  const suggestions: Suggestion[] = useMemo(() => (ctx ? expressionSuggestions(ctx.partial, { nodeNames, fields }) : []), [ctx?.partial, ctx?.start, nodeNames.join("|"), fields.join("|")]); // eslint-disable-line react-hooks/exhaustive-deps
  const open = !!ctx && !dismissed && suggestions.length > 0;
  const errors = useMemo(() => expressionErrors(value).filter(() => !open), [value, open]);

  const sync = () => { const el = ref.current; if (el) setCaret(el.selectionStart); };
  const insert = (s: Suggestion) => {
    if (!ctx || caret == null) return;
    const after = value.slice(caret);
    const head = value.slice(0, ctx.start) + " " + s.insert;
    const tail = " }}" + after.replace(/^\s*\}\}/, "");
    const next = head + tail;
    onChange(next);
    const pos = head.length;
    requestAnimationFrame(() => { const el = ref.current; if (el) { el.focus(); el.setSelectionRange(pos, pos); setCaret(pos); } });
    setActive(0);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (!open) return;
    if (e.key === "ArrowDown") { e.preventDefault(); setActive((a) => (a + 1) % suggestions.length); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive((a) => (a - 1 + suggestions.length) % suggestions.length); }
    else if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); insert(suggestions[active]!); }
    else if (e.key === "Escape") { e.preventDefault(); setDismissed(true); }
  };
  const insertBraces = () => {
    const el = ref.current;
    const pos = el?.selectionStart ?? value.length;
    const next = value.slice(0, pos) + "{{ " + value.slice(pos);
    onChange(next);
    setDismissed(false);
    requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(pos + 3, pos + 3); setCaret(pos + 3); });
  };

  const common = {
    id, ref, value, placeholder,
    role: "combobox" as const,
    "aria-autocomplete": "list" as const,
    "aria-expanded": open,
    "aria-controls": open ? listId : undefined,
    "aria-activedescendant": open ? `${listId}-${active}` : undefined,
    "aria-invalid": aria["aria-invalid"] || errors.length > 0 || undefined,
    "aria-describedby": [aria["aria-describedby"], errors.length ? errId : null].filter(Boolean).join(" ") || undefined,
    "aria-label": aria["aria-label"],
    spellCheck: false,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => { onChange(e.target.value); setCaret(e.target.selectionStart); setDismissed(false); setActive(0); },
    onKeyDown, onKeyUp: sync, onClick: sync, onFocus: sync,
    onBlur: () => setTimeout(() => setCaret(null), 120),
    className: cn(inputBase, "pr-8", multiline ? "min-h-16 py-2 leading-5 resize-y" : "h-8", (mono || /\{\{/.test(value)) && "font-mono text-[12.5px]"),
  };

  return (
    <div className="relative">
      {multiline ? <textarea rows={rows} {...common} /> : <input type="text" {...common} />}
      <button type="button" onClick={insertBraces} tabIndex={-1} aria-label="Insert expression" title="Insert expression {{ }}"
        className="absolute right-1.5 top-1.5 flex size-5 items-center justify-center rounded text-fg-subtle hover:bg-surface-2 hover:text-accent-text"><Braces className="size-3.5" /></button>
      {open && (
        <ul id={listId} role="listbox" aria-label="Expression suggestions" className="absolute left-0 right-0 top-full z-30 mt-1 max-h-60 overflow-auto rounded-lg border border-border bg-surface p-1 shadow-lg scrollbar-thin">
          {suggestions.map((s, i) => (
            <li key={s.label} id={`${listId}-${i}`} role="option" aria-selected={i === active}
              onMouseDown={(e) => { e.preventDefault(); insert(s); }} onMouseEnter={() => setActive(i)}
              className={cn("flex cursor-default items-center justify-between gap-3 rounded-md px-2 py-1.5", i === active && "bg-surface-2")}>
              <code className="truncate font-mono text-[12px] text-fg">{s.label}</code>
              <span className="shrink-0 text-2xs text-fg-subtle">{s.detail}</span>
            </li>
          ))}
        </ul>
      )}
      {errors.length > 0 && <ul id={errId} role="alert" className="mt-1 space-y-0.5 text-xs text-danger">{errors.map((e) => <li key={e} className="font-mono text-[11.5px]">{e}</li>)}</ul>}
    </div>
  );
}
