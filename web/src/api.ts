const BASE = '/api'

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(`${BASE}${path}`, init)
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`)
  if (r.status === 204) return undefined as T
  return (await r.json()) as T
}

const json = (body: unknown) => ({
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

import {
  entryMessageId,
  submissionMessageId,
  type AvailableModelOption,
  type FetchedModelInfo,
  type ModelProviderConfig,
  type ThinkingLevel,
} from '../../shared/types.ts'
import { contentText } from '../../shared/content-text.ts'
import type { ContextUsage } from '../../shared/context-usage.ts'

export type {
  ThinkingLevel,
  ProviderProtocol,
  ModelRole,
  ModelConfigItem,
  ModelProviderConfig,
  AvailableModelOption,
  FetchedModelInfo,
} from '../../shared/types.ts'

/**
 * 待审批判定的唯一来源：流式审批事件、轮询 Span 详情与过程卡轮次状态共用同一规则。
 * 审批详情缺失 `status` 时同样视为待审批（已登记审批单但尚未落裁决）。
 */
export function isPendingApprovalDetails(details: unknown): boolean {
  const approval = details as { approval_id?: unknown; status?: unknown } | null | undefined
  if (!approval?.approval_id) return false
  return !approval.status || approval.status === 'pending_approval'
}

export type HostSecurityMode = 'read_only' | 'ask_confirmation' | 'unrestricted'

/** 主机安全画像：主机不可突破的最高权限上限（Ceiling），三档阶梯。 */
export type HostSecurityProfile = 'observe_only' | 'guarded' | 'autonomous'

/** 安全画像序关系，数值越大权限越高。 */
export const PROFILE_RANK: Record<HostSecurityProfile, number> = {
  observe_only: 0,
  guarded: 1,
  autonomous: 2,
}

/** 指令风险等级（三级语义分类）。 */
export type OperationRiskTier = 'observe' | 'mutate' | 'forbidden'

/** 策略裁决结果。 */
export type PolicyVerdict = 'allow' | 'ask' | 'deny'

/** 主机操作来源通道标识（历史 `openai_api` 审计行仅在读取层兜底展示）。 */
export type HostChannelKey = 'web' | 'qq_private' | 'mcp'

/** 外部接入凭证的主机可见范围模式：`subset` 仅限显式勾选子集，`all` 动态跟随全部受控主机。 */
export type McpCredentialScopeMode = 'subset' | 'all'

/** 外部接入凭证公开视图：绝不包含明文令牌或令牌哈希。 */
export interface McpCredentialPublicView {
  id: string
  name: string
  token_mask: string
  scope_mode: McpCredentialScopeMode
  host_ids: string[]
  created_at: string
  last_used_at: string | null
}

/** 创建外部接入凭证入参。 */
export interface McpCredentialCreateInput {
  name: string
  scope_mode?: McpCredentialScopeMode
  host_ids?: string[]
}

/** 创建外部接入凭证响应：仅本次响应携带一次性明文令牌。 */
export interface McpCredentialCreateResponse extends McpCredentialPublicView {
  token: string
}

/** 更新外部接入凭证入参（不轮换令牌）。 */
export interface McpCredentialUpdateInput {
  name?: string
  scope_mode?: McpCredentialScopeMode
  host_ids?: string[]
}

/** 会话动态授权：基于动作签名的会话内同类操作免重复审批许可。 */
export interface SessionDynamicGrant {
  id: string
  hostId: string
  signature: string
  createdAt: number
}

/** 主机审计裁决状态。 */
export type HostAuditVerdict =
  | 'auto_allowed'
  | 'session_granted'
  | 'approved'
  | 'rejected'
  | 'timeout'
  | 'blocked_policy'
  | 'blocked_forbidden'
  | 'blocked_interactive'
  | 'blocked_channel'

/** 持久化主机审计记录（`host_audit_logs` 表行）。 */
export interface HostAuditLogItem {
  id: string
  timestamp: string
  session_id?: string | null
  channel: HostChannelKey
  host_id: string
  host_name: string
  tool_name: string
  command: string
  risk_tier: OperationRiskTier
  effective_profile: HostSecurityProfile
  verdict: HostAuditVerdict
  approval_id?: string | null
  reject_reason?: string | null
  exit_code?: number | null
  duration_ms: number
  output_preview?: string | null
}

export interface HostAuditLogsResponse {
  items: HostAuditLogItem[]
  total: number
  stats: { total: number; auto_allowed: number; approved: number; blocked: number }
  limit: number
  offset: number
}

export interface ConversationScope {
  kbIds: string[]
  hostIds: string[]
  /** 会话动态授权列表。 */
  hostDynamicGrants?: SessionDynamicGrant[]
  webSearch: boolean
  subagentEnabled: boolean
}

export interface Session {
  id: string
  contextUsage?: ContextUsage
  durableId?: number
  title: string
  channel?: 'web' | 'qq'
  modelProvider?: string
  modelId?: string
  thinkingLevel?: ThinkingLevel
  scope?: ConversationScope
  created_at: string
  updated_at?: string
}

export interface KB {
  id: string
  name: string
  description: string
  type: 'upload' | 'vault'
  created_at: string
}

export interface Doc {
  id: string
  kb_id: string
  filename: string
  chunk_count: number
  source: 'upload' | 'vault'
  path?: string
  created_at: string
}

export interface UploadResult {
  doc_id: string
  chunk_count: number
  doc: Doc
}

export interface Message {
  id: string
  entry_id?: number
  session_id: string
  role: 'user' | 'assistant'
  content: string
  status?: string
  metadata?: Record<string, any>
  created_at: string
  sources: Source[]
  trace?: AgentTrace | null
}

/**
 * 助手回答的终态，与 `src/agent/runtime.ts` 的 `FormattedMessage.status` 一致。
 * 用于把回答级结果（失败/中断）映射到推理轮次状态，避免在组件里比对魔法字面量。
 */
export type AssistantMessageStatus =
  | 'completed'
  | 'streaming'
  | 'pending_approval'
  | 'interrupted'
  | 'failed'

export interface Source {
  text: string
  score: number
  doc_id: string
  filename?: string
  path?: string
  source?: string
  kb_id?: string
  db_doc_id?: string
  type?: string
  url?: string
  title?: string
}

export interface AgentSource extends Source {
  kb_id: string
  db_doc_id?: string
}

export interface AgentTraceSummary {
  duration_ms?: number | null
  reasoning?: string | null
  span_count: number
  tool_count: number
  model_count: number
  error_count: number
  total_tokens?: number | null
  prompt_tokens?: number | null
  completion_tokens?: number | null
}

export interface AgentTraceSpan {
  id?: string | null
  trace_id?: string | null
  parent_id?: string | null
  agent_id?: string | null
  agent_name?: string | null
  agent_role?: 'orchestrator' | 'specialist' | string | null
  parent_agent_id?: string | null
  type: string
  name: string
  started_at?: string | null
  ended_at?: string | null
  duration_ms?: number | null
  reasoning?: string | null
  usage?: {
    prompt_tokens?: number | null
    completion_tokens?: number | null
    total_tokens?: number | null
  } | null
  data?: Record<string, unknown>
  error?: unknown
}

export interface AgentTrace {
  id?: string
  session_id?: string
  message_id?: string
  trace_id: string
  workflow_name?: string | null
  group_id?: string | null
  metadata: Record<string, unknown>
  spans: AgentTraceSpan[]
  summary: AgentTraceSummary
  created_at?: string
}

export interface SystemLogsResponse {
  status: string
  file_exists: boolean
  file_size?: number
  total: number
  items: SystemLogItem[]
  message?: string
}

export interface SystemLogItem {
  timestamp: string
  level: string
  component: string
  message: string
  raw: string
}

export interface QQBotLog {
  id: string
  timestamp: string
  category: 'connection' | 'message' | string
  level: 'INFO' | 'WARN' | 'ERROR' | string
  event_type: string
  source_type?: string | null
  source_id?: string | null
  user_name?: string | null
  summary: string
  duration_ms: number
  details?: string | null
}

export interface QQBotStats {
  total_events: number
  message_count: number
  connection_count: number
  error_count: number
  last_event_time?: string | null
}

export interface QQBotStatusResponse {
  status: string
  last_error?: string | null
  stats: QQBotStats
}

export interface QQBotEventsResponse {
  items: QQBotLog[]
  limit: number
  offset: number
  stats: QQBotStats
}

export interface Settings {
  embedding_base_url?: string
  embedding_api_key?: string
  openai_base_url: string
  openai_api_key: string
  embedding_provider?: string
  embedding_model: string
  llm_model: string
  default_provider?: string
  default_thinking_level?: ThinkingLevel
  system_prompt: string
  top_k: string
  min_score?: string
  chunk_size: string
  chunk_overlap: string
  vault_sync_interval_minutes: string
  host_dangerous_patterns?: string
  enable_web_search?: string | boolean
  web_search_provider?: string
  web_search_api_key?: string
  web_search_endpoint?: string
}

export interface SettingsUpdate {
  embedding_base_url?: string
  embedding_api_key?: string
  openai_base_url?: string
  api_key?: string
  embedding_provider?: string
  embedding_model?: string
  llm_model?: string
  default_provider?: string
  default_thinking_level?: ThinkingLevel
  system_prompt?: string
  top_k?: number
  min_score?: number
  chunk_size?: number
  chunk_overlap?: number
  vault_sync_interval_minutes?: number
  host_dangerous_patterns?: string[]
  enable_web_search?: boolean
  web_search_provider?: string
  web_search_api_key?: string
  web_search_endpoint?: string
}

export interface VaultSchedulerStatus {
  running: boolean
  intervalMinutes: number
  isPollingActive: boolean
  lastPollAt?: string
  autoSyncVaultCount: number
}

// ------------------------------------------------------------------
// Knowledge Bases & Documents
// ------------------------------------------------------------------
export const listKBs = () => req<KB[]>('/knowledge-bases')
export const createKB = (data: {
  name: string
  description?: string
  type: 'upload' | 'vault'
  vault_type?: 'local' | 'webdav'
  local_path?: string
  webdav_url?: string
  webdav_path?: string
  webdav_username?: string
  webdav_password?: string
}) => req<KB>('/knowledge-bases', { method: 'POST', ...json(data) })
export const updateKB = (id: string, data: { name?: string; description?: string }) =>
  req<KB>(`/knowledge-bases/${id}`, { method: 'PATCH', ...json(data) })
export const deleteKB = (id: string) => req<void>(`/knowledge-bases/${id}`, { method: 'DELETE' })
export const listDocs = (kbId: string) => req<Doc[]>(`/knowledge-bases/${kbId}/documents`)
export const uploadDocument = (kbId: string, file: File) => {
  const fd = new FormData()
  fd.append('file', file)
  return req<UploadResult>(`/knowledge-bases/${kbId}/documents`, { method: 'POST', body: fd })
}
export const deleteDocument = (docId: string) => req<void>(`/documents/${docId}`, { method: 'DELETE' })
/** 全部知识库的已入库文档（用于全局嵌入模型变更时的维度兼容提示）。 */
export const listAllDocs = () => req<Doc[]>('/documents')

// ------------------------------------------------------------------
// Multi-Model Providers
// ------------------------------------------------------------------
export const listProviders = () => req<ModelProviderConfig[]>('/providers')
export const createProvider = (data: Partial<ModelProviderConfig>) =>
  req<ModelProviderConfig>('/providers', { method: 'POST', ...json(data) })
export const updateProvider = (id: string, data: Partial<ModelProviderConfig>) =>
  req<ModelProviderConfig>(`/providers/${id}`, { method: 'PUT', ...json(data) })
export const deleteProvider = (id: string) =>
  req<void>(`/providers/${id}`, { method: 'DELETE' })
export const listAvailableModels = () => req<AvailableModelOption[]>('/models/available')

// ------------------------------------------------------------------
// Unified Conversations & Native pi-durable Event Stream
// ------------------------------------------------------------------
export interface AgentStreamEvent {
  type:
    | 'init'
    | 'trace_span'
    | 'thought_delta'
    | 'answer_delta'
    | 'approval_required'
    | 'retry_status'
    | 'compaction_start'
    | 'compaction_end'
    | 'sources'
    | 'tool_start'
    | 'tool_end'
    | 'inbox_update'
    | 'input_placed'
    | 'done'
    | 'error'
  phase?: 'start' | 'end'
  session_id?: string
  message_id?: string
  user_message_id?: string
  requestId?: string
  submissionId?: number
  startsRun?: boolean
  span?: AgentTraceSpan
  delta?: string
  // `thought_delta` / `answer_delta` 默认由消费端追加；置 true 表示用本事件的文本整体替换已显示内容，
  // 用于权威全文与已发送文本不一致时（例如模型重试或上游改写已生成内容）。
  replace?: boolean
  detail?: string
  retry_attempt?: number
  answer?: string
  sources?: AgentSource[]
  used_kbs?: string[]
  trace?: AgentTrace | null
  approval_id?: string
  tool_call_id?: string
  host_id?: string
  host_name?: string
  command?: string
  risk_tier?: OperationRiskTier
  action_signature?: string | null
  tool_name?: string
  tool_agent?: string
  duration_ms?: number
  error?: string
  args?: Record<string, any>
  inbox?: Array<{ id: number; mode: string }>
}

export const listAgentSessions = () => req<Session[]>('/conversations')
export const getAgentSession = (id: string) => req<Session>(`/conversations/${id}`)
export const createAgentSession = (data?: {
  title?: string
  modelProvider?: string
  modelId?: string
  thinkingLevel?: ThinkingLevel
  scope?: Partial<ConversationScope>
}) => req<Session>('/conversations', { method: 'POST', ...json(data ?? {}) })
export const getAgentMessages = (sessionId: string) =>
  req<Message[]>(`/conversations/${sessionId}/messages`)
export const updateAgentSession = (
  id: string,
  data: {
    title?: string
    modelProvider?: string
    modelId?: string
    thinkingLevel?: ThinkingLevel
    scope?: Partial<ConversationScope>
  },
) => req<Session>(`/conversations/${id}`, { method: 'PATCH', ...json(data) })
export const deleteAgentSession = (id: string) =>
  req<void>(`/conversations/${id}`, { method: 'DELETE' })
export const truncateAgentSession = (id: string, data: { message_id: string; inclusive?: boolean }) =>
  req<{ session_id: string; deleted_count: number }>(`/conversations/${id}/truncate`, {
    method: 'POST',
    ...json(data),
  })
export const abortAgentSession = (id: string, data?: { rollback?: boolean; message_id?: string }) =>
  req<{ session_id: string; aborted: boolean }>(`/conversations/${id}/abort`, {
    method: 'POST',
    ...(data ? json(data) : {}),
  })
export const submitToConversation = (
  id: string,
  data: {
    content: string
    requestId?: string
    whenBusy?: 'steer' | 'followUp'
    modelProvider?: string
    modelId?: string
    thinkingLevel?: ThinkingLevel
    scope?: Partial<ConversationScope>
    /** `@` 提及随消息附带的知识库增量激活 ID。 */
    activateKbIds?: string[]
    /** `@` 提及随消息附带的受控主机增量激活 ID。 */
    activateHostIds?: string[]
    wait?: boolean
  },
) =>
  req<{ conversation: Session; submissionId: number; status: string }>(`/conversations/${id}/submit`, {
    method: 'POST',
    ...json(data),
  })

/** 一次模型生成请求在 `data.output` 里的产出（与 runtime 侧 `GenerationSpanOutput` 对齐）。 */
export interface GenerationSpanOutput {
  thought?: string
  tool_calls?: Array<{ id: string; name: string; arguments: unknown }>
  content?: string
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
}

type LiveBlock =
  | { kind: 'thought' | 'answer'; text: string }
  | { kind: 'toolcall'; call: { id: string; name: string; arguments: unknown } }

/** 将模型消息里的单个内容块映射为在飞块（`loadBlocks` 与 `applyChanges` 共用）。 */
function toLiveBlock(block: any): LiveBlock | null {
  if (block?.type === 'thinking') {
    return { kind: 'thought', text: typeof block.thinking === 'string' ? block.thinking : '' }
  }
  if (block?.type === 'text') {
    return { kind: 'answer', text: typeof block.text === 'string' ? block.text : '' }
  }
  if (block?.type === 'toolCall') {
    return {
      kind: 'toolcall',
      call: { id: block.id ?? '', name: block.name, arguments: block.arguments },
    }
  }
  return null
}

/**
 * 将 pi-durable 的 partial 事件归约为增量文本。
 *
 * pi-durable 的 partial 是「整条消息的最新快照」而非纯增量：`message_start` / `block` / `message` /
 * `message_end` 携带权威全文，而节流的 partial 提交（`partialIntervalMs`）会吞掉最后一段 delta。
 * 所以这里按 `contentIndex` 维护在飞消息的块，增量只追加、快照只对账，再叠加已完成的轮次。
 */
export function createStreamTextReconciler() {
  let committedThought = ''
  // 运行态底部主气泡：始终保留「截至当前有返回非空 text 的模型请求中最新那一条」的 text。
  // 中途请求（含工具调用）的 text 归档进过程卡片后仍保留在这里，直到后续请求吐出新的非空 text。
  let committedAnswer = ''
  const live = new Map<number, LiveBlock>()
  let renderedThought = ''
  let renderedAnswer = ''

  const liveText = (kind: 'thought' | 'answer') => {
    // 与 runtime.formatTranscriptToMessages 的拼接一致：思维链块之间用空行，文本块之间用换行。
    const sep = kind === 'thought' ? '\n\n' : '\n'
    const parts: string[] = []
    for (const [, block] of [...live].sort((a, b) => a[0] - b[0])) {
      if (block.kind === kind && block.text) parts.push(block.text)
    }
    return parts.join(sep)
  }
  /** 在飞请求已观测到的工具调用：存在即说明该请求的 `text` 属于中途过渡文本。 */
  const liveToolCalls = () => {
    const calls: Array<{ id: string; name: string; arguments: unknown }> = []
    for (const [, block] of [...live].sort((a, b) => a[0] - b[0])) {
      if (block.kind === 'toolcall') calls.push(block.call)
    }
    return calls
  }
  /** 用一条权威消息重置在飞块（`snapshot` / `message_start` / `block` / `message` / `message_end`）。 */
  const loadBlocks = (message: any) => {
    live.clear()
    // 只有助手消息携带思维链与回答；工具结果/用户消息也会走 `message_start`。
    if (message?.role !== undefined && message.role !== 'assistant') return
    const blocks = Array.isArray(message?.content) ? message.content : []
    blocks.forEach((block: any, index: number) => {
      const mapped = toLiveBlock(block)
      if (mapped) live.set(index, mapped)
    })
  }

  return {
    loadBlocks,
    /** 把增量变更应用到在飞块（`message_update.changes`）。 */
    applyChanges(changes: readonly any[]) {
      for (const ch of changes) {
        if (ch.type === 'thinking_delta' || ch.type === 'text_delta') {
          const kind = ch.type === 'thinking_delta' ? 'thought' : 'answer'
          const block = live.get(ch.contentIndex)
          if (block && block.kind === kind) block.text += ch.delta
          else live.set(ch.contentIndex, { kind, text: ch.delta })
        } else if (ch.type === 'thinking_start' || ch.type === 'text_start') {
          const kind = ch.type === 'thinking_start' ? 'thought' : 'answer'
          const text = (kind === 'thought' ? ch.block?.thinking : ch.block?.text) ?? ''
          live.set(ch.contentIndex, { kind, text })
        } else if (ch.type === 'toolcall_start' || ch.type === 'block') {
          const mapped = toLiveBlock(ch.block)
          if (mapped) live.set(ch.contentIndex, mapped)
          else if (ch.type === 'block') live.delete(ch.contentIndex)
        } else if (ch.type === 'message') {
          loadBlocks(ch.message)
        }
      }
    },
    /** 已渲染文本是权威来源：增量只能追加，快照与已渲染不一致时整体替换。 */
    *reconcile(): Generator<AgentStreamEvent> {
      const turn = (committed: string, current: string, sep: string) =>
        committed && current ? `${committed}${sep}${current}` : committed + current
      const wantThought = turn(committedThought, liveText('thought'), '\n\n')
      // 跨轮不拼接：在飞请求有非空 text 就用它（首个非空字整体覆盖旧请求文本），
      // 否则（在飞请求只思考/只调工具/只吐纯空白、尚未吐字）继续保留上一条非空请求的 text。
      const liveAnswer = liveText('answer')
      const wantAnswer = liveAnswer.trim().length > 0 ? liveAnswer : committedAnswer
      for (const [kind, want, rendered] of [
        ['thought', wantThought, renderedThought],
        ['answer', wantAnswer, renderedAnswer],
      ] as const) {
        if (want === rendered) continue
        if (kind === 'thought') renderedThought = want
        else renderedAnswer = want
        const type = kind === 'thought' ? 'thought_delta' : 'answer_delta'
        yield want.startsWith(rendered)
          ? { type, delta: want.slice(rendered.length) }
          : { type, delta: want, replace: true }
      }
    },
    /** 一轮结束：思维链固化为后续轮次的前缀；回答保留最新一条非空请求文本。 */
    commit() {
      committedThought = renderedThought
      committedAnswer = renderedAnswer
      live.clear()
    },
    /** 当前在飞 generation 轮次的实时输出快照（供流式 trace_span 展示）。 */
    currentTurnOutput(
      usage?: GenerationSpanOutput['usage'] | null,
    ): GenerationSpanOutput | null {
      const thought = liveText('thought').trim()
      const content = liveText('answer').trim()
      const toolCalls = liveToolCalls()
      const out: GenerationSpanOutput = {}
      if (thought) out.thought = thought
      // 一旦在飞请求出现 toolCall，立即标记该请求的 text 已归档为「中途过渡文本」。
      if (toolCalls.length > 0) out.tool_calls = toolCalls
      if (content) out.content = content
      if (usage) out.usage = usage
      return Object.keys(out).length > 0 ? out : null
    },
  }
}

function extractContextMessageFromEntry(entry: any): Record<string, unknown> | null {
  if (!entry) return null
  if (entry.kind === 'pi.system') {
    const sysMsg = entry.model?.[0]
    if (!sysMsg) return null
    const sections = sysMsg.sections ? Object.values(sysMsg.sections).filter(Boolean).join('\n\n') : ''
    const sysContent = typeof sysMsg.content === 'string' ? sysMsg.content : ''
    const combined = [sysContent, sections].filter(Boolean).join('\n\n')
    return combined ? { role: 'system', content: combined } : null
  }
  if (entry.kind === 'pi.user') {
    const userMsg = entry.model?.[0]
    if (!userMsg) return null
    const text =
      typeof userMsg?.content === 'string'
        ? userMsg.content
        : Array.isArray(userMsg?.content)
          ? userMsg.content
              .filter((b: any) => b.type === 'text')
              .map((b: any) => b.text)
              .join('\n')
          : ''
    return { role: 'user', content: text }
  }
  if (entry.kind === 'pi.assistant') {
    const asst = entry.model?.[0]
    if (!asst || asst.stopReason === 'error') return null
    const blocks = Array.isArray(asst.content) ? asst.content : []
    const textParts: string[] = []
    const toolCalls: Array<{ id: string; name: string; arguments: unknown }> = []
    for (const b of blocks) {
      if (b.type === 'text' && b.text) textParts.push(b.text)
      else if (b.type === 'toolCall') {
        toolCalls.push({
          id: b.id || (entry.id !== undefined ? `call_${entry.id}` : ''),
          name: b.name,
          arguments: b.arguments,
        })
      }
    }
    const genText = textParts.join('\n').trim()
    return {
      role: 'assistant',
      ...(genText ? { content: genText } : {}),
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    }
  }
  if (entry.kind === 'pi.tool-result') {
    const toolMsg = entry.model?.[0]
    if (!toolMsg) return null
    const outText = Array.isArray(toolMsg.content)
      ? toolMsg.content
          .filter((b: any) => b.type === 'text')
          .map((b: any) => b.text)
          .join('\n')
      : ''
    return {
      role: 'tool',
      tool_call_id: toolMsg.toolCallId,
      name: toolMsg.toolName,
      content: outText,
    }
  }
  return null
}

function resolveToolAgentMeta(toolName: string): {
  agent_id: string
  agent_name: string
  agent_role: 'orchestrator' | 'specialist'
} {
  if (toolName === 'delegate_subagent') {
    return { agent_id: 'subagent', agent_name: 'Subagent', agent_role: 'specialist' }
  }
  if (
    toolName === 'kb_search' ||
    toolName === 'kb_read' ||
    toolName === 'list_knowledge_bases' ||
    toolName === 'activate_knowledge_base' ||
    toolName === 'search_knowledge_base' ||
    toolName === 'read_knowledge_document' ||
    toolName === 'delegate_to_knowledge_agent'
  ) {
    return { agent_id: 'knowledge_agent', agent_name: 'KnowledgeAgent', agent_role: 'specialist' }
  }
  if (
    toolName === 'host_exec' ||
    toolName === 'host_read_log' ||
    toolName === 'list_hosts' ||
    toolName === 'activate_host' ||
    toolName === 'get_host_info' ||
    toolName === 'run_host_command' ||
    toolName === 'read_host_log_tail' ||
    toolName === 'delegate_to_host_agent'
  ) {
    return { agent_id: 'host_agent', agent_name: 'HostAgent', agent_role: 'specialist' }
  }
  if (toolName === 'web_search' || toolName === 'web_fetch' || toolName === 'delegate_to_web_agent') {
    return { agent_id: 'web_agent', agent_name: 'WebAgent', agent_role: 'specialist' }
  }
  return { agent_id: 'main', agent_name: 'Agent', agent_role: 'orchestrator' }
}

function buildCompletedGenerationSpan(
  spanId: string,
  asstMsg: any,
  fallbackModel: string,
  fallbackStartMs?: number,
  inputContext?: Array<Record<string, unknown>>,
): AgentTraceSpan {
  const inp = Number(asstMsg?.usage?.input ?? 0)
  const out = Number(asstMsg?.usage?.output ?? 0)
  const tot = Number(asstMsg?.usage?.totalTokens ?? inp + out)
  const usage =
    inp > 0 || out > 0 || tot > 0
      ? { prompt_tokens: inp, completion_tokens: out, total_tokens: tot }
      : null
  const blocks = Array.isArray(asstMsg?.content) ? asstMsg.content : []
  const thinkingParts: string[] = []
  const textParts: string[] = []
  const toolCalls: Array<{ id: string; name: string; arguments: unknown }> = []
  for (const b of blocks) {
    if (b.type === 'thinking' && b.thinking) thinkingParts.push(b.thinking)
    else if (b.type === 'text' && b.text) textParts.push(b.text)
    else if (b.type === 'toolCall') {
      toolCalls.push({ id: b.id, name: b.name, arguments: b.arguments })
    }
  }
  const startedMs = typeof asstMsg?.timestamp === 'number' ? asstMsg.timestamp : (fallbackStartMs ?? Date.now())
  const durationMs =
    typeof asstMsg?.durationMs === 'number'
      ? asstMsg.durationMs
      : Math.max(0, Date.now() - startedMs)
  const endedMs = startedMs + durationMs
  const thought = thinkingParts.join('\n\n').trim()
  const content = textParts.join('\n').trim()
  const genOutput: GenerationSpanOutput = {}
  if (thought) genOutput.thought = thought
  if (toolCalls.length > 0) genOutput.tool_calls = toolCalls
  if (content) genOutput.content = content
  if (usage) genOutput.usage = usage

  return {
    id: spanId,
    type: 'generation',
    name: asstMsg?.model || fallbackModel || 'llm',
    agent_id: 'orchestrator',
    agent_name: 'Orchestrator',
    agent_role: 'orchestrator',
    started_at: new Date(startedMs).toISOString(),
    ended_at: new Date(endedMs).toISOString(),
    duration_ms: durationMs,
    reasoning: thought || null,
    usage,
    data: {
      ...(inputContext ? { input: inputContext } : {}),
      output: Object.keys(genOutput).length > 0 ? genOutput : content || null,
    },
  }
}

export async function* streamAgentChat(
  message: string,
  sessionId?: string,
  signal?: AbortSignal,
  options?: {
    modelProvider?: string
    modelId?: string
    thinkingLevel?: ThinkingLevel
    scope?: Partial<ConversationScope>
    whenBusy?: 'steer' | 'followUp'
    activateKbIds?: string[]
    activateHostIds?: string[]
    attachOnly?: boolean
  },
): AsyncGenerator<AgentStreamEvent> {
  // 1. Admit submission on pi-durable conversation (unless attaching to an already-admitted run)
  let activeSessionId: string
  let fallbackModel: string
  let lastInputId: number | undefined
  if (options?.attachOnly && sessionId) {
    activeSessionId = sessionId
    fallbackModel = options?.modelId || 'llm'
  } else {
    const targetId = sessionId || 'new'
    const submitRes = await submitToConversation(targetId, {
      content: message,
      whenBusy: options?.whenBusy ?? 'followUp',
      modelProvider: options?.modelProvider,
      modelId: options?.modelId,
      thinkingLevel: options?.thinkingLevel,
      scope: options?.scope,
      activateKbIds: options?.activateKbIds,
      activateHostIds: options?.activateHostIds,
    })

    activeSessionId = submitRes.conversation.id
    fallbackModel = submitRes.conversation.modelId || options?.modelId || 'llm'
    lastInputId = submitRes.submissionId
    yield {
      type: 'init',
      session_id: activeSessionId,
      message_id: entryMessageId(submitRes.submissionId),
      user_message_id: submissionMessageId(submitRes.submissionId),
    }
  }

  // 2. Attach to native pi-durable watchEvents SSE stream
  const res = await fetch(`${BASE}/conversations/${activeSessionId}/events`, {
    headers: { Accept: 'text/event-stream' },
    signal,
  })
  if (!res.ok || !res.body) {
    throw new Error(`Failed to attach event stream: ${res.status}`)
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const toolStartTimes = new Map<string, number>()
  let text = createStreamTextReconciler()
  let startsRun = false
  let genCounter = 0
  let activeGenSpanId: string | null = null
  let activeGenStartMs = Date.now()
  let activeGenModel = fallbackModel
  const contextMessages: Array<Record<string, unknown>> = []
  const seenEntryIds = new Set<number | string>()
  const seenToolResultCallIds = new Set<string>()
  // 上下文替换（如整轮卸载的 ContextEdit）：按条目记录可回改的位置与对应工具调用。
  const contextIndexByEntry = new Map<number, number>()
  const callByEntry = new Map<number, string>()
  const toolOutputByCall = new Map<string, string>()

  const pushContext = (entry: any, msg: Record<string, unknown> | null) => {
    if (!msg) return
    const index = contextMessages.length
    contextMessages.push(msg)
    if (entry?.id === undefined) return
    const entryId = Number(entry.id)
    contextIndexByEntry.set(entryId, index)
    if (entry.kind === 'pi.tool-result') {
      const callId = entry.model?.[0]?.toolCallId
      if (callId) {
        callByEntry.set(entryId, String(callId))
        toolOutputByCall.set(String(callId), String((msg as any).content ?? ''))
      }
    }
  }

  const editText = (edit: any): string => contentText(edit?.messages?.[0]?.content, '\n')

  /** 应用一条上下文替换记录，返回需要刷新的工具 span 事件。 */
  const applyEntryEdits = (entry: any): any[] => {
    const updates: any[] = []
    if (!Array.isArray(entry?.edits)) return updates
    for (const edit of entry.edits) {
      const target = Number(edit?.target)
      const effective = edit?.action === 'omit' ? '' : editText(edit)
      const index = contextIndexByEntry.get(target)
      if (index !== undefined) {
        contextMessages[index] = { ...contextMessages[index], content: effective }
      }
      const callId = callByEntry.get(target)
      if (!callId) continue
      const original = toolOutputByCall.get(callId)
      toolOutputByCall.set(callId, effective)
      updates.push({
        type: 'trace_span',
        phase: 'end',
        span: {
          id: callId,
          type: 'tool',
          data: {
            output: effective,
            ...(original !== undefined && original !== effective
              ? { original_output: original }
              : {}),
          },
        },
      })
    }
    return updates
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''

      for (const rawLine of lines) {
        const line = rawLine.trim()
        if (!line.startsWith('data:')) continue
        const dataStr = line.slice(5).trim()
        if (!dataStr) continue
        try {
          const ev = JSON.parse(dataStr)
          if (ev.type === 'snapshot') {
            const snap = ev.snapshot
            if (snap?.compactions?.length || ev.conversation?.contextUsage?.status === 'compacting') {
              yield { type: 'compaction_start' }
            }
            const entries: any[] = Array.isArray(snap?.entries) ? snap.entries : []
            // 首帧和积压后的替换快照不会重放 placed。按当前回答的输入顺序恢复漏掉的分界，
            // 只有 inputs[0] 是停止生成时应回退的提问。
            const inputs: number[] = snap?.run?.inputs ?? []
            if (inputs.length && inputs.at(-1) !== lastInputId) {
              const users = entries.filter((entry) => entry?.kind === 'pi.user').slice(-inputs.length)
              text = createStreamTextReconciler()
              const startIdx = lastInputId === undefined ? 0 : inputs.indexOf(lastInputId) + 1
              for (let i = startIdx; i < inputs.length; i++) {
                lastInputId = inputs[i]
                yield {
                  type: 'input_placed',
                  startsRun: i === 0,
                  submissionId: lastInputId,
                  user_message_id: users[i]?.id !== undefined ? entryMessageId(users[i].id) : undefined,
                }
              }
            }
            contextMessages.length = 0
            contextIndexByEntry.clear()
            callByEntry.clear()
            toolOutputByCall.clear()
            seenEntryIds.clear()
            seenToolResultCallIds.clear()
            activeGenSpanId = null

            let lastUserIdx = -1
            for (let i = entries.length - 1; i >= 0; i--) {
              if (entries[i]?.kind === 'pi.user') {
                lastUserIdx = i
                break
              }
            }
            const historyEndIdx = lastUserIdx >= 0 ? lastUserIdx : entries.length - 1
            for (let i = 0; i <= historyEndIdx; i++) {
              const entry = entries[i]
              if (entry?.id !== undefined) seenEntryIds.add(entry.id)
              if (entry?.kind === 'pi.tool-result' && entry.model?.[0]?.toolCallId) {
                seenToolResultCallIds.add(entry.model[0].toolCallId)
              }
              pushContext(entry, extractContextMessageFromEntry(entry))
              for (const update of applyEntryEdits(entry)) yield update
            }
            if (lastUserIdx < 0 && message) {
              contextMessages.push({ role: 'user', content: message })
            }

            const endedToolIds = new Set<string>()
            if (lastUserIdx >= 0) {
              for (let i = lastUserIdx + 1; i < entries.length; i++) {
                const entry = entries[i]
                if (entry?.id !== undefined) seenEntryIds.add(entry.id)
                // 最新一轮里的替换记录同样先于后续生成输入生效。
                for (const update of applyEntryEdits(entry)) yield update
                if (entry?.kind === 'pi.system' || entry?.kind === 'pi.user') {
                  pushContext(entry, extractContextMessageFromEntry(entry))
                } else if (entry?.kind === 'pi.assistant') {
                  const asst = entry.model?.[0]
                  if (!asst || asst.stopReason === 'error') continue
                  text.loadBlocks(asst)
                  yield* text.reconcile()
                  text.commit()
                  yield {
                    type: 'trace_span',
                    phase: 'end',
                    span: buildCompletedGenerationSpan(
                      `gen_${entry.id}`,
                      asst,
                      fallbackModel,
                      undefined,
                      [...contextMessages],
                    ),
                  }
                  const asstCtx = extractContextMessageFromEntry(entry)
                  pushContext(entry, asstCtx)
                  const blocks = Array.isArray(asst.content) ? asst.content : []
                  for (const b of blocks) {
                    if (b.type === 'toolCall') {
                      const roleMeta = resolveToolAgentMeta(b.name)
                      yield {
                        type: 'trace_span',
                        phase: 'start',
                        span: {
                          id: b.id || `call_${entry.id}`,
                          type: 'tool',
                          name: b.name,
                          agent_id: roleMeta.agent_id,
                          agent_name: roleMeta.agent_name,
                          agent_role: roleMeta.agent_role,
                          started_at:
                            typeof asst.timestamp === 'number'
                              ? new Date(asst.timestamp).toISOString()
                              : new Date().toISOString(),
                          data: { input: b.arguments },
                        },
                      }
                    }
                  }
                } else if (entry?.kind === 'pi.tool-result') {
                  const toolMsg = entry.model?.[0]
                  if (!toolMsg) continue
                  endedToolIds.add(toolMsg.toolCallId)
                  if (toolMsg.toolCallId) seenToolResultCallIds.add(toolMsg.toolCallId)
                  const toolCtx = extractContextMessageFromEntry(entry)
                  pushContext(entry, toolCtx)
                  const roleMeta = resolveToolAgentMeta(toolMsg.toolName)
                  const outText = Array.isArray(toolMsg.content)
                    ? toolMsg.content
                        .filter((b: any) => b.type === 'text')
                        .map((b: any) => b.text)
                        .join('\n')
                    : ''
                  const errText = toolMsg.isError ? outText || 'Tool execution failed' : undefined
                  if (Array.isArray(toolMsg.details?.sources)) {
                    yield { type: 'sources', sources: toolMsg.details.sources }
                  }
                  yield {
                    type: 'trace_span',
                    phase: 'end',
                    span: {
                      id: toolMsg.toolCallId,
                      type: 'tool',
                      name: toolMsg.toolName,
                      agent_id: roleMeta.agent_id,
                      agent_name: roleMeta.agent_name,
                      agent_role: roleMeta.agent_role,
                      duration_ms: typeof toolMsg.durationMs === 'number' ? toolMsg.durationMs : 1,
                      ended_at:
                        typeof toolMsg.timestamp === 'number'
                          ? new Date(toolMsg.timestamp).toISOString()
                          : new Date().toISOString(),
                      usage: toolMsg.details?.usage ?? null,
                      data: {
                        output: outText,
                        details: toolMsg.details,
                      },
                      error: errText,
                    },
                  }
                }
              }
            }

            const hasRunningTools =
              Array.isArray(snap?.tools) && snap.tools.some((t: any) => t.status !== 'done')
            if (snap?.generation || (snap?.run && !hasRunningTools)) {
              const partialMsg = snap?.generation?.message
              if (partialMsg) text.loadBlocks(partialMsg)
              activeGenSpanId = `gen_stream_${++genCounter}`
              activeGenStartMs =
                typeof partialMsg?.timestamp === 'number' ? partialMsg.timestamp : Date.now()
              activeGenModel = partialMsg?.model || fallbackModel
              const inp = Number(partialMsg?.usage?.input ?? 0)
              const out = Number(partialMsg?.usage?.output ?? 0)
              const tot = Number(partialMsg?.usage?.totalTokens ?? inp + out)
              const usage =
                inp > 0 || out > 0 || tot > 0
                  ? { prompt_tokens: inp, completion_tokens: out, total_tokens: tot }
                  : null
              const liveOut = text.currentTurnOutput(usage)
              // 先发在飞 generation span 再吐出文本增量：同一批次已有分段，避免首帧幽灵分段闪烁。
              yield {
                type: 'trace_span',
                phase: 'start',
                span: {
                  id: activeGenSpanId,
                  type: 'generation',
                  name: activeGenModel,
                  agent_id: 'orchestrator',
                  agent_name: 'Orchestrator',
                  agent_role: 'orchestrator',
                  started_at: new Date(activeGenStartMs).toISOString(),
                  usage,
                  data: {
                    input: [...contextMessages],
                    ...(liveOut ? { output: liveOut } : {}),
                  },
                },
              }
              if (partialMsg) yield* text.reconcile()
              if (snap?.generation?.retry) {
                yield {
                  type: 'retry_status',
                  phase: 'start',
                  detail: snap.generation.retry.error || 'Connection error',
                  retry_attempt: snap.generation.attempt ?? 1,
                }
              }
            }

            if (Array.isArray(snap?.tools)) {
              for (const t of snap.tools) {
                if (!endedToolIds.has(t.callId)) {
                  const roleMeta = resolveToolAgentMeta(t.name)
                  yield {
                    type: 'trace_span',
                    phase: t.status === 'done' ? 'end' : 'start',
                    span: {
                      id: t.callId,
                      type: 'tool',
                      name: t.name,
                      agent_id: roleMeta.agent_id,
                      agent_name: roleMeta.agent_name,
                      agent_role: roleMeta.agent_role,
                      started_at: new Date().toISOString(),
                      ended_at: t.status === 'done' ? new Date().toISOString() : undefined,
                      data: {
                        input: t.args,
                        output: t.output,
                        details: t.details,
                      },
                    },
                  }
                }
                if (t?.status !== 'done' && isPendingApprovalDetails(t?.details)) {
                  yield {
                    type: 'approval_required',
                    approval_id: t.details.approval_id,
                    tool_call_id: t.callId,
                    host_id: t.details.host_id,
                    host_name: t.details.host_name,
                    command: t.details.command,
                    risk_tier: t.details.risk_tier,
                    action_signature: t.details.action_signature ?? null,
                  }
                }
              }
            }
            // If the run already finished before we attached (fast response!), finish immediately
            if (!snap?.run && !snap?.generation && (!snap?.tools || snap.tools.length === 0)) {
              yield { type: 'done', session_id: activeSessionId }
              return
            }
          } else if (ev.type === 'turn_start') {
            if (!activeGenSpanId) {
              activeGenSpanId = `gen_stream_${++genCounter}`
              activeGenStartMs = Date.now()
              activeGenModel = fallbackModel
              yield {
                type: 'trace_span',
                phase: 'start',
                span: {
                  id: activeGenSpanId,
                  type: 'generation',
                  name: activeGenModel,
                  agent_id: 'orchestrator',
                  agent_name: 'Orchestrator',
                  agent_role: 'orchestrator',
                  started_at: new Date(activeGenStartMs).toISOString(),
                  data: {
                    input: [...contextMessages],
                  },
                },
              }
            }
          } else if (ev.type === 'message_start') {
            text.loadBlocks(ev.message)
            if (ev.message?.role === 'assistant') {
              if (!activeGenSpanId) {
                activeGenSpanId = `gen_stream_${++genCounter}`
                activeGenStartMs =
                  typeof ev.message?.timestamp === 'number' ? ev.message.timestamp : Date.now()
              } else if (typeof ev.message?.timestamp === 'number') {
                activeGenStartMs = ev.message.timestamp
              }
              activeGenModel = ev.message?.model || activeGenModel || fallbackModel
              const inp = Number(ev.message?.usage?.input ?? 0)
              const out = Number(ev.message?.usage?.output ?? 0)
              const tot = Number(ev.message?.usage?.totalTokens ?? inp + out)
              const usage =
                inp > 0 || out > 0 || tot > 0
                  ? { prompt_tokens: inp, completion_tokens: out, total_tokens: tot }
                  : null
              const liveOut = text.currentTurnOutput(usage)
              // 先发在飞 generation span 再吐出文本增量：同一批次已有分段，避免首帧幽灵分段闪烁。
              yield {
                type: 'trace_span',
                phase: 'start',
                span: {
                  id: activeGenSpanId,
                  type: 'generation',
                  name: activeGenModel,
                  agent_id: 'orchestrator',
                  agent_name: 'Orchestrator',
                  agent_role: 'orchestrator',
                  started_at: new Date(activeGenStartMs).toISOString(),
                  ...(usage ? { usage } : {}),
                  data: {
                    input: [...contextMessages],
                    ...(liveOut ? { output: liveOut } : {}),
                  },
                },
              }
            }
            yield* text.reconcile()
          } else if (ev.type === 'message_update' && Array.isArray(ev.changes)) {
            text.applyChanges(ev.changes)
            if (activeGenSpanId) {
              const inp = Number(ev.usage?.input ?? 0)
              const out = Number(ev.usage?.output ?? 0)
              const tot = Number(ev.usage?.totalTokens ?? inp + out)
              const usage =
                inp > 0 || out > 0 || tot > 0
                  ? { prompt_tokens: inp, completion_tokens: out, total_tokens: tot }
                  : null
              const liveOut = text.currentTurnOutput(usage)
              if (usage || liveOut) {
                yield {
                  type: 'trace_span',
                  phase: 'start',
                  span: {
                    id: activeGenSpanId,
                    type: 'generation',
                    name: activeGenModel,
                    agent_id: 'orchestrator',
                    agent_name: 'Orchestrator',
                    agent_role: 'orchestrator',
                    started_at: new Date(activeGenStartMs).toISOString(),
                    ...(usage ? { usage } : {}),
                    data: {
                      input: [...contextMessages],
                      ...(liveOut ? { output: liveOut } : {}),
                    },
                  },
                }
              }
            }
            yield* text.reconcile()
          } else if (ev.type === 'entry_appended') {
            for (const update of applyEntryEdits(ev.entry)) yield update
          } else if (ev.type === 'message_end') {
            const entry = ev.entry
            for (const update of applyEntryEdits(entry)) yield update
            if (entry?.kind === 'pi.system' || entry?.kind === 'pi.user') {
              if (entry.id === undefined || !seenEntryIds.has(entry.id)) {
                if (entry.id !== undefined) seenEntryIds.add(entry.id)
                const ctxMsg = extractContextMessageFromEntry(entry)
                if (ctxMsg) {
                  pushContext(entry, ctxMsg)
                  if (activeGenSpanId) {
                    const liveOut = text.currentTurnOutput()
                    yield {
                      type: 'trace_span',
                      phase: 'start',
                      span: {
                        id: activeGenSpanId,
                        type: 'generation',
                        name: activeGenModel,
                        agent_id: 'orchestrator',
                        agent_name: 'Orchestrator',
                        agent_role: 'orchestrator',
                        started_at: new Date(activeGenStartMs).toISOString(),
                        data: {
                          input: [...contextMessages],
                          ...(liveOut ? { output: liveOut } : {}),
                        },
                      },
                    }
                  }
                }
              }
            } else if (entry?.kind === 'pi.tool-result') {
              const toolMsg = entry.model?.[0]
              const callId = toolMsg?.toolCallId
              if (callId && !seenToolResultCallIds.has(callId)) {
                seenToolResultCallIds.add(callId)
                if (entry.id !== undefined) seenEntryIds.add(entry.id)
                pushContext(entry, extractContextMessageFromEntry(entry))
              }
            } else {
              const endedMsg = entry?.model?.[0]
              text.loadBlocks(endedMsg)
              yield* text.reconcile()
              text.commit()
              if (endedMsg?.role === 'assistant' && endedMsg?.stopReason !== 'error') {
                if (entry?.id !== undefined) seenEntryIds.add(entry.id)
                const spanId =
                  activeGenSpanId ||
                  (entry?.id ? `gen_${entry.id}` : `gen_stream_${++genCounter}`)
                activeGenSpanId = null
                yield {
                  type: 'trace_span',
                  phase: 'end',
                  span: buildCompletedGenerationSpan(
                    spanId,
                    endedMsg,
                    activeGenModel || fallbackModel,
                    activeGenStartMs,
                    [...contextMessages],
                  ),
                }
                const asstCtx = extractContextMessageFromEntry(entry)
                pushContext(entry, asstCtx)
              }
            }
          } else if (ev.type === 'tool_execution_start') {
            toolStartTimes.set(ev.toolCallId, Date.now())
            const roleMeta = resolveToolAgentMeta(ev.toolName)
            yield {
              type: 'tool_start',
              tool_name: ev.toolName,
              tool_agent: roleMeta.agent_name,
              args: ev.args,
            }
            yield {
              type: 'trace_span',
              phase: 'start',
              span: {
                id: ev.toolCallId,
                type: 'tool',
                name: ev.toolName,
                agent_id: roleMeta.agent_id,
                agent_name: roleMeta.agent_name,
                agent_role: roleMeta.agent_role,
                started_at: new Date().toISOString(),
                data: { input: ev.args },
              },
            }
          } else if (ev.type === 'tool_execution_update') {
            if (ev.details?.sources && Array.isArray(ev.details.sources)) {
              yield {
                type: 'sources',
                sources: ev.details.sources,
              }
            }
            if (isPendingApprovalDetails(ev.details)) {
              yield {
                type: 'approval_required',
                approval_id: ev.details.approval_id,
                tool_call_id: ev.toolCallId,
                host_id: ev.details.host_id,
                host_name: ev.details.host_name,
                command: ev.details.command,
                risk_tier: ev.details.risk_tier,
                action_signature: ev.details.action_signature ?? null,
              }
            }
          } else if (ev.type === 'tool_execution_end') {
            const started = toolStartTimes.get(ev.toolCallId) ?? Date.now()
            const roleMeta = resolveToolAgentMeta(ev.toolName)
            const toolMsg = ev.entry?.model?.[0]
            if (ev.entry && ev.toolCallId && !seenToolResultCallIds.has(ev.toolCallId)) {
              seenToolResultCallIds.add(ev.toolCallId)
              if (ev.entry.id !== undefined) seenEntryIds.add(ev.entry.id)
              pushContext(ev.entry, extractContextMessageFromEntry(ev.entry))
            }
            const durationMs =
              typeof toolMsg?.durationMs === 'number'
                ? toolMsg.durationMs
                : Math.max(1, Date.now() - started)
            const outText = Array.isArray(toolMsg?.content)
              ? toolMsg.content
                  .filter((b: any) => b.type === 'text')
                  .map((b: any) => b.text)
                  .join('\n')
              : ''
            const errText = toolMsg?.isError ? outText || 'Tool execution failed' : undefined

            if (Array.isArray(toolMsg?.details?.sources)) {
              yield {
                type: 'sources',
                sources: toolMsg.details.sources,
              }
            }
            yield {
              type: 'tool_end',
              tool_name: ev.toolName,
              tool_agent: roleMeta.agent_name,
              duration_ms: durationMs,
              error: errText,
            }
            yield {
              type: 'trace_span',
              phase: 'end',
              span: {
                id: ev.toolCallId,
                type: 'tool',
                name: ev.toolName,
                agent_id: roleMeta.agent_id,
                agent_name: roleMeta.agent_name,
                agent_role: roleMeta.agent_role,
                duration_ms: durationMs,
                ended_at: new Date().toISOString(),
                usage: toolMsg?.details?.usage ?? null,
                data: {
                  output: outText,
                  details: toolMsg?.details,
                },
                error: errText,
              },
            }
          } else if (ev.type === 'compaction_start' || ev.type === 'compaction_end') {
            yield { type: ev.type }
          } else if (ev.type === 'auto_retry_start') {
            yield {
              type: 'retry_status',
              phase: 'start',
              detail: ev.errorMessage || 'Connection error',
              retry_attempt: ev.attempt ?? 1,
            }
          } else if (ev.type === 'auto_retry_end') {
            yield {
              type: 'retry_status',
              phase: 'end',
              retry_attempt: ev.attempt,
            }
          } else if (ev.type === 'submission' && ev.record?.type === 'input' && ev.record.status === 'placed') {
            lastInputId = ev.record.id
            // 保留模型上下文，下一张过程卡和正文从空白开始。
            text = createStreamTextReconciler()
            activeGenSpanId = null
            yield {
              type: 'input_placed',
              startsRun,
              requestId: ev.record.requestId,
              submissionId: ev.record.id,
              user_message_id: entryMessageId(ev.record.entry),
            }
            startsRun = false
          } else if (ev.type === 'inbox_update') {
            yield {
              type: 'inbox_update',
              inbox: ev.items,
            }
          } else if (ev.type === 'task_failed') {
            yield {
              type: 'error',
              detail: ev.message || 'Task failed',
            }
            return
          } else if (ev.type === 'run_end' && ev.continues) {
            startsRun = true
          } else if (ev.type === 'run_end') {
            yield {
              type: 'done',
              session_id: activeSessionId,
            }
            return
          }
        } catch (err) {
          console.warn('Failed to parse event:', line, err)
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

// ------------------------------------------------------------------
// Settings & QQ Settings
// ------------------------------------------------------------------
export interface QQSettings {
  enabled: string
  app_id: string
  client_secret: string
  c2c_enabled: string
  user_allowlist: string
  allow_unlisted_users: string
  max_queue_size: string
  run_timeout_seconds: string
}

export interface QQSettingsUpdate {
  enabled?: boolean
  app_id?: string
  client_secret?: string
  c2c_enabled?: boolean
  user_allowlist?: string[]
  allow_unlisted_users?: boolean
  max_queue_size?: number
  run_timeout_seconds?: number
}

export const getSettings = () => req<Settings>('/settings')
export const updateSettings = (data: SettingsUpdate) =>
  req<Settings>('/settings', { method: 'PUT', ...json(data) })
export const fetchModels = (data?: {
  providerId?: string
  baseUrl?: string
  api_key?: string
  apiKey?: string
  openai_base_url?: string
  embedding_base_url?: string
  embedding_api_key?: string
}) =>
  req<{ models: string[]; modelInfos?: FetchedModelInfo[] }>('/settings/fetch-models', {
    method: 'POST',
    ...json(data || {}),
  })
export const testEmbedding = (data?: {
  openai_base_url?: string
  api_key?: string
  embedding_base_url?: string
  embedding_api_key?: string
  embedding_provider?: string
  embedding_model?: string
}) =>
  req<{ ok: boolean; dimensions: number; elapsed_ms?: number }>('/settings/test-embedding', {
    method: 'POST',
    ...json(data || {}),
  })
export const getVaultSchedulerStatus = () => req<VaultSchedulerStatus>('/vaults/scheduler')
export const triggerVaultScheduler = () =>
  req<{ ok: boolean; message: string }>('/vaults/scheduler/trigger', { method: 'POST' })
export const testChat = (data?: {
  providerId?: string
  modelId?: string
  baseUrl?: string
  apiKey?: string
  openai_base_url?: string
  api_key?: string
  llm_model?: string
}) =>
  req<{ ok: boolean; elapsed_ms: number; detail?: string }>('/settings/test-chat', {
    method: 'POST',
    ...json(data || {}),
  })
export const getQQSettings = () => req<QQSettings>('/settings/qq')
export const updateQQSettings = (data: QQSettingsUpdate) =>
  req<QQSettings>('/settings/qq', { method: 'PUT', ...json(data) })
export const getQQStatus = () =>
  req<{ status: string; last_error: string | null }>('/settings/qq/status')

// ------------------------------------------------------------------
// Vaults
// ------------------------------------------------------------------
export interface Vault {
  id: string
  kb_id: string
  type: 'local' | 'webdav'
  local_path?: string
  webdav_url?: string
  webdav_path?: string
  webdav_username?: string
  last_synced_at: string | null
  syncing: boolean
  auto_sync: boolean
  created_at: string
}

export interface VaultCreate {
  type: 'local' | 'webdav'
  local_path?: string
  webdav_url?: string
  webdav_path?: string
  webdav_username?: string
  webdav_password?: string
}

export interface VaultUpdate {
  auto_sync?: boolean
  type?: 'local' | 'webdav'
  local_path?: string
  webdav_url?: string
  webdav_path?: string
  webdav_username?: string
  webdav_password?: string
}

export const getVault = (kbId: string) => req<Vault>(`/knowledge-bases/${kbId}/vault`)
export const createVault = (kbId: string, data: VaultCreate) =>
  req<Vault>(`/knowledge-bases/${kbId}/vault`, { method: 'POST', ...json(data) })
export const deleteVault = (kbId: string) =>
  req<void>(`/knowledge-bases/${kbId}/vault`, { method: 'DELETE' })
export const syncVault = (kbId: string) =>
  req<{ status: string }>(`/knowledge-bases/${kbId}/vault/sync`, { method: 'POST' })
export const cancelVaultSync = (kbId: string): Promise<void> =>
  req<void>(`/knowledge-bases/${kbId}/vault/sync`, { method: 'DELETE' })
export const updateVault = (kbId: string, body: VaultUpdate): Promise<Vault> =>
  req<Vault>(`/knowledge-bases/${kbId}/vault`, { method: 'PATCH', ...json(body) })

export interface RestoreResult {
  ok: boolean
  message: string
  kbs_count: number
  vaults_count: number
  vaults: Vault[]
}

export const exportBackupUrl = () => `${BASE}/settings/backup/export`

export const importBackup = async (file: File): Promise<RestoreResult> => {
  const fd = new FormData()
  fd.append('file', file)
  const r = await fetch(`${BASE}/settings/backup/import`, {
    method: 'POST',
    body: fd,
  })
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`)
  return (await r.json()) as RestoreResult
}

export interface VaultPathEntry {
  name: string
  path: string
  type: 'directory'
}
export interface VaultPathBrowseResult {
  path: string
  parent: string | null
  entries: VaultPathEntry[]
}
export interface WebDAVTestResult {
  ok: boolean
  file_count: number
  path: string
}

export const browseLocalVaultPath = (path?: string) =>
  req<VaultPathBrowseResult>('/vaults/browse-local', { method: 'POST', ...json({ path }) })
export const browseWebDAVVaultPath = (data: {
  webdav_url: string
  webdav_username?: string
  webdav_password?: string
  path?: string
}) => req<VaultPathBrowseResult>('/vaults/browse-webdav', { method: 'POST', ...json(data) })
export const testWebDAVVault = (data: {
  webdav_url: string
  webdav_path?: string
  webdav_username?: string
  webdav_password?: string
}) => req<WebDAVTestResult>('/vaults/test-webdav', { method: 'POST', ...json(data) })

// ------------------------------------------------------------------
// Controlled Hosts
// ------------------------------------------------------------------
export interface Host {
  id: string
  name: string
  host: string
  port: number
  username: string
  auth_type: 'password' | 'key'
  credential_set: boolean
  proxy_url?: string
  proxy_url_set?: boolean
  description: string
  tags: string[]
  safe_mode: boolean
  /** @deprecated 历史三级枚举，仅用于兼容存量数据；展示请走 resolveHostProfile。 */
  security_mode?: HostSecurityMode
  security_profile: HostSecurityProfile
  timeout_seconds: number
  status: 'active' | 'inactive' | 'error'
  os_info?: string
  created_at: string
  updated_at: string
}

export interface HostCreate {
  name: string
  host: string
  port?: number
  username: string
  auth_type?: 'password' | 'key'
  credential?: string
  proxy_url?: string
  description?: string
  tags?: string[]
  safe_mode?: boolean
  security_mode?: HostSecurityMode
  security_profile?: HostSecurityProfile
  timeout_seconds?: number
}

export interface HostUpdate extends Partial<HostCreate> {}
export interface TestHostResult {
  ok: boolean
  message?: string
  os_info?: string
  latency_ms?: number
}

export const listHosts = () => req<Host[]>('/hosts')
export const getHost = (id: string) => req<Host>(`/hosts/${id}`)
export const createHost = (data: HostCreate) => req<Host>('/hosts', { method: 'POST', ...json(data) })
export const updateHost = (id: string, data: HostUpdate) =>
  req<Host>(`/hosts/${id}`, { method: 'PUT', ...json(data) })
export const deleteHost = (id: string) => req<void>(`/hosts/${id}`, { method: 'DELETE' })
export const testHostConnection = (id: string) =>
  req<TestHostResult>(`/hosts/${id}/test`, { method: 'POST' })

// ------------------------------------------------------------------
// MCP External Access Credentials
// ------------------------------------------------------------------
export const listMcpCredentials = () => req<McpCredentialPublicView[]>('/mcp/credentials')
export const createMcpCredential = (data: McpCredentialCreateInput) =>
  req<McpCredentialCreateResponse>('/mcp/credentials', { method: 'POST', ...json(data) })
export const updateMcpCredential = (id: string, data: McpCredentialUpdateInput) =>
  req<McpCredentialPublicView>(`/mcp/credentials/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    ...json(data),
  })
export const deleteMcpCredential = (id: string) =>
  req<void>(`/mcp/credentials/${encodeURIComponent(id)}`, { method: 'DELETE' })

export interface ApprovalRespondResult {
  id: string
  status: 'approved' | 'rejected'
  decision_scope?: 'once' | 'session' | null
  command: string
  host_id: string
}

export type HostApprovalDecision = 'approve_once' | 'approve_session' | 'reject'

export interface HostApprovalRespondPayload {
  decision?: HostApprovalDecision
  approved?: boolean
  reason?: string
}

/** 三态审批响应；`payload` 也兼容旧版布尔值 `approved`。 */
export const respondHostApproval = (
  approvalId: string,
  payload: HostApprovalRespondPayload | boolean,
) => {
  const body: HostApprovalRespondPayload =
    typeof payload === 'boolean' ? { approved: payload } : payload
  return req<ApprovalRespondResult>(`/hosts/approvals/${approvalId}/respond`, {
    method: 'POST',
    ...json(body),
  })
}

// ------------------------------------------------------------------
// Logs
// ------------------------------------------------------------------
export const logsApi = {
  listHostAudits: (params?: {
    host_id?: string
    channel?: HostChannelKey
    risk_tier?: OperationRiskTier
    verdict?: HostAuditVerdict
    search?: string
    limit?: number
    offset?: number
  }) => {
    const q = new URLSearchParams()
    if (params?.host_id) q.set('host_id', params.host_id)
    if (params?.channel) q.set('channel', params.channel)
    if (params?.risk_tier) q.set('risk_tier', params.risk_tier)
    if (params?.verdict) q.set('verdict', params.verdict)
    if (params?.search) q.set('search', params.search)
    if (params?.limit) q.set('limit', String(params.limit))
    if (params?.offset) q.set('offset', String(params.offset))
    const queryStr = q.toString() ? `?${q.toString()}` : ''
    return req<HostAuditLogsResponse>(`/logs/hosts${queryStr}`)
  },
  clearHostAudits: (hostId?: string) => {
    const q = new URLSearchParams()
    if (hostId) q.set('host_id', hostId)
    const queryStr = q.toString() ? `?${q.toString()}` : ''
    return req<void>(`/logs/hosts${queryStr}`, { method: 'DELETE' })
  },
  getQQBotStatus: () => req<QQBotStatusResponse>('/logs/qqbot/status'),
  listQQBotEvents: (params?: { category?: string; level?: string; limit?: number; offset?: number }) => {
    const q = new URLSearchParams()
    if (params?.category) q.set('category', params.category)
    if (params?.level) q.set('level', params.level)
    if (params?.limit) q.set('limit', String(params.limit))
    if (params?.offset) q.set('offset', String(params.offset))
    const queryStr = q.toString() ? `?${q.toString()}` : ''
    return req<QQBotEventsResponse>(`/logs/qqbot/events${queryStr}`)
  },
  clearQQBotEvents: (category?: string) => {
    const q = new URLSearchParams()
    if (category) q.set('category', category)
    const queryStr = q.toString() ? `?${q.toString()}` : ''
    return req<void>(`/logs/qqbot/events${queryStr}`, { method: 'DELETE' })
  },
  getSystemLogs: (params?: { lines?: number; level?: string; search?: string }) => {
    const q = new URLSearchParams()
    if (params?.lines) q.set('lines', String(params.lines))
    if (params?.level) q.set('level', params.level)
    if (params?.search) q.set('search', params.search)
    const queryStr = q.toString() ? `?${q.toString()}` : ''
    return req<SystemLogsResponse>(`/logs/system${queryStr}`)
  },
  getSystemLogDownloadUrl: () => `${BASE}/logs/system/download`,
}

// ------------------------------------------------------------------
// Health & System Info
// ------------------------------------------------------------------
export interface HealthStatus {
  status: string
  runtime: string
  version: string
}

export const getHealth = () => req<HealthStatus>('/health')

