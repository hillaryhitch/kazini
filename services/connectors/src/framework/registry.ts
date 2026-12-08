import { assertCompilable } from "./validation.js";
import type { CatalogEntry, ConnectorDefinition } from "./types.js";

export function iconType(icon: string): "simple-icons" | "emoji" {
  return /^[a-z0-9]+$/.test(icon) ? "simple-icons" : "emoji";
}

export function toCatalogEntry(def: ConnectorDefinition, builtin = true): CatalogEntry {
  return {
    key: def.key,
    name: def.name,
    category: def.category,
    icon: def.icon,
    iconType: iconType(def.icon),
    description: def.description,
    builtin,
    auth: def.auth,
    actions: Object.entries(def.actions).map(([key, a]) => ({
      key,
      name: a.meta.name,
      description: a.meta.description,
      risk: a.meta.risk,
      inputSchema: a.meta.inputSchema,
      ...(a.meta.outputSchema ? { outputSchema: a.meta.outputSchema } : {}),
    })),
  };
}

export class Registry {
  private readonly byKey = new Map<string, ConnectorDefinition>();
  private catalogCache: CatalogEntry[] | undefined;

  constructor(defs: ConnectorDefinition[]) {
    for (const d of defs) this.register(d);
  }

  register(def: ConnectorDefinition): void {
    if (this.byKey.has(def.key)) throw new Error(`Duplicate connector key ${def.key}`);
    for (const [k, a] of Object.entries(def.actions)) {
      try {
        assertCompilable(a.meta.inputSchema);
      } catch (e) {
        throw new Error(`${def.key}.${k}: invalid inputSchema: ${(e as Error).message}`);
      }
    }
    this.byKey.set(def.key, def);
    this.catalogCache = undefined;
  }

  get(key: string): ConnectorDefinition | undefined {
    return this.byKey.get(key);
  }

  has(key: string): boolean {
    return this.byKey.has(key);
  }

  catalog(): CatalogEntry[] {
    this.catalogCache ??= [...this.byKey.values()].map((d) => toCatalogEntry(d)).sort((a, b) => a.key.localeCompare(b.key));
    return this.catalogCache;
  }

  stats(): { connectors: number; actions: number } {
    const c = this.catalog();
    return { connectors: c.length, actions: c.reduce((n, e) => n + e.actions.length, 0) };
  }
}
