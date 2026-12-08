/** Embeddings via LiteLLM (/v1/embeddings) or, in fake/offline mode, the shared deterministic embedding. */
import { fakeEmbedding } from "@kazini/shared";
import type { AppConfig } from "../config.js";
import { AppError } from "./errors.js";

export interface Embedder {
  readonly mode: "litellm" | "fake";
  embed(texts: string[]): Promise<number[][]>;
}

export class FakeEmbedder implements Embedder {
  readonly mode = "fake" as const;
  constructor(private readonly dim = 1024) {}
  async embed(texts: string[]) { return texts.map((t) => fakeEmbedding(t, this.dim)); }
}

export class LiteLlmEmbedder implements Embedder {
  readonly mode = "litellm" as const;
  constructor(private readonly baseUrl: string, private readonly apiKey: string | undefined, private readonly model: string, private readonly dim = 1024) {}
  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const base = this.baseUrl.replace(/\/+$/, "");
    const url = /\/v1$/.test(base) ? `${base}/embeddings` : `${base}/v1/embeddings`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}) },
        body: JSON.stringify({ model: this.model, input: texts, dimensions: this.dim }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new AppError(503, "embeddings_unavailable", "Embedding service is unavailable");
    }
    if (!res.ok) throw new AppError(503, "embeddings_unavailable", `Embedding request failed (${res.status})`);
    const body = (await res.json()) as { data?: Array<{ index: number; embedding: number[] }> };
    const data = [...(body.data ?? [])].sort((a, b) => a.index - b.index).map((d) => d.embedding);
    if (data.length !== texts.length || data.some((v) => !Array.isArray(v) || v.length !== this.dim)) {
      throw new AppError(502, "embeddings_invalid", "Embedding service returned unexpected vectors");
    }
    return data;
  }
}

export function createEmbedder(c: AppConfig): Embedder {
  return c.realEmbeddings && c.LITELLM_BASE_URL
    ? new LiteLlmEmbedder(c.LITELLM_BASE_URL, c.LITELLM_API_KEY, c.LITELLM_EMBEDDING_MODEL, c.MEMORY_EMBED_DIM)
    : new FakeEmbedder(c.MEMORY_EMBED_DIM);
}

export const toVectorLiteral = (v: number[]) => `[${v.map((x) => (Number.isFinite(x) ? x : 0)).join(",")}]`;
