import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { DEEPSEEK_MODELS } from "@earendil-works/pi-ai/providers/deepseek.models";
import { GOOGLE_MODELS } from "@earendil-works/pi-ai/providers/google.models";
import { META_MODELS } from "@earendil-works/pi-ai/providers/meta.models";
import { MINIMAX_MODELS } from "@earendil-works/pi-ai/providers/minimax.models";
import { MISTRAL_MODELS } from "@earendil-works/pi-ai/providers/mistral.models";
import { MOONSHOTAI_MODELS } from "@earendil-works/pi-ai/providers/moonshotai.models";
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models";
import { QWEN_TOKEN_PLAN_MODELS } from "@earendil-works/pi-ai/providers/qwen-token-plan.models";
import { XAI_MODELS } from "@earendil-works/pi-ai/providers/xai.models";
import { XIAOMI_MODELS } from "@earendil-works/pi-ai/providers/xiaomi.models";
import { ZAI_MODELS } from "@earendil-works/pi-ai/providers/zai.models";
import type { ModelConfigItem, ModelRole } from "../../shared/types.ts";

/** 文本生成模型的生效规格。 */
export interface ChatModelSpec {
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
}

export const MIN_CONTEXT_WINDOW = 1024;
export const MIN_MAX_TOKENS = 256;

/** 未知自定义文本生成模型的默认基线：128K 上下文、16K 最大输出、开启思考。 */
export const DEFAULT_CHAT_SPEC: ChatModelSpec = {
  contextWindow: 128000,
  maxTokens: 16384,
  reasoning: true,
};

// ---------------------------------------------------------------------------
// 向量嵌入模型命名特征识别
// ---------------------------------------------------------------------------

/** 主流向量嵌入模型特征词（大小写不敏感）。 */
const EMBEDDING_MARKERS = [
  "embed",
  "bge-",
  "bge/",
  "e5-",
  "e5_",
  "gte-",
  "gte_",
  "m3e",
  "jina-embeddings",
  "text-similarity",
  "voyage-",
  "nomic-embed",
  "arctic-embed",
];

/** 明确的对话 / 重排模型词根：命中者绝不判为嵌入模型。 */
const NON_EMBEDDING_PATTERNS = [/rerank/, /(^|[-_/.\s])chat([-_/.\s]|$)/];

/** 按模型标识的命名特征判断是否为向量嵌入模型。 */
export function looksLikeEmbeddingModel(modelId: string): boolean {
  const id = modelId.trim().toLowerCase();
  if (!id) return false;
  if (NON_EMBEDDING_PATTERNS.some((re) => re.test(id))) return false;
  return EMBEDDING_MARKERS.some((marker) => id.includes(marker));
}

// ---------------------------------------------------------------------------
// 文本生成模型分层规格推断
// ---------------------------------------------------------------------------

type CatalogEntry = { id?: string; contextWindow?: number; maxTokens?: number; reasoning?: boolean };

/** 内置静态对话模型目录（按主流厂商优先级排列，同名模型以先出现者为准）。 */
const CATALOG_SOURCES: ReadonlyArray<Record<string, unknown>> = [
  ANTHROPIC_MODELS,
  OPENAI_MODELS,
  GOOGLE_MODELS,
  DEEPSEEK_MODELS,
  MOONSHOTAI_MODELS,
  MINIMAX_MODELS,
  ZAI_MODELS,
  META_MODELS,
  MISTRAL_MODELS,
  XAI_MODELS,
  XIAOMI_MODELS,
  QWEN_TOKEN_PLAN_MODELS,
].map((source) => source as unknown as Record<string, unknown>);

let catalogIndex: Map<string, ChatModelSpec> | undefined;

function getCatalogIndex(): Map<string, ChatModelSpec> {
  if (catalogIndex) return catalogIndex;
  const index = new Map<string, ChatModelSpec>();
  for (const source of CATALOG_SOURCES) {
    for (const entry of Object.values(source) as CatalogEntry[]) {
      if (!entry || typeof entry.id !== "string") continue;
      const contextWindow = Number(entry.contextWindow);
      const maxTokens = Number(entry.maxTokens);
      if (!Number.isFinite(contextWindow) || contextWindow < MIN_CONTEXT_WINDOW) continue;
      if (!Number.isFinite(maxTokens) || maxTokens < MIN_MAX_TOKENS) continue;
      const key = entry.id.toLowerCase();
      if (index.has(key)) continue;
      index.set(key, {
        contextWindow,
        maxTokens,
        reasoning: entry.reasoning !== false,
      });
    }
  }
  catalogIndex = index;
  return index;
}

/** 剥离聚合网关的厂商命名空间前缀（`vendor/model`）与冒号标签（`model:tag`）。 */
function stripGatewayPrefix(modelId: string): string {
  let value = modelId.trim();
  const slash = value.lastIndexOf("/");
  if (slash >= 0) value = value.slice(slash + 1);
  const colon = value.indexOf(":");
  if (colon > 0) value = value.slice(0, colon);
  return value;
}

/** 主流模型家族前缀规则（未命中内置静态目录时的第二层预设）。 */
const FAMILY_RULES: ReadonlyArray<[RegExp, ChatModelSpec]> = [
  [/^claude-/, { contextWindow: 200000, maxTokens: 64000, reasoning: true }],
  [/^gemini-/, { contextWindow: 1048576, maxTokens: 65536, reasoning: true }],
  [/^gemma-/, { contextWindow: 262144, maxTokens: 32768, reasoning: true }],
  [/^o\d/, { contextWindow: 200000, maxTokens: 100000, reasoning: true }],
  [/^gpt-5/, { contextWindow: 400000, maxTokens: 128000, reasoning: true }],
  [/^gpt-4\.1/, { contextWindow: 1047576, maxTokens: 32768, reasoning: false }],
  [/^gpt-4o/, { contextWindow: 128000, maxTokens: 16384, reasoning: false }],
  [/^gpt-4/, { contextWindow: 128000, maxTokens: 8192, reasoning: false }],
  [/^gpt-3\.5/, { contextWindow: 16385, maxTokens: 4096, reasoning: false }],
  [/^deepseek-(r1|reasoner)/, { contextWindow: 65536, maxTokens: 16384, reasoning: true }],
  [/^deepseek-(chat|v3)/, { contextWindow: 65536, maxTokens: 8192, reasoning: false }],
  [/^deepseek/, { contextWindow: 128000, maxTokens: 16384, reasoning: true }],
  [/^qwq/, { contextWindow: 128000, maxTokens: 16384, reasoning: true }],
  [/^qwen3/, { contextWindow: 128000, maxTokens: 32768, reasoning: true }],
  [/^qwen/, { contextWindow: 131072, maxTokens: 8192, reasoning: false }],
  [/^glm-5/, { contextWindow: 200000, maxTokens: 131072, reasoning: true }],
  [/^glm-4\.[5-9]/, { contextWindow: 128000, maxTokens: 16384, reasoning: true }],
  [/^glm/, { contextWindow: 128000, maxTokens: 8192, reasoning: false }],
  [/^(kimi|moonshot)/, { contextWindow: 262144, maxTokens: 131072, reasoning: true }],
  [/^(minimax|abab)/, { contextWindow: 204800, maxTokens: 131072, reasoning: true }],
];

function lookupCatalog(keys: string[]): ChatModelSpec | undefined {
  const index = getCatalogIndex();
  for (const key of keys) {
    const hit = index.get(key) ?? index.get(key.replace(/\./g, "-"));
    if (hit) return { ...hit };
  }
  return undefined;
}

/** 分层推断文本生成模型的初始规格：内置静态目录 → 主流家族规则 → 默认基线。 */
export function inferChatModelSpec(modelId: string): ChatModelSpec {
  const raw = modelId.trim().toLowerCase();
  const stripped = stripGatewayPrefix(modelId).toLowerCase();
  const keys = raw === stripped ? [stripped] : [raw, stripped];
  const fromCatalog = lookupCatalog(keys);
  if (fromCatalog) return fromCatalog;
  for (const [pattern, spec] of FAMILY_RULES) {
    if (pattern.test(stripped)) return { ...spec };
  }
  return { ...DEFAULT_CHAT_SPEC };
}

/** 远端拉取候选模型的推荐角色：命中嵌入命名特征即预分流为向量嵌入模型。 */
export function recommendModelRole(modelId: string): ModelRole {
  return looksLikeEmbeddingModel(modelId) ? "embedding" : "chat";
}

// ---------------------------------------------------------------------------
// 模型条目归一化与参数保护
// ---------------------------------------------------------------------------

export interface ModelNormalizationContext {
  providerId: string;
  /** 当前生效的全局向量嵌入模型标识。 */
  embeddingModel: string;
  /** 当前生效的向量嵌入渠道。 */
  embeddingProvider: string;
  /** 全局设置中是否显式分离了向量嵌入渠道。 */
  embeddingProviderExplicit: boolean;
}

function explicitRole(raw: unknown): ModelRole | undefined {
  return raw === "chat" || raw === "embedding" ? raw : undefined;
}

function positiveIntOrUndefined(value: unknown, min: number): number | undefined {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(num) || num < min) return undefined;
  return num;
}

/** 补齐缺省规格、校验正整数范围，并剥离向量嵌入模型的对话专用字段。 */
export function normalizeProviderModels(
  rawModels: unknown,
  ctx: ModelNormalizationContext,
  previous?: ModelConfigItem[],
): ModelConfigItem[] {
  if (!Array.isArray(rawModels)) return [];
  const previousById = new Map<string, ModelConfigItem>();
  for (const item of previous ?? []) {
    if (item?.id) previousById.set(item.id, item);
  }

  const out: ModelConfigItem[] = [];
  const seen = new Set<string>();
  for (const raw of rawModels as Array<Record<string, unknown>>) {
    if (!raw || typeof raw !== "object") continue;
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id;
    const role = explicitRole(raw.role) ?? inferLegacyRole(id, ctx);

    if (role === "embedding") {
      // 向量嵌入模型不承载任何对话专用的窗口、最大输出与思考字段。
      out.push({ id, name, role });
      continue;
    }

    const previousItem = previousById.get(id);
    const inherit = previousItem?.role === "chat" ? previousItem : undefined;
    const inferred = inferChatModelSpec(id);
    const contextWindow =
      positiveIntOrUndefined(raw.contextWindow, MIN_CONTEXT_WINDOW) ??
      positiveIntOrUndefined(inherit?.contextWindow, MIN_CONTEXT_WINDOW) ??
      inferred.contextWindow;
    const requestedMaxTokens =
      positiveIntOrUndefined(raw.maxTokens, MIN_MAX_TOKENS) ??
      positiveIntOrUndefined(inherit?.maxTokens, MIN_MAX_TOKENS) ??
      inferred.maxTokens;
    const reasoning =
      typeof raw.reasoning === "boolean"
        ? raw.reasoning
        : typeof inherit?.reasoning === "boolean"
          ? inherit.reasoning
          : inferred.reasoning;

    out.push({
      id,
      name,
      role: "chat",
      reasoning,
      contextWindow,
      maxTokens: Math.min(requestedMaxTokens, contextWindow),
    });
  }
  return out;
}

/**
 * 历史未带角色字段的条目按确定性优先级归一化：
 * 命中当前生效全局嵌入模型（且该渠道为生效嵌入渠道或尚未分离嵌入渠道）→ 嵌入命名特征 → 文本生成。
 */
function inferLegacyRole(modelId: string, ctx: ModelNormalizationContext): ModelRole {
  const isEffectiveEmbeddingModel = modelId === ctx.embeddingModel;
  const providerOwnsEmbedding =
    ctx.providerId === ctx.embeddingProvider || !ctx.embeddingProviderExplicit;
  if (isEffectiveEmbeddingModel && providerOwnsEmbedding) return "embedding";
  if (looksLikeEmbeddingModel(modelId)) return "embedding";
  return "chat";
}
