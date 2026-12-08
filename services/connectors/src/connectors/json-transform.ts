import jsonata from "jsonata";
import { action, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";

const FORBIDDEN_PATH = new Set(["__proto__", "prototype", "constructor"]);

export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const raw of path.split(".").flatMap((p) => p.split(/\[(\d+)\]/).filter(Boolean))) {
    if (FORBIDDEN_PATH.has(raw)) return undefined;
    if (cur === null || typeof cur !== "object") return undefined;
    cur = Object.prototype.hasOwnProperty.call(cur, raw) ? (cur as Record<string, unknown>)[raw] : undefined;
  }
  return cur;
}

export default defineConnector({
  key: "json-transform",
  name: "JSON Transform",
  category: "data",
  icon: "json",
  description: "Transform JSON with JSONata expressions or simple field mappings (no code execution).",
  auth: { type: "none", fields: [] },
  actions: {
    jsonata: action<{ data?: unknown; expression: string; bindings?: Record<string, unknown> }>(
      {
        name: "JSONata expression",
        description: "Evaluate a JSONata expression against data (time- and depth-limited).",
        risk: "low",
        inputSchema: s.obj(
          { data: s.any("Input data"), expression: s.str("JSONata expression, e.g. $sum(orders.amount)", { minLength: 1, maxLength: 20000 }), bindings: s.map("Variables available as $name") },
          ["expression"],
        ),
      },
      async (_ctx, i) => {
        let expr: jsonata.Expression;
        try {
          expr = jsonata(i.expression, { timeout: 2000, stack: 300 } as never);
        } catch (e) {
          throw new ConnectorError("invalid_input", `Invalid JSONata expression: ${String((e as { message?: string }).message ?? "").slice(0, 200)}`);
        }
        const bindings = Object.fromEntries(Object.entries(i.bindings ?? {}).filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)));
        try {
          const result: unknown = await expr.evaluate(i.data ?? null, bindings);
          return { result: result === undefined ? null : result };
        } catch (e) {
          const err = e as { code?: string; message?: string };
          if (err.code === "D1012") throw new ConnectorError("timeout", "JSONata expression took too long");
          if (err.code === "D1011") throw new ConnectorError("invalid_input", "JSONata expression recursed too deeply");
          throw new ConnectorError("invalid_input", `JSONata error${err.code ? ` ${err.code}` : ""}: ${String(err.message ?? "").slice(0, 200)}`);
        }
      },
    ),
    map_fields: action<{ data: unknown; mapping: Record<string, string>; each?: boolean }>(
      {
        name: "Map fields",
        description: "Build a new object from dot paths, e.g. {name: 'user.first_name', city: 'address.city'}. With each=true, maps every element of an array.",
        risk: "low",
        inputSchema: s.obj(
          { data: s.any("Input object or array"), mapping: { type: "object", additionalProperties: { type: "string" }, minProperties: 1, maxProperties: 500 }, each: s.bool("Map each array element", { default: false }) },
          ["data", "mapping"],
        ),
      },
      async (_ctx, i) => {
        const mapOne = (src: unknown) => Object.fromEntries(Object.entries(i.mapping).filter(([k]) => !FORBIDDEN_PATH.has(k)).map(([k, p]) => [k, getPath(src, p) ?? null]));
        if (i.each) {
          if (!Array.isArray(i.data)) throw new ConnectorError("invalid_input", "data must be an array when each=true");
          return { result: i.data.map(mapOne) };
        }
        return { result: mapOne(i.data) };
      },
    ),
  },
});
