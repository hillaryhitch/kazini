import { createHash } from "node:crypto";
import { Ajv, type ValidateFunction, type ErrorObject } from "ajv";
import addFormatsMod from "ajv-formats";
import { ConnectorError } from "./errors.js";
import type { JsonSchema } from "./types.js";

// ajv-formats is CJS; normalise the default export.
const addFormats = ((addFormatsMod as unknown as { default?: unknown }).default ?? addFormatsMod) as (a: Ajv) => Ajv;

function makeAjv(): Ajv {
  const ajv = new Ajv({ allErrors: true, strict: false, logger: false, useDefaults: true, coerceTypes: false, validateFormats: true });
  addFormats(ajv);
  return ajv;
}

/** Built-in schemas: compiled once, keyed by identity. */
const builtinAjv = makeAjv();
const builtinCache = new WeakMap<object, ValidateFunction>();

/** Custom (per-request) schemas: bounded LRU keyed by content hash, evicted schemas removed from ajv. */
const customAjv = makeAjv();
const customCache = new Map<string, ValidateFunction>();
const CUSTOM_MAX = 300;

function formatErrors(errors: ErrorObject[] | null | undefined): string {
  if (!errors?.length) return "invalid input";
  return errors
    .slice(0, 5)
    .map((e) => {
      const path = e.instancePath || "(root)";
      if (e.keyword === "additionalProperties") return `${path}: unknown property "${String((e.params as { additionalProperty?: string }).additionalProperty)}"`;
      if (e.keyword === "required") return `${path}: missing required property "${String((e.params as { missingProperty?: string }).missingProperty)}"`;
      return `${path} ${e.message ?? "is invalid"}`;
    })
    .join("; ");
}

function compileBuiltin(schema: JsonSchema): ValidateFunction {
  let v = builtinCache.get(schema);
  if (!v) {
    v = builtinAjv.compile(schema);
    builtinCache.set(schema, v);
  }
  return v;
}

function compileCustom(schema: JsonSchema): ValidateFunction {
  const key = createHash("sha256").update(JSON.stringify(schema)).digest("hex");
  let v = customCache.get(key);
  if (v) {
    customCache.delete(key);
    customCache.set(key, v);
    return v;
  }
  try {
    v = customAjv.compile(schema);
  } catch (e) {
    throw new ConnectorError("invalid_request", `Connector manifest has an invalid inputSchema: ${(e as Error).message.slice(0, 200)}`);
  }
  customCache.set(key, v);
  if (customCache.size > CUSTOM_MAX) {
    const oldest = customCache.keys().next().value as string;
    const fn = customCache.get(oldest);
    customCache.delete(oldest);
    if (fn?.schema && typeof fn.schema === "object") customAjv.removeSchema(fn.schema as object);
  }
  return v;
}

/** Validate (and apply defaults to a deep copy of) action input. */
export function validateInput(schema: JsonSchema, input: unknown, opts: { custom?: boolean } = {}): Record<string, unknown> {
  const copy = structuredClone(input ?? {}) as Record<string, unknown>;
  const validate = opts.custom ? compileCustom(schema) : compileBuiltin(schema);
  if (!validate(copy)) throw new ConnectorError("invalid_input", `Invalid input: ${formatErrors(validate.errors)}`);
  return copy;
}

/** Compile-check a schema (used at startup for built-ins and by the generator). */
export function assertCompilable(schema: JsonSchema): void {
  makeAjv().compile(schema);
}
