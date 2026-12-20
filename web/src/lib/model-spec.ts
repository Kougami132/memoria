import type { FetchedModelInfo, ModelConfigItem, ModelRole } from '@/api'
import { inferFamilyChatSpec } from '../../../shared/model-specs.ts'

export {
  DEFAULT_CHAT_SPEC,
  inferFamilyChatSpec,
  looksLikeEmbeddingModel,
  recommendModelRole,
} from '../../../shared/model-specs.ts'
export type { ChatModelSpec } from '../../../shared/model-specs.ts'

/** 上下文窗口常用快捷档位。 */
export const CONTEXT_WINDOW_PRESETS = [
  { label: '32K', value: 32768 },
  { label: '64K', value: 65536 },
  { label: '128K', value: 128000 },
  { label: '200K', value: 200000 },
  { label: '1M', value: 1000000 },
] as const

/** 最大输出 Token 常用快捷档位。 */
export const MAX_TOKENS_PRESETS = [
  { label: '4K', value: 4096 },
  { label: '8K', value: 8192 },
  { label: '16K', value: 16384 },
  { label: '32K', value: 32768 },
  { label: '64K', value: 65536 },
] as const

/** 人类可读的紧凑上下文窗口标签（如 `32K` / `128K` / `1M`）。 */
export function formatContextWindow(tokens?: number): string {
  if (!tokens || tokens <= 0) return ''
  if (tokens >= 1000000) {
    const decimal = tokens / 1000000
    if (Math.abs(decimal - Math.round(decimal)) < 0.06) return `${Math.round(decimal)}M`
    const binary = tokens / 1048576
    if (Number.isInteger(binary)) return `${binary}M`
    return `${Math.round(decimal * 10) / 10}M`
  }
  const decimalK = tokens / 1000
  if (Math.abs(decimalK - Math.round(decimalK)) < 0.06) return `${Math.round(decimalK)}K`
  const binaryK = tokens / 1024
  if (Number.isInteger(binaryK)) return `${binaryK}K`
  return `${Math.round(decimalK)}K`
}

/** 模型条目的角色：缺省视为文本生成模型。 */
export function modelRole(item: ModelConfigItem): ModelRole {
  return item.role === 'embedding' ? 'embedding' : 'chat'
}

/** 构造文本生成模型条目：优先采用远端拉取的推荐规格，否则按模型家族推断，最后回退默认基线。 */
export function toChatModelItem(
  id: string,
  meta?: Partial<FetchedModelInfo> & Partial<ModelConfigItem>,
): ModelConfigItem {
  const inferred = inferFamilyChatSpec(id)
  const contextWindow = meta?.contextWindow ?? inferred.contextWindow
  const maxTokens = meta?.maxTokens ?? inferred.maxTokens
  return {
    id,
    name: id,
    role: 'chat',
    contextWindow,
    maxTokens: Math.min(maxTokens, contextWindow),
    reasoning: meta?.reasoning ?? inferred.reasoning,
  }
}

/** 构造向量嵌入模型条目：不承载任何对话专用容量与思考字段。 */
export function toEmbeddingModelItem(id: string): ModelConfigItem {
  return { id, name: id, role: 'embedding' }
}
