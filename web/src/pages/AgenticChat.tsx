import { Button } from '@/components/ui/button'
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useNavigate, useParams } from 'react-router-dom'
import ReactMarkdown from 'react-markdown'
import type { Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Badge } from '@/components/ui/badge'
import {
  Activity,
  Check,
  Copy,
  AlertCircle,
  Bot,
  BookOpen,
  ChevronDown,
  ChevronUp,
  Clock3,
  Coins,
  Pencil,
  Plus,
  ArrowUp,
  RotateCcw,
  Sparkles,
  Square,
  Trash2,
  Wrench,
  BrainCircuit,
  Cpu,
  Database,
  Globe,
  Search,
  Server,
  Terminal,
  MessageSquarePlus,
} from 'lucide-react'
import * as api from '@/api'
import type {
  AgentTraceSpan,
  AgentTraceSummary,
  Message,
  Source,
  OperationRiskTier,
  HostApprovalDecision,
} from '@/api'
import {
  MentionAutocompletePopover,
  extractActivatedMentionIds,
  useMentionAutocomplete,
  type MentionTarget,
} from '@/components/MentionAutocompletePopover'
import { PROFILE_LABEL as HOST_PROFILE_LABEL, resolveHostProfile, riskTierMeta } from '@/lib/host-security'

const mdComponents: Components = {
  p: ({ children }) => <p className="mb-3 leading-7 last:mb-0">{children}</p>,
  ul: ({ children }) => <ul className="list-disc pl-5 mb-3 space-y-1">{children}</ul>,
  ol: ({ children }) => <ol className="list-decimal pl-5 mb-3 space-y-1">{children}</ol>,
  li: ({ children }) => <li className="leading-7">{children}</li>,
  code: ({ className, children, node: _node, ...props }) => {
    const isInline = !className
    return isInline ? (
      <code className="bg-muted text-foreground px-1.5 py-0.5 rounded font-mono text-[13px]" {...props}>
        {children}
      </code>
    ) : (
      <code className="block text-sm" {...props}>
        {children}
      </code>
    )
  },
  pre: ({ children }) => (
    <pre className="my-3 overflow-x-auto rounded-lg bg-zinc-950 p-4 text-xs text-zinc-100 dark:bg-zinc-900 border border-border">
      {children}
    </pre>
  ),
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noopener noreferrer" className="text-primary underline hover:opacity-80">
      {children}
    </a>
  ),
  blockquote: ({ children }) => (
    <blockquote className="border-l-2 border-primary/40 pl-4 italic text-muted-foreground my-3">
      {children}
    </blockquote>
  ),
  table: ({ children }) => (
    <div className="my-3 overflow-x-auto rounded-lg border border-border">
      <table className="w-full text-xs text-left border-collapse">{children}</table>
    </div>
  ),
  thead: ({ children }) => (
    <thead className="bg-muted/60 text-foreground font-semibold border-b border-border">
      {children}
    </thead>
  ),
  tbody: ({ children }) => (
    <tbody className="divide-y divide-border/60">{children}</tbody>
  ),
  tr: ({ children }) => (
    <tr className="hover:bg-muted/30 transition-colors">{children}</tr>
  ),
  th: ({ children }) => (
    <th className="px-3 py-2 text-xs font-semibold text-foreground border-r border-border/40 last:border-r-0">
      {children}
    </th>
  ),
  td: ({ children }) => (
    <td className="px-3 py-2 text-xs text-foreground/90 border-r border-border/40 last:border-r-0 whitespace-pre-wrap">
      {children}
    </td>
  ),
}

const TOOL_CN_MAP: Record<string, string> = {
  kb_search: '检索知识库内容',
  kb_read: '查看知识库文档全文',
  host_exec: '远程执行受控命令',
  host_read_log: '读取主机日志文件末尾',
  web_search: '互联网网页检索',
  web_fetch: '抓取网页正文内容',
  delegate_subagent: '委派子智能体深入处理 (Subagent)',
  delegate_to_knowledge_agent: '委派知识库专家 (KnowledgeAgent)',
  delegate_to_host_agent: '委派主机运维专家 (HostAgent)',
  delegate_to_web_agent: '委派联网检索 (WebAgent)',
  list_knowledge_bases: '查询可用知识库',
  activate_knowledge_base: '激活知识库',
  search_knowledge_base: '检索知识库内容',
  read_knowledge_document: '查看知识库文档全文',
  list_hosts: '查询可用远程主机',
  activate_host: '激活受控主机',
  run_host_command: '远程执行受控命令',
  read_host_log_tail: '读取主机日志文件末尾',
}

function getToolDisplayName(name?: string): string {
  if (!name) return '系统处理'
  return TOOL_CN_MAP[name] || name
}

function getToolIcon(name?: string) {
  if (name === 'delegate_subagent') return <BrainCircuit className="w-3.5 h-3.5 text-purple-500" />
  if (name === 'delegate_to_knowledge_agent') return <Database className="w-3.5 h-3.5 text-blue-500" />
  if (name === 'delegate_to_host_agent') return <Server className="w-3.5 h-3.5 text-indigo-500" />
  if (name === 'delegate_to_web_agent' || name === 'web_search' || name === 'web_fetch') {
    return <Globe className="w-3.5 h-3.5 text-sky-500" />
  }
  if (name === 'list_knowledge_bases') return <Database className="w-3.5 h-3.5 text-blue-500" />
  if (name === 'activate_knowledge_base') return <Database className="w-3.5 h-3.5 text-emerald-500" />
  if (name === 'search_knowledge_base' || name === 'kb_search') return <Search className="w-3.5 h-3.5 text-amber-500" />
  if (name === 'read_knowledge_document' || name === 'kb_read') return <BookOpen className="w-3.5 h-3.5 text-emerald-500" />
  if (name === 'list_hosts') return <Server className="w-3.5 h-3.5 text-indigo-500" />
  if (name === 'activate_host') return <Server className="w-3.5 h-3.5 text-emerald-500" />
  if (name === 'get_host_info') return <Activity className="w-3.5 h-3.5 text-emerald-500" />
  if (name === 'run_host_command' || name === 'host_exec') return <Terminal className="w-3.5 h-3.5 text-sky-500" />
  if (name === 'read_host_log_tail' || name === 'host_read_log') return <Terminal className="w-3.5 h-3.5 text-teal-500" />
  return <Wrench className="w-3.5 h-3.5 text-muted-foreground" />
}

function formatDuration(ms?: number | null): string | null {
  if (ms === undefined || ms === null || isNaN(ms)) return null
  const s = ms / 1000
  return s < 0.1 ? `${s.toFixed(2)}s` : `${s.toFixed(1)}s`
}

/** 顶层包装 span（非具体请求或工具动作），不参与过程分段。 */
const ROOT_AGENT_SPAN_NAMES = new Set(['Memoria AI Agent', 'Orchestrator'])

function isRootAgentSpan(span: AgentTraceSpan): boolean {
  return span.type === 'agent' && !span.parent_id && ROOT_AGENT_SPAN_NAMES.has(span.name)
}

/** 一次模型生成请求（及其后紧随的工具调用）在统一过程卡中的一个分段。 */
interface ProcessSegment {
  key: string
  model?: string
  durationMs?: number | null
  usage?: AgentTraceSpan['usage']
  inputContext?: unknown
  thinking?: string
  /** 中途过渡文本：仅当该次请求触发了工具调用（或子智能体视图）时才在分段内渲染。 */
  text?: string
  toolSpans: AgentTraceSpan[]
  live: boolean
}

/** 按模型请求分段：`generation` 开新段，其后紧随的 `tool` 归入当前段。 */
function buildProcessSegments(
  spans: AgentTraceSpan[] | undefined,
  options: { includeAllText?: boolean } = {},
): ProcessSegment[] {
  const drafts: Array<{ segment: ProcessSegment; hadToolCalls: boolean }> = []
  let current: { segment: ProcessSegment; hadToolCalls: boolean } | null = null

  for (const span of spans ?? []) {
    if (isRootAgentSpan(span)) continue
    if (span.type === 'generation') {
      const data = (span.data ?? {}) as Record<string, any>
      const output =
        data.output && typeof data.output === 'object' && !Array.isArray(data.output)
          ? (data.output as Record<string, any>)
          : {}
      const thinking =
        typeof output.thought === 'string' && output.thought.trim()
          ? output.thought
          : span.reasoning || undefined
      const content =
        typeof output.content === 'string' && output.content.trim() ? output.content : undefined
      current = {
        segment: {
          key: span.id || `gen_${drafts.length}`,
          model: span.name || undefined,
          durationMs: span.duration_ms ?? null,
          usage: span.usage ?? output.usage ?? data.details?.usage ?? null,
          inputContext: data.input,
          thinking,
          text: content,
          toolSpans: [],
          live: !span.ended_at,
        },
        hadToolCalls: Array.isArray(output.tool_calls) && output.tool_calls.length > 0,
      }
      drafts.push(current)
    } else if (current) {
      current.segment.toolSpans.push(span)
    } else {
      // 兼容仅有工具/兜底数据而无 generation span 的历史或合成消息：归入保底分段。
      current = {
        segment: { key: `lead_${drafts.length}`, toolSpans: [span], live: false },
        hadToolCalls: false,
      }
      drafts.push(current)
    }
  }

  const visible: ProcessSegment[] = []
  for (const { segment, hadToolCalls } of drafts) {
    const hasToolCalls = hadToolCalls || segment.toolSpans.length > 0
    const text = hasToolCalls || options.includeAllText ? segment.text : undefined
    const hasMeta = Boolean(
      segment.model ||
        segment.usage ||
        (segment.durationMs ?? 0) > 0 ||
        (segment.inputContext !== undefined && segment.inputContext !== null),
    )
    // 既无元信息也无任何内容的分段直接丢弃，绝不渲染空段或空白占位。
    if (!hasMeta && !segment.thinking && !text && segment.toolSpans.length === 0) continue
    visible.push({ ...segment, text })
  }
  return visible
}

/** 合并分段与历史兜底思考文本（无任何 generation span 的旧数据仍不丢思考内容）。 */
function buildMessageSegments(
  spans: AgentTraceSpan[] | undefined,
  fallbackThought?: string,
  live = false,
): ProcessSegment[] {
  const segments = buildProcessSegments(spans)
  if (fallbackThought && !segments.some((s) => s.thinking)) {
    segments.push({ key: 'fallback_thought', thinking: fallbackThought, toolSpans: [], live })
  }
  return segments
}

function processStats(spans: AgentTraceSpan[] | undefined, summary?: AgentTraceSummary | null) {
  const visible = (spans ?? []).filter((span) => !isRootAgentSpan(span))
  const summedTokens = visible.reduce((acc, span) => {
    const usage = span.usage ?? (span.data as any)?.usage
    return acc + (usage?.total_tokens || 0)
  }, 0)
  const summedDuration = visible.reduce((acc, span) => acc + (span.duration_ms || 0), 0)
  return {
    totalTokens: summary?.total_tokens ?? (summedTokens > 0 ? summedTokens : null),
    promptTokens: summary?.prompt_tokens ?? null,
    completionTokens: summary?.completion_tokens ?? null,
    durationMs: summary?.duration_ms ?? (summedDuration > 0 ? summedDuration : null),
    roundCount: visible.filter((span) => span.type === 'generation').length,
    toolCount: visible.filter((span) => span.type === 'tool').length,
  }
}

/** 统一「思考与执行过程」折叠总卡：在途展开、落定自动收起，内容按模型请求分段。 */
function ProcessTimeline({
  segments,
  isInFlight,
  stats,
}: {
  segments: ProcessSegment[]
  isInFlight: boolean
  stats: ReturnType<typeof processStats>
}) {
  const [expanded, setExpanded] = useState(isInFlight)
  const wasInFlightRef = useRef(isInFlight)
  useEffect(() => {
    // 在途 → 落定：自动收起为单行摘要顶栏（之后仍可随时手动点开回看）。
    if (wasInFlightRef.current && !isInFlight) setExpanded(false)
    wasInFlightRef.current = isInFlight
  }, [isInFlight])

  const duration = formatDuration(stats.durationMs && stats.durationMs > 0 ? stats.durationMs : null)
  const summaryParts: string[] = []
  if (stats.roundCount > 0) summaryParts.push(`${stats.roundCount} 轮推理`)
  if (stats.toolCount > 0) summaryParts.push(`${stats.toolCount} 次工具调用`)

  return (
    <div
      data-testid="process-card"
      className="rounded-lg border border-border bg-muted/30 text-xs overflow-hidden"
    >
      <button
        data-testid="process-card-toggle"
        onClick={() => setExpanded((v) => !v)}
        className="w-full flex items-center justify-between px-3 py-2 text-muted-foreground hover:bg-muted/50 font-medium transition-colors"
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <Activity
            className={`w-3.5 h-3.5 text-primary flex-shrink-0 ${isInFlight ? 'animate-pulse' : ''}`}
          />
          <span className="flex-shrink-0">思考与执行过程</span>
          {summaryParts.length > 0 && (
            <span className="text-[11px] font-normal text-muted-foreground truncate">
              {summaryParts.join(' · ')}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          {stats.totalTokens !== null && stats.totalTokens !== undefined && (
            <span
              className="text-[11px] font-normal text-muted-foreground flex items-center gap-1 bg-muted/60 px-1.5 py-0.5 rounded"
              title={`Prompt: ${stats.promptTokens ?? '-'}, Completion: ${stats.completionTokens ?? '-'}`}
            >
              <Coins className="w-3 h-3 text-amber-500" />
              <span>{stats.totalTokens.toLocaleString()} tokens</span>
            </span>
          )}
          {duration && (
            <span className="text-[11px] font-normal text-muted-foreground flex items-center gap-0.5">
              <Clock3 className="w-3 h-3" />
              {duration}
            </span>
          )}
          {expanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
        </div>
      </button>
      {expanded && (
        // 容器不设左右内边距：分段分隔线才能贯通整张卡片的左右边缘。
        <div data-testid="process-card-body" className="border-t border-border">
          <ProcessSegments segments={segments} />
        </div>
      )}
    </div>
  )
}

/** 按请求分段的过程视图：主会话过程总卡与子智能体内部轨迹共用同一套渲染。 */
function ProcessSegments({ segments }: { segments: ProcessSegment[] }) {
  return (
    <>
      {segments.map((segment, index) => (
        <Fragment key={segment.key}>
          {index > 0 && <div data-testid="process-segment-divider" className="border-t border-border/70" />}
          <ProcessSegmentItem segment={segment} />
        </Fragment>
      ))}
    </>
  )
}

function ProcessSegmentItem({ segment }: { segment: ProcessSegment }) {
  const [contextOpen, setContextOpen] = useState(false)
  const usage = segment.usage
  const duration = formatDuration(segment.durationMs ?? null)
  const inputContext = segment.inputContext
  const hasContext = Array.isArray(inputContext)
    ? inputContext.length > 0
    : inputContext !== undefined && inputContext !== null && inputContext !== ''

  return (
    <div data-testid="process-segment" className="px-3 py-2.5 space-y-2">
      {/* 1. 段首轻量元信息栏与按需上下文抽屉 */}
      <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <div className="flex items-center gap-1.5 min-w-0">
          <Cpu className="w-3 h-3 flex-shrink-0 text-muted-foreground/80" />
          <span className="truncate font-mono">{segment.model || 'LLM'}</span>
          {segment.live && (
            <span className="inline-flex items-center gap-1 text-primary/80 flex-shrink-0 animate-pulse">
              <Sparkles className="w-3 h-3" />
              <span>生成中</span>
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          {usage?.total_tokens !== undefined && usage?.total_tokens !== null && (
            <span className="font-mono">{usage.total_tokens.toLocaleString()} tokens</span>
          )}
          {duration && (
            <span className="flex items-center gap-0.5">
              <Clock3 className="w-3 h-3" />
              {duration}
            </span>
          )}
          {hasContext && (
            <button
              data-testid="process-context-toggle"
              onClick={() => setContextOpen((v) => !v)}
              className="text-primary/80 hover:text-primary underline-offset-2 hover:underline"
            >
              {contextOpen ? '收起上下文' : '查看上下文'}
            </button>
          )}
        </div>
      </div>

      {contextOpen && (
        <div data-testid="process-context-drawer" className="space-y-1.5">
          {usage && (
            <div className="flex items-center gap-3 flex-wrap text-[11px] text-muted-foreground bg-muted/40 p-2 rounded border border-border/40">
              <span>
                输入 (Prompt):{' '}
                <strong className="font-mono text-foreground">{usage.prompt_tokens ?? '-'}</strong>
              </span>
              <span>
                输出 (Completion):{' '}
                <strong className="font-mono text-foreground">
                  {usage.completion_tokens ?? '-'}
                </strong>
              </span>
              <span>
                总计 (Total):{' '}
                <strong className="font-mono text-foreground">{usage.total_tokens ?? '-'}</strong>
              </span>
            </div>
          )}
          <pre className="p-2 rounded bg-zinc-950 text-zinc-200 text-[11px] font-mono overflow-x-auto whitespace-pre-wrap max-h-48">
            {typeof inputContext === 'string' ? inputContext : JSON.stringify(inputContext, null, 2)}
          </pre>
        </div>
      )}

      {/* 2. 模型思考：主色左竖线导轨 + 弱化灰字 */}
      {segment.thinking && (
        <div data-testid="process-thinking" className="border-l-2 border-primary/40 pl-3">
          <div className="flex items-center gap-1 text-[11px] text-primary/80 mb-1">
            <Sparkles className="w-3 h-3" />
            <span>模型思考</span>
          </div>
          <div className="text-muted-foreground whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]">
            {segment.thinking}
          </div>
        </div>
      )}

      {/* 3. 中途过渡文本：无左竖线 + 高对比正文色 + 完整 GFM Markdown */}
      {segment.text && (
        <div data-testid="process-mid-text" className="text-foreground [overflow-wrap:anywhere]">
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={mdComponents}>
            {segment.text}
          </ReactMarkdown>
        </div>
      )}

      {/* 4. 工具调用交互子卡片 */}
      {segment.toolSpans.length > 0 && (
        <div className="space-y-1.5">
          {segment.toolSpans.map((span, index) => (
            <TraceSpanCard key={span.id || index} span={span} />
          ))}
        </div>
      )}
    </div>
  )
}

/** 统一构造并提交审批决策请求，消除流式审批与历史审批回调中的三态分支重复。 */
function submitHostApprovalDecision(
  approvalId: string,
  decision: HostApprovalDecision,
  reason?: string,
) {
  if (decision === 'approve_once') return api.respondHostApproval(approvalId, true)
  if (decision === 'approve_session') return api.respondHostApproval(approvalId, { decision: 'approve_session' })
  return api.respondHostApproval(approvalId, { decision: 'reject', reason })
}

interface HostApprovalPrompt {
  approval_id: string
  tool_call_id?: string
  host_id: string
  host_name: string
  command: string
  risk_tier?: OperationRiskTier
  action_signature?: string | null
}

interface StreamingAssistantState {
  thought: string
  thoughtExpanded: boolean
  traces: AgentTraceSpan[]
  answer: string
  isStreaming: boolean
  /** 同一轮可能并发触发多个 host_exec 审批，必须按队列保存，不能只留最后一个。 */
  pendingApprovals: HostApprovalPrompt[]
  retryStatus?: string
  error?: string
}

/** 一路流式运行只属于它自己的会话：切走时不能继续渲染在别人的会话里。 */
interface ActiveStream {
  sessionId: string
  state: StreamingAssistantState
}

export function AgenticChat() {
  const navigate = useNavigate()
  const { sessionId } = useParams<{ sessionId: string }>()
  const activeSessionId = sessionId || null
  useEffect(() => {
    currentSessionIdRef.current = activeSessionId
  }, [activeSessionId])
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState('')
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null)
  const [editingTitle, setEditingTitle] = useState('')
  // 会话 id 未知时（新会话首次提交前）用空串作为归属。
  const [activeStream, setActiveStream] = useState<ActiveStream | null>(null)
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null)
  const [editingContent, setEditingContent] = useState('')
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null)

  const messagesContainerRef = useRef<HTMLDivElement>(null)
  const messagesEndRef = useRef<HTMLDivElement>(null)
  // 用户手动上滚查看历史时解除底部锁定，避免轮询或流式增量把视口强行拉回底部。
  const stickToBottomRef = useRef(true)
  // 已点击过允许/拒绝的审批 ID：防止轮询在途响应或重复事件把已处理的审批卡片再次弹出来。
  const respondedApprovalIdsRef = useRef<Set<string>>(new Set())
  const abortControllerRef = useRef<AbortController | null>(null)
  const currentSendingTextRef = useRef<string>('')
  const currentUserMsgIdRef = useRef<string | null>(null)
  const currentTempUserMsgIdRef = useRef<string | null>(null)
  const currentSessionIdRef = useRef<string | null>(null)
  // 当前页面正在展示的会话：异步回调回来时用它判断消息列表是否还属于同一个会话。
  const viewedSessionIdRef = useRef<string | null>(activeSessionId)
  useEffect(() => {
    viewedSessionIdRef.current = activeSessionId
  }, [activeSessionId])
  const isStoppingRef = useRef(false)

  const { data: sessions = [], refetch: refetchSessions } = useQuery({
    queryKey: ['agent-sessions'],
    queryFn: api.listAgentSessions,
  })

  const { data: availableModels = [] } = useQuery({
    queryKey: ['available-models'],
    queryFn: api.listAvailableModels,
  })

  const { data: kbs = [] } = useQuery({
    queryKey: ['kbs'],
    queryFn: api.listKBs,
  })

  const { data: hosts = [] } = useQuery({
    queryKey: ['hosts'],
    queryFn: api.listHosts,
  })

  const { data: settings } = useQuery({
    queryKey: ['settings'],
    queryFn: api.getSettings,
  })

  const [modelProvider, setModelProvider] = useState<string>('default')
  const [modelId, setModelId] = useState<string>('')
  const lastDefaultModelRef = useRef<string | null>(null)
  const [thinkingLevel, setThinkingLevel] = useState<api.ThinkingLevel>('medium')
  // 会话已激活的知识库/主机不再由前端勾选维护：仅按 `@` 增量激活，联网搜索为唯一可切换偏好。
  const [webSearch, setWebSearch] = useState(false)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  // `@` 提及候选：知识库 + 受控主机（主机副标题仅展示描述/画像，绝不暴露连接标识）。
  const mentionTargets = useMemo<MentionTarget[]>(
    () => [
      ...kbs.map((kb) => ({
        id: kb.id,
        kind: 'kb' as const,
        name: kb.name,
        subtitle: kb.description || (kb.type === 'vault' ? '外部仓库 (Vault)' : '文件知识库'),
        keywords: [kb.description ?? ''],
      })),
      ...hosts.map((host) => {
        const profileLabel = HOST_PROFILE_LABEL[resolveHostProfile(host)]
        return {
          id: host.id,
          kind: 'host' as const,
          name: host.name,
          subtitle: host.description || `安全画像：${profileLabel}`,
          keywords: [...(host.tags ?? []), profileLabel],
        }
      }),
    ],
    [kbs, hosts],
  )

  const mention = useMentionAutocomplete({
    textareaRef: inputRef,
    value: input,
    onChange: setInput,
    targets: mentionTargets,
  })

  // 模型以系统设置为准（会话不固持模型）：默认模型一变，页面立刻跟随，
  // 否则老会话重发时会把会话里过时的模型原样传回后端。
  useEffect(() => {
    if (!settings?.llm_model) return
    const next = `${settings.default_provider || 'default'}::${settings.llm_model}`
    if (lastDefaultModelRef.current === next) return
    lastDefaultModelRef.current = next
    setModelProvider(settings.default_provider || 'default')
    setModelId(settings.llm_model)
    if (settings.default_thinking_level) {
      setThinkingLevel(settings.default_thinking_level)
    }
  }, [settings])

  // Sync conversation config when switching active session
  useEffect(() => {
    if (!activeSessionId) {
      setWebSearch(false)
      return
    }
    const activeSess = sessions.find((s) => s.id === activeSessionId)
    if (activeSess) {
      if (activeSess.thinkingLevel) setThinkingLevel(activeSess.thinkingLevel)
      setWebSearch(activeSess.scope?.webSearch ?? false)
    }
  }, [activeSessionId, sessions])

  const persistConversationConfig = async (patch: {
    modelProvider?: string
    modelId?: string
    thinkingLevel?: api.ThinkingLevel
    scope?: Partial<api.ConversationScope>
  }) => {
    if (!activeSessionId) return
    try {
      await api.updateAgentSession(activeSessionId, patch)
      refetchSessions()
    } catch (err) {
      console.error('Failed to update conversation config:', err)
    }
  }

  // 切换联网搜索只 PATCH `{ scope: { webSearch } }`，后端保持既有 kbIds / hostIds / 动态授权不变。
  const toggleWebSearchScope = () => {
    const next = !webSearch
    setWebSearch(next)
    void persistConversationConfig({ scope: { webSearch: next } })
  }

  // Listen to global new chat event from sidebar
  useEffect(() => {
    const handleGlobalNewChat = () => {
      setMessages([])
      setInput('')
      mention.clearSelected()
      setActiveStream(null)
      navigate('/agentic-chat')
    }
    window.addEventListener('memoria:new-chat', handleGlobalNewChat)
    return () => window.removeEventListener('memoria:new-chat', handleGlobalNewChat)
  }, [navigate])

  // 离开页面时断开事件流（只断开本地监听，服务端的运行继续，回来后靠轮询接上）。
  // 之前不清理，每离开一次就留一条挂着的 SSE 连接。
  useEffect(() => () => {
    abortControllerRef.current?.abort()
    abortControllerRef.current = null
  }, [])

  // 切换会话时清空草稿并恢复底部跟随，避免把 A 会话没发出去的内容发进 B 会话。
  useEffect(() => {
    setInput('')
    mention.clearSelected()
    stickToBottomRef.current = true
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSessionId])

  const sanitizePolledMessages = (msgs: Message[]): Message[] =>
    msgs.map((m) => {
      if (m.status !== 'pending_approval') return m
      const rawList: Array<Record<string, any>> = Array.isArray(m.metadata?.pending_approvals)
        ? m.metadata!.pending_approvals
        : m.metadata?.approval_id
          ? [m.metadata]
          : []
      const remaining = rawList.filter(
        (item) => item?.approval_id && !respondedApprovalIdsRef.current.has(String(item.approval_id)),
      )
      if (remaining.length === 0) {
        return { ...m, status: 'streaming', metadata: undefined }
      }
      const first = remaining[0]
      return {
        ...m,
        metadata: {
          ...m.metadata,
          ...first,
          pending_approvals: remaining,
        },
      }
    })

  // Load messages for current session & poll if background task is streaming
  useEffect(() => {
    // 切会话先清空：否则上一个会话的消息会一直挂在新会话里，直到自己的 fetch 回来。
    // 但若是从「新对话」(session_id='') 刚提交并在 init 中拿到新 activeSessionId 跳转过来，
    // 保留当前乐观插入的用户消息，避免跳转瞬间消息列表闪空。
    setMessages((prev) =>
      activeSessionId &&
      currentSessionIdRef.current === activeSessionId &&
      prev.length > 0 &&
      prev.every((m) => !m.session_id || m.session_id === activeSessionId)
        ? prev.map((m) => (m.session_id ? m : { ...m, session_id: activeSessionId }))
        : [],
    )
    setEditingMessageId(null)
    setEditingContent('')
    if (!activeSessionId) {
      return
    }
    let isMounted = true
    let pollTimer: any = null

    const fetchAndCheckStatus = async () => {
      try {
        const rawMsgs = await api.getAgentMessages(activeSessionId)
        if (!isMounted) return
        const msgs = sanitizePolledMessages(rawMsgs)
        setMessages((prev) => {
          if (
            msgs.length === 0 &&
            currentSessionIdRef.current === activeSessionId &&
            prev.some((m) => m.id.startsWith('temp-'))
          ) {
            return prev
          }
          return msgs
        })

      const lastMsg = msgs[msgs.length - 1]
        if (lastMsg && lastMsg.role === 'assistant' && (lastMsg.status === 'streaming' || lastMsg.status === 'pending_approval' || (lastMsg.status === 'approved' && !lastMsg.content))) {
        pollTimer = setTimeout(fetchAndCheckStatus, 1500)
      }
      } catch (err) {
        console.error('Failed to fetch agent messages:', err)
      }
    }

    fetchAndCheckStatus()

    return () => {
      isMounted = false
      if (pollTimer) clearTimeout(pollTimer)
    }
  }, [activeSessionId])

  const handleMessagesScroll = () => {
    const el = messagesContainerRef.current
    if (!el) return
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 64
    stickToBottomRef.current = atBottom
  }

  useEffect(() => {
    if (!stickToBottomRef.current) return
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages, activeStream])

  // 只有当前会话自己的运行才算「本页正在响应」。
  const streamState = activeStream && activeStream.sessionId === (activeSessionId ?? '') ? activeStream.state : null

  // Prevent accidental navigation/refresh during streaming or pending approval
  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (streamState?.isStreaming || (streamState?.pendingApprovals?.length ?? 0) > 0) {
        e.preventDefault()
        e.returnValue = ''
      }
    }
    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => window.removeEventListener('beforeunload', handleBeforeUnload)
  }, [streamState])

  const handleCreateSession = () => {
    setMessages([])
    setInput('')
    mention.clearSelected()
    setActiveStream(null)
    navigate('/agentic-chat')
  }

  const handleDeleteSession = async (id: string) => {
    try {
      await api.deleteAgentSession(id)
      await refetchSessions()
      if (activeSessionId === id) {
        const remaining = sessions.filter((s) => s.id !== id)
        const nextId = remaining.length > 0 ? remaining[0].id : null
        navigate(nextId ? `/agentic-chat/${encodeURIComponent(nextId)}` : '/agentic-chat', { replace: true })
      }
    } catch (e) {
      console.error(e)
    }
  }

  const handleRenameSession = async (id: string) => {
    if (!editingTitle.trim()) {
      setEditingSessionId(null)
      return
    }
    try {
      await api.updateAgentSession(id, { title: editingTitle.trim() })
      await refetchSessions()
      setEditingSessionId(null)
      setEditingTitle('')
    } catch (e) {
      console.error(e)
    }
  }

  const executeAgentStream = async (
    text: string,
    targetSessionId?: string,
    userMsgId?: string,
    activated?: { kbIds: string[]; hostIds: string[] },
  ) => {
    currentSendingTextRef.current = text
    if (userMsgId) currentTempUserMsgIdRef.current = userMsgId
    currentUserMsgIdRef.current = null
    const abortController = new AbortController()
    abortControllerRef.current = abortController

    // 先归到目标会话（新会话尚未分配 id 时用空串），init 拿到真实 id 后再改归属。
    let streamOwner = targetSessionId || activeSessionId || ''
    const isNewConversation = !targetSessionId && !activeSessionId
    stickToBottomRef.current = true
    setActiveStream({
      sessionId: streamOwner,
      state: { thought: '', thoughtExpanded: true, traces: [], answer: '', isStreaming: true, pendingApprovals: [] },
    })
    const updateStream = (updater: (prev: StreamingAssistantState) => StreamingAssistantState | null) => {
      setActiveStream((prev) => {
        if (!prev) return null
        const next = updater(prev.state)
        return next ? { sessionId: prev.sessionId, state: next } : null
      })
    }

    let currentSessionId = targetSessionId || activeSessionId || undefined
    currentSessionIdRef.current = currentSessionId || null
    try {
      for await (const event of api.streamAgentChat(text, currentSessionId, abortController.signal, {
        modelProvider,
        modelId: modelId || settings?.llm_model,
        thinkingLevel,
        // 普通发送不再覆盖式回传 kbIds / hostIds；新建会话仅带 webSearch 初始偏好。
        scope: isNewConversation ? { webSearch } : undefined,
        activateKbIds: activated && activated.kbIds.length > 0 ? activated.kbIds : undefined,
        activateHostIds: activated && activated.hostIds.length > 0 ? activated.hostIds : undefined,
      })) {
        if (event.type === 'init') {
          if (event.user_message_id) {
            currentUserMsgIdRef.current = event.user_message_id
          }
          if (event.session_id && event.session_id !== streamOwner) {
            currentSessionId = event.session_id
            currentSessionIdRef.current = event.session_id
            // 归属必须和路由同步改，否则跳转后自己的气泡会立刻消失。
            streamOwner = event.session_id
            setActiveStream((prev) => (prev ? { ...prev, sessionId: event.session_id! } : null))
            navigate(`/agentic-chat/${encodeURIComponent(event.session_id)}`, { replace: true })
            refetchSessions()
          }
        } else if (event.type === 'thought_delta') {
          updateStream((prev) => ({
            ...prev,
            thought: event.replace ? (event.delta || '') : prev.thought + (event.delta || ''),
            retryStatus: undefined,
          }))
        } else if (event.type === 'retry_status') {
          updateStream((prev) => ({
            ...prev,
            retryStatus:
              event.phase === 'start'
                ? `模型连接异常${event.detail ? ` (${event.detail})` : ''}，正在自动重试 (第 ${event.retry_attempt ?? 1} 次)...`
                : undefined,
          }))
        } else if (event.type === 'trace_span') {
          if (event.span) {
            const span = event.span
            updateStream((prev) => {
              const existingIndex = prev.traces.findIndex((s) => s.id === span.id)
              const updatedTraces = [...prev.traces]
              if (existingIndex >= 0) {
                const prevSpan = updatedTraces[existingIndex]
                updatedTraces[existingIndex] = {
                  ...prevSpan,
                  ...span,
                  data:
                    prevSpan.data || span.data
                      ? { ...(prevSpan.data || {}), ...(span.data || {}) }
                      : undefined,
                }
              } else {
                updatedTraces.push(span)
              }
              const nextApprovals =
                event.phase === 'end'
                  ? prev.pendingApprovals.filter((a) => a.tool_call_id !== span.id)
                  : prev.pendingApprovals
              return { ...prev, traces: updatedTraces, pendingApprovals: nextApprovals }
            })
          }
        } else if (event.type === 'approval_required') {
          const approvalId = event.approval_id || ''
          if (approvalId && !respondedApprovalIdsRef.current.has(approvalId)) {
            updateStream((prev) => {
              if (prev.pendingApprovals.some((a) => a.approval_id === approvalId)) return prev
              return {
                ...prev,
                pendingApprovals: [
                  ...prev.pendingApprovals,
                  {
                    approval_id: approvalId,
                    tool_call_id: event.tool_call_id,
                    host_id: event.host_id || '',
                    host_name: event.host_name || event.host_id || '',
                    command: event.command || '',
                    risk_tier: event.risk_tier,
                    action_signature: event.action_signature ?? null,
                  },
                ],
              }
            })
          }
        } else if (event.type === 'answer_delta') {
          updateStream((prev) => ({
            ...prev,
            answer: event.replace ? (event.delta || '') : prev.answer + (event.delta || ''),
            retryStatus: undefined,
          }))
        } else if (event.type === 'done') {
          const finalId = event.session_id || currentSessionId
          if (event.session_id && event.session_id !== streamOwner) {
            streamOwner = event.session_id
            navigate(`/agentic-chat/${encodeURIComponent(event.session_id)}`, { replace: true })
            refetchSessions()
          }
          if (finalId) {
            const updatedMsgs = await api.getAgentMessages(finalId)
            // 用户可能已经切到别的会话，不要把 A 的消息灌进 B 的列表。
            if (viewedSessionIdRef.current === finalId) setMessages(sanitizePolledMessages(updatedMsgs))
          }
          setActiveStream(null)
          break
        } else if (event.type === 'error') {
          updateStream((prev) => ({ ...prev, isStreaming: false, error: event.detail || '处理失败' }))
          break
        }
      }
   } catch (err: any) {
     if (err.name === 'AbortError') {
       setActiveStream(null)
       return
     }
     updateStream((prev) => ({ ...prev, isStreaming: false, error: err.message || '请求发生错误' }))
   } finally {
     abortControllerRef.current = null
     currentSendingTextRef.current = ''
     currentTempUserMsgIdRef.current = null
     currentUserMsgIdRef.current = null
   }
 }

  const handleStopStream = async (e?: React.MouseEvent) => {
    if (e) {
      e.preventDefault()
      e.stopPropagation()
    }
    isStoppingRef.current = true
    setTimeout(() => {
      isStoppingRef.current = false
    }, 800)

    let textToRestore = currentSendingTextRef.current
    const tempId = currentTempUserMsgIdRef.current
    const userMsgId = currentUserMsgIdRef.current

    if (!textToRestore) {
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'user') {
          textToRestore = messages[i].content
          break
        }
      }
    }
    if (textToRestore) {
      setInput(textToRestore)
    }

    if (abortControllerRef.current) {
      abortControllerRef.current.abort()
      abortControllerRef.current = null
    }
    currentSendingTextRef.current = ''
    currentTempUserMsgIdRef.current = null
    currentUserMsgIdRef.current = null

    setMessages((prev) => {
      let cutoffIndex = -1
      if (userMsgId) {
        cutoffIndex = prev.findIndex((m) => m.id === userMsgId)
      }
      if (cutoffIndex < 0 && tempId) {
        cutoffIndex = prev.findIndex((m) => m.id === tempId)
      }
      if (cutoffIndex < 0) {
        for (let i = prev.length - 1; i >= 0; i--) {
          if (prev[i].role === 'user') {
            cutoffIndex = i
            break
          }
        }
      }
      if (cutoffIndex >= 0) {
        return prev.slice(0, cutoffIndex)
      }
      return prev.filter((m) => m.status !== 'streaming' && (!tempId || m.id !== tempId))
    })
    setActiveStream(null)

    const sessId = currentSessionIdRef.current || activeSessionId
    if (sessId) {
      try {
        await api.abortAgentSession(sessId, { rollback: true, message_id: userMsgId || undefined })
      } catch (err) {
        console.error('Abort agent session error:', err)
      }
      try {
        const msgs = await api.getAgentMessages(sessId)
        if (viewedSessionIdRef.current === sessId) setMessages(msgs)
      } catch (err) {
        console.error('Failed to reload messages after abort:', err)
      }
    }
  }

  const handleSend = async (e?: React.FormEvent) => {
    if (e) e.preventDefault()
    if (isStoppingRef.current) return
    const text = input.trim()
    if (!text || isResponding) return

    const userMsg: Message = {
      id: 'temp-' + Date.now(),
      session_id: activeSessionId || '',
      role: 'user',
      content: text,
      created_at: new Date().toISOString(),
      sources: [],
    }

    const activated = extractActivatedMentionIds(text, mentionTargets, mention.getSelectedTargets())
    setMessages((prev) => [...prev, userMsg])
    setInput('')
    mention.close()
    mention.clearSelected()
    await executeAgentStream(text, activeSessionId || undefined, userMsg.id, activated)
  }

  const handleCopy = (msgId: string, text: string) => {
    if (!text) return
    navigator.clipboard.writeText(text)
    setCopiedMessageId(msgId)
    setTimeout(() => setCopiedMessageId(null), 2000)
  }

  const handleEditAndResend = async (
    messageId: string,
    newContent: string,
    selectedMentions: MentionTarget[] = [],
  ) => {
    if (!activeSessionId || isResponding || !newContent.trim()) return
    setEditingMessageId(null)
    try {
      await api.truncateAgentSession(activeSessionId, { message_id: messageId, inclusive: true })
      const targetIdx = messages.findIndex(
        (m) => m.id === messageId || m.id === 'msg_' + messageId || 'msg_' + m.id === messageId,
      )
      const keptMessages = targetIdx >= 0 ? messages.slice(0, targetIdx) : messages
      const userMsg: Message = {
        id: 'temp-' + Date.now(),
        session_id: activeSessionId,
        role: 'user',
        content: newContent.trim(),
        created_at: new Date().toISOString(),
        sources: [],
      }
      setMessages([...keptMessages, userMsg])
      const activated = extractActivatedMentionIds(
        newContent.trim(),
        mentionTargets,
        selectedMentions,
      )
      await executeAgentStream(newContent.trim(), activeSessionId, userMsg.id, activated)
    } catch (err) {
      console.error('Failed to edit and resend in agent chat:', err)
    }
  }

  const handleResend = async (msg: Message) => {
    await handleEditAndResend(msg.id, msg.content)
  }

  const handleRegenerate = async (assistantMsgId: string) => {
    if (!activeSessionId || isResponding) return
    const targetIdx = messages.findIndex(
      (m) => m.id === assistantMsgId || m.id === 'msg_' + assistantMsgId || 'msg_' + m.id === assistantMsgId,
    )
    if (targetIdx < 0) return

    // Find preceding user message
    let lastUserMsg: Message | null = null
    for (let i = targetIdx - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        lastUserMsg = messages[i]
        break
      }
    }
    if (!lastUserMsg) return

    await handleEditAndResend(lastUserMsg.id, lastUserMsg.content)
  }

  const handleSteer = async (whenBusy: 'steer' | 'followUp' = 'steer') => {
    const text = input.trim()
    const sessId = currentSessionIdRef.current || activeSessionId
    if (!text || !sessId) return
    const activated = extractActivatedMentionIds(text, mentionTargets, mention.getSelectedTargets())
    setInput('')
    mention.close()
    mention.clearSelected()
    setMessages((prev) => [
      ...prev,
      {
        id: 'steer-' + Date.now(),
        session_id: sessId,
        role: 'user',
        content: text,
        created_at: new Date().toISOString(),
        sources: [],
      },
    ])
    try {
      await api.submitToConversation(sessId, {
        content: text,
        whenBusy,
        activateKbIds: activated.kbIds.length > 0 ? activated.kbIds : undefined,
        activateHostIds: activated.hostIds.length > 0 ? activated.hostIds : undefined,
      })
    } catch (err) {
      console.error('Failed to submit steer/followUp:', err)
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // 提及浮层激活时，Enter/Tab/方向键/Escape 由其消费，绝不误触发送。
    if (mention.handleKeyDown(e)) return
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      if (isStoppingRef.current) return
      if (isResponding) {
        void handleSteer('steer')
      } else {
        void handleSend()
      }
    }
  }

  const handleRespondApproval = async (
    approvalId: string,
    decision: HostApprovalDecision,
    reason?: string,
  ) => {
    if (!approvalId) return
    respondedApprovalIdsRef.current.add(approvalId)
    setActiveStream((prev) =>
      prev
        ? {
            ...prev,
            state: {
              ...prev.state,
              pendingApprovals: prev.state.pendingApprovals.filter((a) => a.approval_id !== approvalId),
            },
          }
        : null,
    )
    try {
      // approve_once 保持布尔向后兼容；approve_session / reject 走三态载荷。
      await submitHostApprovalDecision(approvalId, decision, reason)
    } catch (err) {
      console.error('Failed to respond to approval:', err)
    }
  }

 const handleRespondHistoricalApproval = async (
   approvalId: string,
   decision: HostApprovalDecision,
   reason?: string,
 ) => {
   respondedApprovalIdsRef.current.add(approvalId)
   setActiveStream((prev) =>
     prev
       ? {
           ...prev,
           state: {
             ...prev.state,
             pendingApprovals: prev.state.pendingApprovals.filter((a) => a.approval_id !== approvalId),
           },
         }
       : null,
   )
   setMessages((prev) => sanitizePolledMessages(prev))
   try {
     await submitHostApprovalDecision(approvalId, decision, reason)
      if (activeSessionId) {
        const checkAfterDecision = async () => {
          // 用户可能已经切走，不要把旧会话的消息灌进新会话。
          if (viewedSessionIdRef.current !== activeSessionId) return
          try {
            const rawMsgs = await api.getAgentMessages(activeSessionId)
            if (viewedSessionIdRef.current !== activeSessionId) return
            const msgs = sanitizePolledMessages(rawMsgs)
            setMessages(msgs)
            const lastMsg = msgs[msgs.length - 1]
            if (lastMsg && lastMsg.role === 'assistant' && (lastMsg.status === 'streaming' || lastMsg.status === 'pending_approval' || (lastMsg.status === 'approved' && !lastMsg.content))) {
              setTimeout(checkAfterDecision, 1500)
            }
          } catch (err) {
            console.error('Failed to poll agent status after approval decision:', err)
          }
        }
        setTimeout(checkAfterDecision, 800)
      }
   } catch (err) {
     console.error('Failed to respond to approval:', err)
   }
 }

 const isResponding = Boolean(
   streamState?.isStreaming ||
    messages.some((m) => m.status === 'streaming' || m.status === 'pending_approval' || (m.status === 'approved' && !m.content))
 )

  return (
    <div className="flex h-full bg-background">
      {/* Session Sidebar */}
      <div className="w-64 border-r border-border flex flex-col bg-muted/20">
        <div className="p-3 border-b border-border flex items-center justify-between">
          <span className="font-semibold text-sm flex items-center gap-2">
            <BrainCircuit className="w-4 h-4 text-primary" />
            AI Agent
          </span>
          <button
            onClick={handleCreateSession}
            className="p-1.5 rounded-md hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
            title="新建会话"
          >
            <Plus className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {sessions.length === 0 ? (
            <div className="p-4 text-xs text-center text-muted-foreground">暂无会话，点击右上角新建</div>
          ) : (
            sessions.map((sess) => {
              const isActive = sess.id === activeSessionId
              return (
                <div
                  key={sess.id}
                  onClick={() => {
                    if (editingSessionId !== sess.id) {
                      navigate(`/agentic-chat/${encodeURIComponent(sess.id)}`)
                    }
                  }}
                  className={`group relative flex items-center justify-between p-2 rounded-lg cursor-pointer text-xs transition-colors ${
                    isActive ? 'bg-primary/10 text-primary font-medium' : 'hover:bg-muted text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {editingSessionId === sess.id ? (
                    <input
                      type="text"
                      className="bg-background border border-border rounded px-1.5 py-0.5 text-xs w-full text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                      value={editingTitle}
                      autoFocus
                      onChange={(e) => setEditingTitle(e.target.value)}
                      onBlur={() => handleRenameSession(sess.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') handleRenameSession(sess.id)
                        if (e.key === 'Escape') setEditingSessionId(null)
                      }}
                      onClick={(e) => e.stopPropagation()}
                    />
                  ) : (
                    <>
                      <span className="truncate pr-8">{sess.title || '新会话'}</span>
                      <div className="hidden group-hover:flex items-center gap-1 absolute right-2 bg-inherit pl-1">
                        <button
                          onClick={(e) => {
                            e.stopPropagation()
                            setEditingSessionId(sess.id)
                            setEditingTitle(sess.title || '')
                          }}
                          className="p-1 hover:text-foreground"
                          title="重命名"
                        >
                          <Pencil className="w-3 h-3" />
                        </button>
                        <button
                          onClick={(e) => {
                            e.stopPropagation()
                            handleDeleteSession(sess.id)
                          }}
                          className="p-1 hover:text-destructive"
                          title="删除"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )
            })
          )}
        </div>
      </div>

      {/* Main Chat Area */}
      <div className="flex-1 flex flex-col h-full bg-background overflow-hidden">
        {/* Header（单行紧凑顶栏：模型 / 思考深度 / 联网搜索 / 新对话） */}
        <div className="border-b border-border px-4 py-2.5 flex items-center justify-between gap-3 flex-wrap bg-background/95">
            <div className="flex items-center gap-3 flex-wrap">
              <div className="flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-primary" />
                <span className="font-semibold text-sm">AI Agent</span>
              </div>

              {/* Model Selector */}
              <select
                value={`${modelProvider}::${modelId}`}
                onChange={(e) => {
                  const [prov, mod] = e.target.value.split('::')
                  if (prov && mod) {
                    setModelProvider(prov)
                    setModelId(mod)
                    void persistConversationConfig({ modelProvider: prov, modelId: mod })
                  }
                }}
                className="text-xs rounded-lg border border-border bg-muted/40 px-2.5 py-1 text-foreground outline-none focus:ring-1 focus:ring-primary"
                title="选择会话模型"
              >
                {availableModels.length > 0 ? (
                  availableModels.map((m) => (
                    <option key={`${m.provider}::${m.modelId}`} value={`${m.provider}::${m.modelId}`}>
                      {m.providerName}: {m.name}
                    </option>
                  ))
                ) : (
                  <option value={`${modelProvider}::${modelId || settings?.llm_model || 'default'}`}>
                    {modelId || settings?.llm_model || '默认模型'}
                  </option>
                )}
              </select>

              {/* Thinking Level Selector */}
              <div className="flex items-center gap-1 rounded-lg border border-border bg-muted/30 p-0.5 text-[11px]">
                <span className="px-1.5 text-muted-foreground">思考:</span>
                {(['off', 'low', 'medium', 'high'] as const).map((lvl) => {
                  const labels: Record<string, string> = { off: '关', low: '低', medium: '中', high: '高' }
                  const active = thinkingLevel === lvl
                  return (
                    <button
                      key={lvl}
                      type="button"
                      onClick={() => {
                        setThinkingLevel(lvl)
                        void persistConversationConfig({ thinkingLevel: lvl })
                      }}
                      className={`px-2 py-0.5 rounded-md transition-colors cursor-pointer ${
                        active
                          ? 'bg-primary text-primary-foreground font-medium'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {labels[lvl]}
                    </button>
                  )
                })}
              </div>

              {/* Web Search Toggle（并入单行顶栏） */}
              <button
                type="button"
                onClick={toggleWebSearchScope}
                className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full border text-[11px] transition-colors cursor-pointer ${
                  webSearch
                    ? 'border-sky-500/50 bg-sky-500/10 text-sky-600 dark:text-sky-400 font-medium'
                    : 'border-border text-muted-foreground hover:bg-muted/60'
                }`}
                title="切换当前会话是否允许联网检索"
              >
                <Globe className="w-3 h-3" />
                <span>联网搜索</span>
              </button>
            </div>

            <button
              onClick={handleCreateSession}
              className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground px-2.5 py-1 rounded-lg hover:bg-accent transition-colors cursor-pointer"
            >
              <MessageSquarePlus className="w-3.5 h-3.5" />
              <span>新对话</span>
            </button>
        </div>

        {/* Message Container */}
        <div
          ref={messagesContainerRef}
          onScroll={handleMessagesScroll}
          className="flex-1 overflow-y-auto p-4 space-y-6"
        >
          {messages.length === 0 && !streamState ? (
            <div className="h-full flex flex-col items-center justify-center text-center p-6 space-y-4">
              <div className="w-12 h-12 rounded-2xl bg-primary/10 flex items-center justify-center text-primary mb-2">
                <BrainCircuit className="w-6 h-6" />
              </div>
              <h3 className="text-base font-medium">你好！我是 AI Agent 助手</h3>
              <p className="text-xs text-muted-foreground max-w-sm">
                我可以自主调用可用知识库工具检索资料、进行思维链推理并实时呈现思考与执行轨迹。
              </p>
            </div>
          ) : (
            <>
              {(streamState ? messages.filter((m) => m.status !== 'streaming' && m.status !== 'pending_approval') : messages).map((msg) => (
                <ChatMessageItem
                  key={msg.id}
                  msg={msg}
                  isResponding={isResponding}
                  isEditing={editingMessageId === msg.id}
                  editingContent={editingContent}
                  onStartEdit={(targetMsg) => {
                    setEditingMessageId(targetMsg.id)
                    setEditingContent(targetMsg.content)
                  }}
                  onCancelEdit={() => {
                    setEditingMessageId(null)
                    setEditingContent('')
                  }}
                  onChangeEditContent={setEditingContent}
                  onSaveEdit={handleEditAndResend}
                  onResend={handleResend}
                  onRegenerate={handleRegenerate}
                  onCopy={handleCopy}
                  isCopied={copiedMessageId === msg.id}
                  onRespondApproval={handleRespondHistoricalApproval}
                  mentionTargets={mentionTargets}
                />
              ))}

              {/* Streaming message */}
              {streamState && <StreamingMessageItem state={streamState} onRespondApproval={handleRespondApproval} />}
            </>
          )}
          <div ref={messagesEndRef} />
        </div>

        {/* Input Bar */}
        <div className="p-4 border-t border-border bg-background">
          <form onSubmit={handleSend} className="max-w-3xl mx-auto flex flex-col gap-2">
            <div className="relative border border-border rounded-xl bg-muted/20 focus-within:ring-1 focus-within:ring-primary focus-within:border-primary transition-all">
              <textarea
                ref={inputRef}
                value={input}
                onChange={(e) => {
                  setInput(e.target.value)
                  mention.syncFromCaret(
                    e.target.value,
                    e.target.selectionStart ?? e.target.value.length,
                  )
                }}
                onKeyDown={handleKeyDown}
                placeholder={
                  isResponding
                    ? '运行中可直接输入插话纠偏 (Enter 立即插话 Steer)...'
                    : '给 AI Agent 发送消息... 输入 @ 可选择知识库 / 受控主机 (Enter 发送)'
                }
                rows={3}
                className="w-full resize-none bg-transparent px-3.5 py-2.5 text-sm outline-none placeholder:text-muted-foreground"
              />
              {mention.open && (
                <MentionAutocompletePopover
                  groups={mention.groups}
                  activeIndex={mention.activeIndex}
                  onSelect={mention.select}
                  onClose={mention.close}
                />
              )}
              <div className="flex items-center justify-between px-3 py-1.5 border-t border-border/50 bg-background/50 rounded-b-xl">
                <div className="text-[11px] text-muted-foreground">
                  {webSearch ? '已开启联网搜索 · ' : ''}输入 @ 可指定知识库或受控主机
                </div>
                <div className="flex items-center gap-2">
                  {isResponding ? (
                    <>
                      {input.trim() && (
                        <>
                          <button
                            type="button"
                            onClick={() => void handleSteer('steer')}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-primary text-primary-foreground text-xs font-medium hover:bg-primary/90 transition-colors cursor-pointer"
                            title="在当前工具轮次后立即插话纠偏 (Steer)"
                          >
                            <span>插话纠偏</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleSteer('followUp')}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-border bg-background text-foreground text-xs hover:bg-accent transition-colors cursor-pointer"
                            title="排队在本轮回答完成后继续追问 (Follow-up)"
                          >
                            <span>排队追问</span>
                          </button>
                        </>
                      )}
                      <button
                        key="agentic-stop-btn"
                        type="button"
                        onClick={handleStopStream}
                        className="inline-flex items-center justify-center p-1.5 rounded-lg bg-foreground text-background hover:opacity-90 transition-colors shadow-xs"
                        title="停止生成"
                      >
                        <Square className="w-3.5 h-3.5 fill-current" />
                      </button>
                    </>
                  ) : (
                    <button
                      key="agentic-send-btn"
                      type="submit"
                      disabled={!input.trim()}
                      className="inline-flex items-center justify-center p-1.5 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                      title="发送消息"
                    >
                      <ArrowUp className="w-4 h-4" />
                    </button>
                  )}
                </div>
              </div>
            </div>
          </form>
        </div>
      </div>
    </div>
  )
}

function ApprovalCard({
  approval,
  onRespond,
}: {
  approval: HostApprovalPrompt
  onRespond: (decision: HostApprovalDecision, reason?: string) => void
}) {
  const [reason, setReason] = useState('')
  // 历史审批单可能带 `operate` / `sensitive_read` 等已下线等级，统一归一化后再取徽章。
  const riskMeta = approval.risk_tier ? riskTierMeta(approval.risk_tier) : null
  const signature = approval.action_signature?.trim()

  return (
    <div
      data-testid="approval-card"
      className="rounded-xl border border-blue-500/40 bg-blue-50/50 dark:bg-blue-950/30 p-4 shadow-sm space-y-3"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-blue-700 dark:text-blue-300 flex-wrap">
          <Terminal className="w-4 h-4 text-blue-500" />
          <span>主机操作执行审批请求</span>
          {riskMeta && (
            <span className={`inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-medium ${riskMeta.className}`}>
              风险等级：{riskMeta.label}
            </span>
          )}
        </div>
        <Badge variant="outline" className="text-xs border-blue-400 text-blue-600 dark:text-blue-400">待审批</Badge>
      </div>
      <p className="text-xs text-muted-foreground">
        助手请求在主机 <strong className="text-foreground">{approval.host_name || approval.host_id}</strong> 上执行如下受控命令：
      </p>
      <div className="bg-background/80 dark:bg-muted/60 p-2.5 rounded-lg border border-border font-mono text-xs text-foreground select-all break-all">
        {approval.command}
      </div>
      <input
        type="text"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        placeholder="拒绝执行时可填写原因或替代指示（选填）"
        className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs outline-none focus:ring-1 focus:ring-primary"
      />
      <div className="flex items-center justify-end gap-2 pt-1 flex-wrap">
        <Button
          size="sm"
          variant="outline"
          onClick={() => onRespond('reject', reason.trim() || undefined)}
          className="rounded-lg h-8 px-3 text-xs border-destructive/40 text-destructive hover:bg-destructive/10"
        >
          拒绝执行
        </Button>
        {signature && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => onRespond('approve_session')}
            className="rounded-lg h-8 px-3 text-xs border-blue-400/60 text-blue-700 dark:text-blue-300 hover:bg-blue-500/10"
            title={`本会话内自动允许同类指令：${signature}`}
          >
            本会话允许「{signature}」
          </Button>
        )}
        <Button
          size="sm"
          onClick={() => onRespond('approve_once')}
          className="rounded-lg h-8 px-3 text-xs bg-blue-600 hover:bg-blue-700 text-white gap-1.5 shadow-sm"
        >
          <Check className="w-3.5 h-3.5" />
          允许本次
        </Button>
      </div>
    </div>
  )
}

function ChatMessageItem({
  msg,
  isResponding,
  isEditing,
  editingContent,
  onStartEdit,
  onCancelEdit,
  onChangeEditContent,
  onSaveEdit,
  onResend,
  onRegenerate,
  onCopy,
  isCopied,
  onRespondApproval,
  mentionTargets,
}: {
  msg: Message
  isResponding: boolean
  isEditing: boolean
  editingContent: string
  onStartEdit: (msg: Message) => void
  onCancelEdit: () => void
  onChangeEditContent: (val: string) => void
  onSaveEdit: (messageId: string, newContent: string, selectedMentions?: MentionTarget[]) => void
  onResend: (msg: Message) => void
  onRegenerate: (assistantMsgId: string) => void
  onCopy: (msgId: string, text: string) => void
  isCopied: boolean
  onRespondApproval?: (approvalId: string, decision: HostApprovalDecision, reason?: string) => void
  mentionTargets: MentionTarget[]
}) {
  const isUser = msg.role === 'user'
  const [editInput, setEditInput] = useState(msg.content)
  const editInputRef = useRef<HTMLTextAreaElement>(null)
  const editMention = useMentionAutocomplete({
    textareaRef: editInputRef,
    value: editInput,
    onChange: setEditInput,
    targets: mentionTargets,
  })

  // 单轮回答统一投影为「按模型请求分段的思考与执行过程」+ 最终回复正文。
  const trace = msg.trace
  const isInFlight = msg.status === 'streaming' || msg.status === 'pending_approval'
  const rawThought =
    trace?.metadata?.thought || trace?.metadata?.reasoning_content || trace?.summary?.reasoning
  const fallbackThought = typeof rawThought === 'string' ? rawThought : undefined
  const segments = useMemo(
    () => buildMessageSegments(trace?.spans, fallbackThought, isInFlight),
    [trace, fallbackThought, isInFlight],
  )
  const processCardStats = useMemo(
    () => processStats(trace?.spans, trace?.summary),
    [trace],
  )
  useEffect(() => {
    if (isEditing) {
      setEditInput(editingContent || msg.content)
      setTimeout(() => editInputRef.current?.focus(), 50)
    }
  }, [isEditing, editingContent, msg.content])

  return (
    <div className={`group flex gap-3 max-w-4xl mx-auto ${isUser ? 'justify-end' : 'justify-start'}`}>
      {!isUser && (
        <div className="w-8 h-8 rounded-lg bg-primary/10 flex items-center justify-center text-primary flex-shrink-0 mt-0.5">
          <Bot className="w-4 h-4" />
        </div>
      )}

      <div className={`flex flex-col gap-1.5 max-w-[85%] ${isUser ? 'items-end' : 'items-start'}`}>
        {/* User Message */}
        {isUser ? (
          isEditing ? (
            <div className="relative w-full min-w-[320px] max-w-xl bg-card border border-border p-3 rounded-2xl shadow-sm space-y-2">
              <textarea
                ref={editInputRef}
                value={editInput}
                onChange={(e) => {
                  setEditInput(e.target.value)
                  onChangeEditContent(e.target.value)
                  editMention.syncFromCaret(
                    e.target.value,
                    e.target.selectionStart ?? e.target.value.length,
                  )
                }}
                onKeyDown={(e) => {
                  // 编辑框内的 `@` 浮层优先消费按键，Enter 仅补全不提交。
                  if (editMention.handleKeyDown(e)) return
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    if (editInput.trim()) {
                      onSaveEdit(msg.id, editInput.trim(), editMention.getSelectedTargets())
                      editMention.clearSelected()
                    }
                  }
                  if (e.key === 'Escape') onCancelEdit()
                }}
                rows={3}
                className="w-full bg-transparent resize-none border-0 text-sm text-foreground placeholder:text-muted-foreground focus:outline-hidden leading-relaxed"
              />
              {editMention.open && (
                <MentionAutocompletePopover
                  groups={editMention.groups}
                  activeIndex={editMention.activeIndex}
                  onSelect={editMention.select}
                  onClose={editMention.close}
                />
              )}
              <div className="flex items-center justify-end gap-2 pt-1 border-t border-border/50">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={onCancelEdit}
                  className="h-7 px-2.5 text-xs text-muted-foreground hover:text-foreground"
                >
                  取消
                </Button>
                <Button
                  size="sm"
                  onClick={() => {
                    if (!editInput.trim()) return
                    onSaveEdit(msg.id, editInput.trim(), editMention.getSelectedTargets())
                    editMention.clearSelected()
                  }}
                  disabled={!editInput.trim()}
                  className="h-7 px-3 text-xs bg-primary text-primary-foreground hover:opacity-90"
                >
                  发送
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col items-end gap-1">
              <div className="bg-primary text-primary-foreground px-4 py-2.5 rounded-2xl rounded-tr-sm text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">
                {msg.content}
              </div>
              <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity text-muted-foreground pt-0.5">
                <button
                  onClick={() => onCopy(msg.id, msg.content)}
                  className="p-1 rounded-md hover:bg-muted hover:text-foreground transition-colors"
                  title={isCopied ? "已复制" : "复制"}
                >
                  {isCopied ? <Check className="w-3.5 h-3.5 text-green-500" /> : <Copy className="w-3.5 h-3.5" />}
                </button>
                <button
                  onClick={() => onStartEdit(msg)}
                  disabled={isResponding}
                  className="p-1 rounded-md hover:bg-muted hover:text-foreground transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  title="编辑"
                >
                  <Pencil className="w-3.5 h-3.5" />
                </button>
                <button
                  onClick={() => onResend(msg)}
                  disabled={isResponding}
                  className="p-1 rounded-md hover:bg-muted hover:text-foreground transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  title="重新发送"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )
        ) : (
          <div className="w-full space-y-3">
            {/* 统一「思考与执行过程」折叠总卡（在途展开、落定自动收起） */}
            {segments.length > 0 && (
              <ProcessTimeline
                segments={segments}
                isInFlight={isInFlight}
                stats={processCardStats}
              />
            )}

            {/* 待审批卡片：始终位于过程总卡外部下方，折叠过程卡也绝不遮挡审批操作 */}
            {msg.status === 'pending_approval' &&
              (Array.isArray(msg.metadata?.pending_approvals)
                ? msg.metadata!.pending_approvals
                : msg.metadata?.approval_id
                  ? [msg.metadata]
                  : []
              ).map((approval: any) => (
                <ApprovalCard
                  key={approval.approval_id}
                  approval={approval}
                  onRespond={(decision, reason) =>
                    onRespondApproval?.(approval.approval_id, decision, reason)
                  }
                />
              ))}

            {/* 最终回复主气泡（失败渲染错误提示，绝不把中途文本当作最终回复） */}
            {msg.status === 'failed' ? (
              <div
                data-testid="assistant-error"
                className="flex items-start gap-2 text-xs text-destructive bg-destructive/10 border border-destructive/20 px-3 py-2 rounded-lg"
              >
                <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
                <span className="break-all">{msg.content || '模型调用失败'}</span>
              </div>
            ) : (msg.status === 'streaming' || msg.status === 'approved') && !msg.content ? (
              <div className="bg-card border border-border px-4 py-3 rounded-2xl rounded-tl-sm text-sm shadow-sm text-muted-foreground flex items-center gap-2">
                <Sparkles className="w-4 h-4 animate-spin text-primary" />
                <span className="text-xs">助手正在思考与响应中，请稍候...</span>
              </div>
            ) : msg.content ? (
              <div
                data-testid="assistant-answer"
                className="bg-card border border-border px-4 py-3 rounded-2xl rounded-tl-sm text-sm shadow-sm text-foreground"
              >
                <ReactMarkdown remarkPlugins={[remarkGfm]} components={mdComponents}>{msg.content}</ReactMarkdown>
              </div>
            ) : null}

           {msg.status === 'approved' && !msg.content && msg.metadata?.approval_id && (
              <div className="text-xs text-muted-foreground flex items-center gap-1.5 px-1">
                <Check className="w-3.5 h-3.5 text-green-500" />
                <span>已批准在主机 {msg.metadata?.host_name || msg.metadata?.host_id} 执行命令: <code className="font-mono">{msg.metadata?.command}</code></span>
              </div>
            )}

            {msg.status === 'rejected' && !msg.content && msg.metadata?.approval_id && (
              <div className="text-xs text-muted-foreground flex items-center gap-1.5 px-1">
                <AlertCircle className="w-3.5 h-3.5 text-destructive" />
                <span>已拒绝在主机 {msg.metadata?.host_name || msg.metadata?.host_id} 执行命令: <code className="font-mono">{msg.metadata?.command}</code></span>
              </div>
            )}

            {/* Sources & Citations */}
            {msg.sources && msg.sources.length > 0 && (
              <SourcesList sources={msg.sources} />
            )}

            {/* Assistant Action Bar */}
            {msg.status !== 'streaming' && (
              <div className="flex items-center gap-1 pt-1 text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity">
                <button
                  onClick={() => onCopy(msg.id, msg.content)}
                  className="p-1 rounded-md hover:bg-muted hover:text-foreground transition-colors"
                  title={isCopied ? "已复制" : "复制"}
                >
                  {isCopied ? <Check className="w-3.5 h-3.5 text-green-500" /> : <Copy className="w-3.5 h-3.5" />}
                </button>
                <button
                  onClick={() => onRegenerate(msg.id)}
                  disabled={isResponding}
                  className="p-1 rounded-md hover:bg-muted hover:text-foreground transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  title="重新生成"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {isUser && (
        <div className="w-8 h-8 rounded-lg bg-muted flex items-center justify-center text-muted-foreground flex-shrink-0 mt-0.5 font-semibold text-xs">
          我
        </div>
      )}
    </div>
  )
}

function StreamingMessageItem({
  state,
  onRespondApproval,
}: {
  state: StreamingAssistantState
  onRespondApproval?: (approvalId: string, decision: HostApprovalDecision, reason?: string) => void
}) {
  const isInFlight = state.isStreaming || state.pendingApprovals.length > 0
  const segments = useMemo(
    () => buildMessageSegments(state.traces, state.thought || undefined, true),
    [state.traces, state.thought],
  )
  const stats = useMemo(() => processStats(state.traces), [state.traces])

  return (
    <div className="flex gap-3 max-w-4xl mx-auto justify-start">
      <div className="w-8 h-8 rounded-lg bg-primary/10 flex items-center justify-center text-primary flex-shrink-0 mt-0.5 animate-pulse">
        <Bot className="w-4 h-4" />
      </div>

      <div className="flex flex-col gap-2.5 max-w-[85%] w-full">
        {/* 实时统一「思考与执行过程」总卡（在途默认展开） */}
        {segments.length > 0 && (
          <ProcessTimeline segments={segments} isInFlight={isInFlight} stats={stats} />
        )}

        {/* 待审批卡片：始终在过程总卡外部下方 */}
        {state.pendingApprovals.map((approval) => (
          <ApprovalCard
            key={approval.approval_id}
            approval={approval}
            onRespond={(decision, reason) =>
              onRespondApproval?.(approval.approval_id, decision, reason)
            }
          />
        ))}

        {/* 运行态主气泡：实时跟随最新一条非空请求文本 */}
        {state.error ? (
          <div
            data-testid="assistant-error"
            className="flex items-center gap-2 text-xs text-destructive bg-destructive/10 border border-destructive/20 px-3 py-2 rounded-lg"
          >
            <AlertCircle className="w-4 h-4 flex-shrink-0" />
            <span>{state.error}</span>
          </div>
        ) : state.answer ? (
          <div
            data-testid="assistant-answer"
            className="bg-card border border-border px-4 py-3 rounded-2xl rounded-tl-sm text-sm shadow-sm text-foreground"
          >
            <ReactMarkdown remarkPlugins={[remarkGfm]} components={mdComponents}>{state.answer}</ReactMarkdown>
          </div>
        ) : state.isStreaming && state.pendingApprovals.length === 0 ? (
          <div className="bg-card border border-border px-4 py-3 rounded-2xl rounded-tl-sm text-sm shadow-sm text-muted-foreground flex items-center gap-2">
            <Sparkles className="w-4 h-4 animate-spin text-primary" />
            <span className="text-xs">{state.retryStatus || '助手正在思考与响应中，请稍候...'}</span>
          </div>
        ) : null}
      </div>
    </div>
  )
}

function TraceSpanCard({ span }: { span: AgentTraceSpan }) {
  const [expanded, setExpanded] = useState(false)
  const toolName = span.name
  const displayName = getToolDisplayName(toolName)
  const isRunning = !span.ended_at && !span.error
  const isError = Boolean(span.error)
  const agentName = span.agent_name || (span.agent_id === 'orchestrator' ? 'Orchestrator' : span.agent_id ? span.agent_id : 'Orchestrator')
  const isOrchestrator = span.agent_id === 'orchestrator'

  const rawData = span.data || {}
  const rawInput = (rawData as Record<string, unknown>).input ?? (rawData as Record<string, unknown>).args
  const rawOutput = (rawData as Record<string, unknown>).output ?? (rawData as Record<string, unknown>).result ?? (rawData as Record<string, unknown>).content
  const childSpans: AgentTraceSpan[] = Array.isArray((rawData as any)?.details?.spans)
    ? (rawData as any).details.spans
    : []
  // 子智能体内部轨迹复用同一套按请求分段的统一过程视图（含收尾分段的结论文本）。
  const childSegments = buildProcessSegments(childSpans, { includeAllText: true })

  const usage = span.usage || (rawData as any)?.usage || (rawData as any)?.details?.usage
  const formattedInput = rawInput !== undefined ? (typeof rawInput === 'object' ? JSON.stringify(rawInput, null, 2) : String(rawInput)) : ''
  const formattedOutput = rawOutput !== undefined ? (typeof rawOutput === 'object' ? JSON.stringify(rawOutput, null, 2) : String(rawOutput)) : ''
  const formattedError = span.error ? (typeof span.error === 'object' ? JSON.stringify(span.error, null, 2) : String(span.error)) : ''

  return (
    <div data-testid="process-tool" className="border border-border/70 rounded-md bg-background/50 overflow-hidden text-xs">
      <div
        data-testid="process-tool-header"
        onClick={() => setExpanded(!expanded)}
        className="flex items-center justify-between px-2.5 py-1.5 cursor-pointer hover:bg-muted/40 transition-colors"
      >
        <div className="flex items-center gap-2 overflow-hidden">
          {getToolIcon(toolName)}
          <Badge
            variant="secondary"
            className={`text-[10px] px-1.5 py-0 font-medium ${
              isOrchestrator
                ? 'bg-purple-500/10 text-purple-600 dark:text-purple-400 border-purple-500/20'
                : agentName.includes('Knowledge') || span.agent_id === 'knowledge_agent'
                ? 'bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/20'
                : agentName.includes('Host') || span.agent_id === 'host_agent'
                ? 'bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 border-indigo-500/20'
                : agentName.includes('Web') || span.agent_id === 'web_agent'
                ? 'bg-sky-500/10 text-sky-600 dark:text-sky-400 border-sky-500/20'
                : 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20'
            }`}
          >
            {agentName}
          </Badge>
          <span className="font-medium text-foreground">{displayName}</span>
          {toolName && toolName !== displayName && (
            <span className="text-[11px] text-muted-foreground font-mono">({toolName})</span>
          )}
          {isRunning ? (
            <Badge variant="outline" className="text-[10px] px-1 py-0 border-blue-500/30 text-blue-500 animate-pulse">
              执行中
            </Badge>
          ) : isError ? (
            <Badge variant="outline" className="text-[10px] px-1 py-0 border-destructive/30 text-destructive">
              失败
            </Badge>
          ) : (
            <Badge variant="outline" className="text-[10px] px-1 py-0 border-emerald-500/30 text-emerald-600 dark:text-emerald-400">
              已完成
            </Badge>
          )}
        </div>
        <div className="flex items-center gap-2">
          {usage && usage.total_tokens !== undefined && usage.total_tokens !== null && (
            <span className="text-[10px] text-muted-foreground flex items-center gap-1 bg-muted/70 px-1.5 py-0.5 rounded font-mono" title={`Prompt: ${usage.prompt_tokens ?? '-'}, Completion: ${usage.completion_tokens ?? '-'}`}>
              <Coins className="w-3 h-3 text-amber-500" />
              {usage.total_tokens.toLocaleString()} tokens
            </span>
          )}
          {span.duration_ms !== undefined && span.duration_ms !== null && (
            <span className="text-[10px] text-muted-foreground flex items-center gap-0.5">
              <Clock3 className="w-3 h-3" />
              {formatDuration(span.duration_ms)}
            </span>
          )}
          {expanded ? <ChevronUp className="w-3.5 h-3.5 text-muted-foreground" /> : <ChevronDown className="w-3.5 h-3.5 text-muted-foreground" />}
        </div>
      </div>

      {expanded && (
        <div className="px-3 py-2 border-t border-border/50 bg-muted/20 space-y-2">
          {usage && (
            <div className="flex items-center gap-3 text-[11px] text-muted-foreground bg-muted/40 p-2 rounded border border-border/40">
              <span className="font-medium text-foreground flex items-center gap-1">
                <Coins className="w-3.5 h-3.5 text-amber-500" />
                Token 消耗统计:
              </span>
              <span>输入 (Prompt): <strong className="font-mono text-foreground">{usage.prompt_tokens ?? '-'}</strong></span>
              <span>输出 (Completion): <strong className="font-mono text-foreground">{usage.completion_tokens ?? '-'}</strong></span>
              <span>总计 (Total): <strong className="font-mono text-foreground">{usage.total_tokens ?? '-'}</strong></span>
            </div>
          )}
          {formattedInput && (
            <div>
              <div className="text-[10px] font-semibold text-muted-foreground mb-1">
                输入参数 (Input):
              </div>
              <pre className="p-2 rounded bg-zinc-950 text-zinc-200 text-[11px] font-mono overflow-x-auto whitespace-pre-wrap max-h-48">
                {formattedInput}
              </pre>
            </div>
          )}
          {formattedOutput && (
            <div>
              <div className="text-[10px] font-semibold text-muted-foreground mb-1">
                执行结果 / 输出 (Output):
              </div>
              <pre className="p-2 rounded bg-zinc-950 text-zinc-200 text-[11px] font-mono overflow-x-auto whitespace-pre-wrap max-h-48">
                {formattedOutput}
              </pre>
            </div>
          )}
          {childSegments.length > 0 && (
            <div className="space-y-1.5 pt-1">
              <div className="text-[10px] font-semibold text-muted-foreground">
                子智能体内部执行轨迹
              </div>
              <div className="rounded-md border border-border/60 bg-background/40 overflow-hidden">
                <ProcessSegments segments={childSegments} />
              </div>
            </div>
          )}
          {formattedError && (
            <div>
              <div className="text-[10px] font-semibold text-destructive mb-1">错误详情 (Error):</div>
              <div className="p-2 rounded bg-destructive/10 text-destructive text-[11px] font-mono whitespace-pre-wrap">
                {formattedError}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function SourcesList({ sources }: { sources: Source[] }) {
  const [expanded, setExpanded] = useState(false)

  return (
    <div className="rounded-lg border border-border/80 bg-muted/20 text-xs overflow-hidden">
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center justify-between px-3 py-2 text-muted-foreground hover:bg-muted/40 font-medium transition-colors"
      >
        <div className="flex items-center gap-1.5">
          <BookOpen className="w-3.5 h-3.5 text-primary" />
          <span>参考依据 ({sources.length} 个来源/片段)</span>
        </div>
        {expanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
      </button>

      {expanded && (
        <div className="p-3 border-t border-border/60 space-y-2.5 max-h-60 overflow-y-auto">
          {sources.map((src, idx) => {
            const isWeb = src.type === 'web' || !!src.url
            return (
              <div key={idx} className="p-2 rounded border border-border/50 bg-background/60 space-y-1">
                <div className="flex items-center justify-between text-[11px]">
                  <div className="flex items-center gap-1.5 truncate max-w-[70%]">
                    {isWeb ? (
                      <Globe className="w-3.5 h-3.5 text-sky-500 flex-shrink-0" />
                    ) : (
                      <BookOpen className="w-3.5 h-3.5 text-muted-foreground flex-shrink-0" />
                    )}
                    {isWeb && src.url ? (
                      <a
                        href={src.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-semibold text-primary hover:underline truncate"
                      >
                        [{idx + 1}] {src.title || src.filename || src.url}
                      </a>
                    ) : (
                      <span className="font-semibold text-foreground truncate">
                        [{idx + 1}] {src.filename || src.source || src.doc_id || '未知来源'}
                      </span>
                    )}
                  </div>
                  {src.score !== undefined && !isWeb && (
                    <Badge variant="secondary" className="text-[10px] px-1 py-0">
                      相似度: {(src.score * 100).toFixed(1)}%
                    </Badge>
                  )}
                  {isWeb && (
                    <Badge variant="secondary" className="text-[10px] px-1 py-0 bg-sky-500/10 text-sky-600 dark:text-sky-400">
                      互联网来源
                    </Badge>
                  )}
                </div>
                <div className="text-muted-foreground text-[11px] line-clamp-3 leading-relaxed whitespace-pre-wrap">
                  {src.text || (src as any).snippet}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

export default AgenticChat
