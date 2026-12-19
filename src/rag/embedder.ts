import type { AppDatabase } from "../db/database.ts";

/** ensureDefaultProvider() 自动创建的占位渠道地址（未配置任何密钥时）。 */
const PLACEHOLDER_BASE_URL = "https://api.openai.com/v1";

export interface EmbeddingEndpoint {
  /** 已规范化的嵌入基础地址（保证含 `/v1`）。 */
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 仍处于未配置的初始空占位无密钥状态。 */
  placeholder: boolean;
}

/** 统一嵌入路径规范化：非特例厂商域名且末尾未含 `/v1` 时自动补齐 `/v1`。 */
export function normalizeEmbeddingBaseUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, "");
  if (!trimmed) return trimmed;
  if (
    trimmed.endsWith("/v1") ||
    trimmed.includes("/v1/") ||
    trimmed.includes("anthropic") ||
    trimmed.includes("googleapis")
  ) {
    return trimmed;
  }
  return `${trimmed}/v1`;
}

/**
 * 统一嵌入端点解析：执行器与连通性测试共用。
 * 只要指派的模型渠道持有非空占位记录的有效地址，即采用该渠道自身的地址与密钥；
 * 自定义免密渠道（本地 Ollama / 内网推理服务）必须使用空密钥，不得回退套用全局遗留密钥。
 */
export function resolveEmbeddingEndpoint(
  db: AppDatabase,
  overrides: {
    providerId?: string;
    baseUrl?: string;
    apiKey?: string;
    model?: string;
  } = {},
): EmbeddingEndpoint {
  const eff = db.getEffectiveSettings();
  let baseUrl = overrides.baseUrl?.trim() || eff.embedding_base_url;
  let apiKey = overrides.apiKey !== undefined ? overrides.apiKey : eff.embedding_api_key;
  const model = overrides.model?.trim() || eff.embedding_model;

  const providerId = overrides.providerId?.trim() || eff.embedding_provider;
  if (providerId) {
    const match = db.listProviders(true).find((p) => p.id === providerId);
    const providerUrl = match?.baseUrl?.trim() ?? "";
    const providerKey = match?.apiKey?.trim() ?? "";
    const isPlaceholderProvider =
      !providerKey && providerUrl.replace(/\/+$/, "") === PLACEHOLDER_BASE_URL;
    if (providerUrl && !isPlaceholderProvider) {
      baseUrl = providerUrl;
      apiKey = providerKey;
    }
  }

  baseUrl = normalizeEmbeddingBaseUrl(baseUrl);
  return {
    baseUrl,
    apiKey,
    model,
    placeholder: !apiKey && baseUrl.replace(/\/+$/, "") === PLACEHOLDER_BASE_URL,
  };
}

export interface EmbedOutcome {
  vectors: Float32Array[];
  /** 远程嵌入不可用、已降级时的原因；正常路径为 undefined。 */
  degradedReason?: string;
}

export interface Embedder {
  embed(texts: string[]): Promise<EmbedOutcome>;
}

export function float32ToBlob(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
}

export function blobToFloat32(blob: Uint8Array | Buffer): Float32Array {
  const aligned = new Uint8Array(blob.byteLength);
  aligned.set(blob);
  return new Float32Array(aligned.buffer);
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  // 维度必须严格一致：不同模型的向量截断相减只会得到无意义的噪声分数。
  if (a.length !== b.length) {
    throw new Error(`Vector dimension mismatch: ${a.length} vs ${b.length}`);
  }
  const len = a.length;
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

/**
 * Deterministic feature-hashing embedder for local/offline fallback & unit tests.
 * Produces L2-normalized 256-d Float32Array vectors based on character & word n-grams.
 */
export function computeDeterministicEmbedding(text: string, dims = 256): Float32Array {
  const vec = new Float32Array(dims);
  const normalized = text.toLowerCase().trim();
  if (!normalized) return vec;

  // Hash character unigrams, bigrams, and trigrams
  for (let i = 0; i < normalized.length; i++) {
    for (let n = 1; n <= 3 && i + n <= normalized.length; n++) {
      const gram = normalized.slice(i, i + n);
      let h = 2166136261;
      for (let j = 0; j < gram.length; j++) {
        h ^= gram.charCodeAt(j);
        h = Math.imul(h, 16777619);
      }
      const idx = Math.abs(h) % dims;
      const sign = (h & 1) === 0 ? 1 : -1;
      vec[idx] += sign * (n === 1 ? 0.5 : 1.0);
    }
  }

  let norm = 0;
  for (let i = 0; i < dims; i++) {
    norm += vec[i] * vec[i];
  }
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < dims; i++) {
      vec[i] /= norm;
    }
  }
  return vec;
}

export class HybridEmbedder implements Embedder {
  private readonly db: AppDatabase;
  private readonly forceLocal: boolean;

  constructor(db: AppDatabase, options?: { forceLocal?: boolean }) {
    this.db = db;
    this.forceLocal = Boolean(options?.forceLocal);
  }

  async embed(texts: string[]): Promise<EmbedOutcome> {
    if (texts.length === 0) return { vectors: [] };
    const endpoint = resolveEmbeddingEndpoint(this.db);

    // 仅强制离线、强制 Mock 或仍未配置的初始空占位无密钥状态才短路为本地哈希向量；
    // 本地回环（如免密 Ollama）与内网免密端点一律发起真实向量化请求。
    const useMock =
      this.forceLocal ||
      process.env.USE_MOCK === "true" ||
      endpoint.apiKey === "mock" ||
      endpoint.placeholder;

    if (useMock) {
      return {
        vectors: texts.map((t) => computeDeterministicEmbedding(t)),
        degradedReason: this.forceLocal
          ? "本地哈希嵌入模式（forceLocal）"
          : "未配置嵌入 API Key，使用本地哈希向量",
      };
    }

    try {
      const resp = await fetch(`${endpoint.baseUrl}/embeddings`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(endpoint.apiKey ? { Authorization: `Bearer ${endpoint.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: endpoint.model,
          input: texts,
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!resp.ok) {
        throw new Error(`Embedding HTTP ${resp.status}`);
      }
      const data = (await resp.json()) as { data?: Array<{ embedding: number[] }> };
      if (Array.isArray(data?.data) && data.data.length === texts.length) {
        return { vectors: data.data.map((d) => new Float32Array(d.embedding)) };
      }
      throw new Error("Embedding response shape mismatch");
    } catch (err) {
      // 远程不可用时不再伪装成正常向量：调用方据此退化为纯 BM25 检索。
      return {
        vectors: texts.map((t) => computeDeterministicEmbedding(t)),
        degradedReason: `嵌入服务不可用(${err instanceof Error ? err.message : String(err)})，已退化为本地哈希向量`,
      };
    }
  }
}
