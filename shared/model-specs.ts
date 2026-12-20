/**
 * 前后端共享的零依赖模型规格纯函数：
 * 嵌入模型命名特征识别、主流模型家族启发式规格推断与默认对话规格基线。
 * 后端在其之上再叠加 `@earendil-works/pi-ai` 静态模型目录精确匹配层。
 */
import type { ModelRole } from "./types.ts";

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

/** 候选模型的推荐角色：命中嵌入命名特征即预分流为向量嵌入模型。 */
export function recommendModelRole(modelId: string): ModelRole {
  return looksLikeEmbeddingModel(modelId) ? "embedding" : "chat";
}

// ---------------------------------------------------------------------------
// 主流模型家族启发式规格推断
// ---------------------------------------------------------------------------

/** 剥离聚合网关的厂商命名空间前缀（`vendor/model`）与冒号标签（`model:tag`）。 */
export function stripGatewayPrefix(modelId: string): string {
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

/** 按主流模型家族前缀推断对话规格；完全未命中时回退默认基线。 */
export function inferFamilyChatSpec(modelId: string): ChatModelSpec {
  const stripped = stripGatewayPrefix(modelId).toLowerCase();
  for (const [pattern, spec] of FAMILY_RULES) {
    if (pattern.test(stripped)) return { ...spec };
  }
  return { ...DEFAULT_CHAT_SPEC };
}
