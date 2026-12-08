"use client";
import { Field } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/misc";
import { ExpressionField } from "@/components/kz/expression-field";

interface JsonSchemaProp { type?: string; description?: string; enum?: string[]; format?: string; default?: unknown; title?: string }
interface JsonSchemaObject { type?: string; properties?: Record<string, JsonSchemaProp>; required?: string[] }

const label = (k: string) => k.replace(/([A-Z])/g, " $1").replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

/** Generates input controls for a connector action's JSON schema. Every text-like field accepts {{ expressions }}. */
export function SchemaForm({ schema, value, onChange, nodeNames }: { schema: JsonSchemaObject; value: Record<string, unknown>; onChange: (v: Record<string, unknown>) => void; nodeNames: string[] }) {
  const props = Object.entries(schema.properties ?? {});
  if (!props.length) return <p className="text-sm text-fg-subtle">This action takes no input.</p>;
  const set = (k: string, v: unknown) => onChange({ ...value, [k]: v });
  return (
    <div className="space-y-4">
      {props.map(([k, p]) => {
        const required = schema.required?.includes(k);
        const v = value[k];
        const help = [p.description, p.default !== undefined ? `Default: ${JSON.stringify(p.default)}` : null].filter(Boolean).join(". ") || undefined;
        if (p.enum) return (
          <Field key={k} label={<>{p.title ?? label(k)}{required && <span className="text-danger"> *</span>}</>} help={help}>
            <Select value={typeof v === "string" ? v : undefined} onValueChange={(x) => set(k, x)} options={p.enum.map((e) => ({ value: e, label: e }))} placeholder={p.default ? String(p.default) : "Select…"} />
          </Field>
        );
        if (p.type === "boolean") return (
          <div key={k} className="flex items-center justify-between gap-3">
            <div><p className="text-sm font-medium text-fg">{p.title ?? label(k)}</p>{help && <p className="text-xs text-fg-subtle">{help}</p>}</div>
            <Switch checked={v === true} onCheckedChange={(x) => set(k, x)} aria-label={p.title ?? label(k)} />
          </div>
        );
        const isJson = p.type === "object" || p.type === "array";
        const str = typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v, null, 2);
        return (
          <Field key={k} label={<>{p.title ?? label(k)}{required && <span className="text-danger"> *</span>}<span className="ml-1.5 text-2xs font-normal text-fg-subtle">{p.format ?? p.type}</span></>} help={help}>
            <ExpressionField value={str} multiline={isJson || k === "body" || k === "text" || k === "description" || k === "message" || k === "sql"} mono={isJson || k === "sql"} nodeNames={nodeNames}
              placeholder={isJson ? (p.type === "array" ? "[ … ] or {{ $json.items }}" : "{ … } or {{ $json }}") : p.type === "number" || p.type === "integer" ? "42 or {{ $json.amount }}" : undefined}
              onChange={(x) => {
                if (isJson) { try { set(k, JSON.parse(x)); return; } catch { /* keep as text/expression */ } }
                if ((p.type === "number" || p.type === "integer") && x.trim() !== "" && !Number.isNaN(Number(x))) { set(k, Number(x)); return; }
                set(k, x);
              }} />
          </Field>
        );
      })}
    </div>
  );
}
