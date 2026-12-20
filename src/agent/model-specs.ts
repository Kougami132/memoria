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
import {
  MIN_CONTEXT_WINDOW,
  MIN_MAX_TOKENS,
  inferFamilyChatSpec,
  looksLikeEmbeddingModel,
  stripGatewayPrefix,
  type ChatModelSpec,
} from "../../shared/model-specs.ts";

export {
  DEFAULT_CHAT_SPEC,
  MIN_CONTEXT_WINDOW,
  MIN_MAX_TOKENS,
  inferFamilyChatSpec,
  looksLikeEmbeddingModel,
  recommendModelRole,
  type ChatModelSpec,
} from "../../shared/model-specs.ts";

// ---------------------------------------------------------------------------
// 内置静态对话模型目录（后端独有的一层精确匹配）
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

function lookupCatalog(keys: string[]): ChatModelSpec | undefined {
  const index = getCatalogIndex();
  for (const key of keys) {
    const hit = index.get(key) ?? index.get(key.replace(/\./g, "-"));
    if (hit) return { ...hit };
  }
  return undefined;
}

/** 分层推断文本生成模型的初始规格：内置静态目录 → 共享主流家族规则 → 默认基线。 */
export function inferChatModelSpec(modelId: string): ChatModelSpec {
  const raw = modelId.trim().toLowerCase();
  const stripped = stripGatewayPrefix(modelId).toLowerCase();
  const keys = raw === stripped ? [stripped] : [raw, stripped];
  return lookupCatalog(keys) ?? inferFamilyChatSpec(modelId);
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
