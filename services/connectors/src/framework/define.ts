import { ConnectorError } from "./errors.js";
import type { ActionContext, ActionDefinition, ActionMeta, ConnectorDefinition, Credential } from "./types.js";

/** Define a connector. Validates keys at definition time so mistakes fail fast at startup. */
export function defineConnector<T extends ConnectorDefinition>(def: T): T {
  if (!/^[a-z0-9][a-z0-9-]{1,60}$/.test(def.key)) throw new Error(`Invalid connector key: ${def.key}`);
  for (const [k, a] of Object.entries(def.actions)) {
    if (!/^[a-z0-9][a-z0-9_]{0,80}$/.test(k)) throw new Error(`Invalid action key ${def.key}.${k}`);
    if (a.meta.inputSchema.type !== "object") throw new Error(`${def.key}.${k}: inputSchema must be an object schema`);
  }
  return def;
}

/** Typed helper for a single action. */
export function action<I = Record<string, unknown>>(meta: ActionMeta, run: (ctx: ActionContext, input: I) => Promise<unknown>): ActionDefinition<I> {
  return { meta, run };
}

/** Read a credential field, accepting aliases. Throws a safe error naming the field only. */
export function credField(ctx: ActionContext, ...keys: string[]): string {
  const v = credOptional(ctx, ...keys);
  if (!v) throw new ConnectorError("credential_missing", `Credential field "${keys[0]}" is required`);
  return v;
}

export function credOptional(ctx: ActionContext, ...keys: string[]): string | undefined {
  const data = ctx.credential?.data ?? {};
  for (const k of keys) {
    const v = data[k];
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return undefined;
}

/** Access token for bearer/oauth2 credentials. */
export function bearerToken(ctx: ActionContext): string {
  return credField(ctx, ctx.credential?.type === "oauth2" ? "accessToken" : "token", "token", "accessToken", "apiKey");
}

export function credentialSecrets(c: Credential | undefined): string[] {
  if (!c) return [];
  return Object.values(c.data).filter((v) => typeof v === "string" && v.length >= 6);
}

/** JSON-schema shorthands to keep connector files readable. */
export const s = {
  str: (description?: string, extra: Record<string, unknown> = {}) => ({ type: "string", ...(description ? { description } : {}), ...extra }),
  int: (description?: string, extra: Record<string, unknown> = {}) => ({ type: "integer", ...(description ? { description } : {}), ...extra }),
  num: (description?: string, extra: Record<string, unknown> = {}) => ({ type: "number", ...(description ? { description } : {}), ...extra }),
  bool: (description?: string, extra: Record<string, unknown> = {}) => ({ type: "boolean", ...(description ? { description } : {}), ...extra }),
  arr: (items: Record<string, unknown>, description?: string, extra: Record<string, unknown> = {}) => ({
    type: "array",
    items,
    ...(description ? { description } : {}),
    ...extra,
  }),
  obj: (properties: Record<string, unknown>, required: string[] = [], extra: Record<string, unknown> = {}) => ({
    type: "object",
    properties,
    required,
    additionalProperties: false,
    ...extra,
  }),
  any: (description?: string) => ({ ...(description ? { description } : {}) }),
  map: (description?: string) => ({ type: "object", additionalProperties: true, ...(description ? { description } : {}) }),
};
