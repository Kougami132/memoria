import { Badge } from '@/components/ui/badge'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  Activity,
  BookOpen,
  BrainCircuit,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock3,
  Coins,
  Cpu,
  Database,
  Globe,
  Search,
  Server,
  Sparkles,
  Terminal,
  Wrench,
} from 'lucide-react'
import {
  isPendingApprovalDetails,
  type AgentTraceSpan,
  type AgentTraceSummary,
  type AssistantMessageStatus,
} from '@/api'
import { MarkdownContent } from './MarkdownContent'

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
export interface ProcessSegment {
  key: string
  /** 是否对应一次真实模型生成请求（`lead_` 保底分段为 false）。 */
  isGeneration: boolean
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
  options: { includeAllText?: boolean; isInFlight?: boolean } = {},
): ProcessSegment[] {
  const isInFlight = options.isInFlight ?? true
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
          isGeneration: true,
          model: span.name || undefined,
          durationMs: span.duration_ms ?? null,
          usage: span.usage ?? output.usage ?? data.details?.usage ?? null,
          inputContext: data.input,
          thinking,
          text: content,
          toolSpans: [],
          live: !span.ended_at && isInFlight,
        },
        hadToolCalls: Array.isArray(output.tool_calls) && output.tool_calls.length > 0,
      }
      drafts.push(current)
    } else if (current) {
      current.segment.toolSpans.push(span)
    } else {
      // 兼容仅有工具/兜底数据而无 generation span 的历史或合成消息：归入保底分段。
      current = {
        segment: { key: `lead_${drafts.length}`, isGeneration: false, toolSpans: [span], live: false },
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
export function buildMessageSegments(
  spans: AgentTraceSpan[] | undefined,
  fallbackThought?: string,
  live = false,
): ProcessSegment[] {
  const segments = buildProcessSegments(spans, { isInFlight: live })
  if (!fallbackThought) return segments
  const generationCount = segments.filter((s) => s.isGeneration).length
  if (generationCount === 0) {
    // 没有任何 generation span（旧数据/合成消息）：思考补在保底分段上方；无分段时建 1 个兜底分段。
    if (segments.length > 0) {
      segments[0] = { ...segments[0], thinking: segments[0].thinking || fallbackThought }
    } else {
      segments.push({
        key: 'fallback_thought',
        isGeneration: false,
        thinking: fallbackThought,
        toolSpans: [],
        live,
      })
    }
    return segments
  }
  if (generationCount === 1 && !segments.some((s) => s.thinking)) {
    // 恰好 1 个 generation span 且无 thinking（旧版仅落 summary.reasoning）：回填到该唯一分段，
    // 绝不在工具后追加第二个幽灵分段；多 generation span 场景一律以各 span 自身思考为准。
    const index = segments.findIndex((s) => s.isGeneration)
    segments[index] = { ...segments[index], thinking: fallbackThought }
  }
  return segments
}

export function processStats(spans: AgentTraceSpan[] | undefined, summary?: AgentTraceSummary | null) {
  const visible = (spans ?? []).filter((span) => !isRootAgentSpan(span))
  const summed = visible.reduce(
    (acc, span) => {
      const usage = span.usage ?? (span.data as any)?.usage
      acc.total += usage?.total_tokens || 0
      acc.prompt += usage?.prompt_tokens || 0
      acc.completion += usage?.completion_tokens || 0
      acc.duration += span.duration_ms || 0
      return acc
    },
    { total: 0, prompt: 0, completion: 0, duration: 0 },
  )
  return {
    totalTokens: summary?.total_tokens ?? (summed.total > 0 ? summed.total : null),
    promptTokens: summary?.prompt_tokens ?? (summed.prompt > 0 ? summed.prompt : null),
    completionTokens: summary?.completion_tokens ?? (summed.completion > 0 ? summed.completion : null),
    durationMs: summary?.duration_ms ?? (summed.duration > 0 ? summed.duration : null),
    roundCount: visible.filter((span) => span.type === 'generation').length,
    toolCount: visible.filter((span) => span.type === 'tool').length,
  }
}

/** 统一「思考与执行过程」折叠总卡：在途默认展开，落定自动收起，内容按模型请求分段。 */
export function ProcessTimeline({
  segments,
  isInFlight,
  stats,
  pendingApprovalToolIds = [],
  messageStatus,
}: {
  segments: ProcessSegment[]
  isInFlight: boolean
  stats: ReturnType<typeof processStats>
  pendingApprovalToolIds?: string[]
  /** 回答级终态：失败与中断需要反映到轮次状态上。 */
  messageStatus?: AssistantMessageStatus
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
          <ProcessSegments
            segments={segments}
            isInFlight={isInFlight}
            pendingApprovalToolIds={pendingApprovalToolIds}
            messageStatus={messageStatus}
          />
        </div>
      )}
    </div>
  )
}

type RoundStatus =
  | 'generating'
  | 'tool_running'
  | 'pending_approval'
  | 'interrupted'
  | 'error'
  | 'completed'

/** 轮次状态的文字与色调同表维护，避免同键的两张表彼此漂移。 */
const ROUND_STATUS_META: Record<RoundStatus, { label: string; tone: string }> = {
  generating: { label: '生成中', tone: 'text-primary' },
  tool_running: { label: '工具执行中', tone: 'text-blue-600 dark:text-blue-400' },
  pending_approval: { label: '待审批', tone: 'text-amber-600 dark:text-amber-400' },
  interrupted: { label: '中断', tone: 'text-amber-600 dark:text-amber-400' },
  error: { label: '出错', tone: 'text-destructive' },
  completed: { label: '已完成', tone: 'text-emerald-600 dark:text-emerald-400' },
}

/** 工具 span 的结束态：报错优先于未结束，缺结束时间且无错误才算仍在运行。 */
type SpanOutcome = 'running' | 'error' | 'completed'

function getSpanOutcome(span: AgentTraceSpan): SpanOutcome {
  if (span.error) return 'error'
  if (!span.ended_at) return 'running'
  return 'completed'
}

/** 工具 span 是否正在等待人工审批（流式审批事件与轮询 Span 详情两种来源）。 */
function isToolPendingApproval(span: AgentTraceSpan, pendingApprovalToolIds: string[]): boolean {
  if (span.ended_at || span.error) return false
  const id = span.id ? String(span.id) : ''
  if (id && pendingApprovalToolIds.includes(id)) return true
  return isPendingApprovalDetails((span.data as any)?.details)
}

/**
 * 推理轮次状态：只按该轮真实事件推断，工具仍在执行时绝不提前标成已完成。
 * 末轮还要反映回答级终态：模型调用失败归为出错，被中止归为中断。
 */
function getRoundStatus(
  segment: ProcessSegment,
  isInFlight: boolean,
  pendingApprovalToolIds: string[],
  context: { isLastGeneration: boolean; messageStatus?: AssistantMessageStatus },
): RoundStatus {
  if (segment.toolSpans.some((span) => isToolPendingApproval(span, pendingApprovalToolIds))) {
    return 'pending_approval'
  }
  if (isInFlight && segment.toolSpans.some((span) => !span.ended_at && !span.error)) {
    return 'tool_running'
  }
  if (segment.live) return 'generating'
  if (context.isLastGeneration) {
    if (context.messageStatus === 'failed') return 'error'
    if (context.messageStatus === 'interrupted') return 'interrupted'
  }
  if (segment.toolSpans.some((span) => Boolean(span.error))) return 'error'
  return 'completed'
}

/** 折叠/标题上的简短动作名：按工具出现顺序去重，便于一眼看出本轮做了什么。 */
function summarizeSegmentActions(segment: ProcessSegment): string {
  const names: string[] = []
  for (const span of segment.toolSpans) {
    const name = getToolDisplayName(span.name)
    if (!names.includes(name)) names.push(name)
  }
  return names.join('、')
}

/** 折叠布局：最近一轮展开，前两轮各一行摘要，更早的轮次归入「更早的轮次」入口。 */
type RoundLayout = 'expanded' | 'collapsed' | 'hidden'

function defaultRoundLayout(roundsFromEnd: number): RoundLayout {
  if (roundsFromEnd === 0) return 'expanded'
  if (roundsFromEnd <= 2) return 'collapsed'
  return 'hidden'
}

interface RoundMeta {
  roundNumber: number
  roundStatus: RoundStatus
  actionLabel: string
  isCurrentRound: boolean
  defaultLayout: RoundLayout
}

/** 按请求分段的过程视图：主会话过程总卡与子智能体内部轨迹共用同一套渲染。 */
function ProcessSegments({
  segments,
  isInFlight,
  pendingApprovalToolIds,
  messageStatus,
}: {
  segments: ProcessSegment[]
  isInFlight: boolean
  pendingApprovalToolIds: string[]
  messageStatus?: AssistantMessageStatus
}) {
  // 用户手动展开/收起的轮次：新轮次到来、增量更新与轮询刷新都尊重该选择。
  const [roundOverrides, setRoundOverrides] = useState<Record<string, 'expanded' | 'collapsed'>>({})
  const [earlierOpen, setEarlierOpen] = useState(false)

  const lastGenerationIndex = segments.reduce(
    (last, segment, index) => (segment.isGeneration ? index : last),
    -1,
  )
  const generationCount = segments.filter((segment) => segment.isGeneration).length

  let seenRounds = 0
  const metas: Array<RoundMeta | null> = segments.map((segment, index) => {
    if (!segment.isGeneration) return null
    const roundNumber = ++seenRounds
    const isLastGeneration = index === lastGenerationIndex
    return {
      roundNumber,
      isCurrentRound: isInFlight && isLastGeneration,
      roundStatus: getRoundStatus(segment, isInFlight, pendingApprovalToolIds, {
        isLastGeneration,
        messageStatus,
      }),
      actionLabel: summarizeSegmentActions(segment),
      defaultLayout: defaultRoundLayout(generationCount - roundNumber),
    }
  })

  // 轮次身份按推理轮次序号（而非 span id）：在飞的 span id 可能在流式/轮询投影间变化，
  // 阅读位置与手动展开必须跨这种投影切换保持在同一轮上。
  const roundKeyOf = (index: number): string => {
    const meta = metas[index]
    return meta ? `round_${meta.roundNumber}` : segments[index].key
  }

  const layouts: RoundLayout[] = segments.map((_segment, index) => {
    const meta = metas[index]
    if (!meta) return 'expanded'
    const override = roundOverrides[roundKeyOf(index)]
    if (override === 'expanded') return 'expanded'
    if (meta.defaultLayout === 'hidden') return 'hidden'
    return override === 'collapsed' ? 'collapsed' : meta.defaultLayout
  })

  const markRoundExpanded = (key: string) => {
    setRoundOverrides((prev) => (prev[key] === 'expanded' ? prev : { ...prev, [key]: 'expanded' }))
  }

  const toggleRound = (index: number) => {
    const meta = metas[index]
    if (!meta) return
    const key = roundKeyOf(index)
    const collapsed = layouts[index] === 'expanded'
    const nextOverride: 'expanded' | 'collapsed' | null = collapsed
      ? // 本来属于「更早的轮次」的轮次收起后回到入口内，不留下滞存的单行摘要。
        meta.defaultLayout === 'hidden'
        ? null
        : 'collapsed'
      : 'expanded'
    setRoundOverrides((prev) => {
      const next = { ...prev }
      if (nextOverride) next[key] = nextOverride
      else delete next[key]
      return next
    })
  }

  const hiddenIndices = layouts.reduce<number[]>(
    (hidden, layout, index) => (layout === 'hidden' ? [...hidden, index] : hidden),
    [],
  )

  const blocks: ReactNode[] = []
  const pushDivider = (key: string) => {
    if (blocks.length === 0) return
    blocks.push(
      <div
        key={`divider_${key}`}
        data-testid="process-segment-divider"
        className="border-t border-border/70"
      />,
    )
  }
  segments.forEach((segment, index) => {
    const meta = metas[index]
    if (layouts[index] === 'hidden') {
      if (meta && hiddenIndices[0] === index) {
        pushDivider('earlier_rounds')
        blocks.push(
          <EarlierRounds
            key="earlier_rounds"
            rounds={hiddenIndices.map((hiddenIndex) => ({
              key: roundKeyOf(hiddenIndex),
              meta: metas[hiddenIndex]!,
            }))}
            open={earlierOpen}
            onToggle={() => setEarlierOpen((v) => !v)}
            onOpenRound={(key) => markRoundExpanded(key)}
          />,
        )
      }
      return
    }
    const key = roundKeyOf(index)
    pushDivider(key)
    blocks.push(
      <ProcessSegmentItem
        key={key}
        segment={segment}
        isInFlight={isInFlight}
        pendingApprovalToolIds={pendingApprovalToolIds}
        messageStatus={messageStatus}
        meta={meta}
        expanded={layouts[index] === 'expanded'}
        onToggleRound={() => toggleRound(index)}
        onUserExpand={meta ? () => markRoundExpanded(key) : undefined}
      />,
    )
  })

  return <>{blocks}</>
}

/** 更早的轮次入口：只展开按原始编号与时间顺序排列的标题列表，任一轮可单独查看。 */
function EarlierRounds({
  rounds,
  open,
  onToggle,
  onOpenRound,
}: {
  rounds: Array<{ key: string; meta: RoundMeta }>
  open: boolean
  onToggle: () => void
  onOpenRound: (key: string) => void
}) {
  return (
    <div data-testid="process-earlier" className="px-3 py-2">
      <button
        type="button"
        data-testid="process-earlier-toggle"
        aria-expanded={open}
        onClick={onToggle}
        className="flex items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground transition-colors"
      >
        {open ? <ChevronUp className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
        <span>{open ? `收起更早的 ${rounds.length} 轮` : `查看更早的 ${rounds.length} 轮`}</span>
      </button>
      {open && (
        <div data-testid="process-earlier-list" className="mt-1 space-y-0.5">
          {rounds.map(({ key, meta }) => (
            <RoundHeader
              key={key}
              meta={meta}
              expanded={false}
              onToggle={() => onOpenRound(key)}
            />
          ))}
        </div>
      )}
    </div>
  )
}

/** 推理轮次标题行：编号优先，附带文字状态；同时是展开/收起该轮的操作入口。 */
function RoundHeader({
  meta,
  expanded,
  onToggle,
}: {
  meta: RoundMeta
  expanded: boolean
  onToggle: () => void
}) {
  const { roundNumber, roundStatus, actionLabel, isCurrentRound } = meta
  const statusMeta = ROUND_STATUS_META[roundStatus]
  return (
    <button
      type="button"
      data-testid="process-round-header"
      aria-current={isCurrentRound ? 'step' : undefined}
      aria-expanded={expanded}
      onClick={onToggle}
      className={`w-full flex items-center gap-1.5 rounded-md text-left transition-colors hover:bg-muted/40 ${
        isCurrentRound
          ? 'text-xs font-semibold text-primary bg-primary/10 px-2 py-1 -mx-2'
          : 'text-[11px] font-medium text-muted-foreground px-1.5 py-1'
      }`}
    >
      {expanded ? (
        <ChevronDown className="w-3 h-3 flex-shrink-0" />
      ) : (
        <ChevronRight className="w-3 h-3 flex-shrink-0" />
      )}
      <span className="flex-shrink-0">第 {roundNumber} 轮</span>
      <span className="text-muted-foreground">·</span>
      <span className={`font-semibold ${statusMeta.tone}`}>{statusMeta.label}</span>
      {actionLabel && (
        <>
          <span className="text-muted-foreground">·</span>
          <span className="font-normal text-muted-foreground truncate">{actionLabel}</span>
        </>
      )}
    </button>
  )
}

function ProcessSegmentItem({
  segment,
  isInFlight,
  pendingApprovalToolIds,
  messageStatus,
  meta,
  expanded = true,
  onToggleRound,
  onUserExpand,
}: {
  segment: ProcessSegment
  isInFlight: boolean
  pendingApprovalToolIds: string[]
  messageStatus?: AssistantMessageStatus
  /** 该分段所属的推理轮次；缺失分段信息的旧记录回退段为 null。 */
  meta: RoundMeta | null
  expanded?: boolean
  onToggleRound?: () => void
  /** 用户在本轮内主动展开详情（思考全文/上下文/工具详情）时告知上层保留该轮。 */
  onUserExpand?: () => void
}) {
  const [contextOpen, setContextOpen] = useState(false)
  const usage = segment.usage
  const duration = formatDuration(segment.durationMs ?? null)
  const inputContext = segment.inputContext
  const hasContext = Array.isArray(inputContext)
    ? inputContext.length > 0
    : inputContext !== undefined && inputContext !== null && inputContext !== ''

  const roundHeader = meta ? (
    <RoundHeader meta={meta} expanded={expanded} onToggle={onToggleRound ?? (() => undefined)} />
  ) : null

  // 收起的轮次只保留一行摘要（编号 + 状态 + 动作），点开后才铺开本轮详情。
  if (!expanded) {
    return (
      <div data-testid="process-segment" className="px-3 py-1.5">
        {roundHeader}
      </div>
    )
  }

  return (
    <div data-testid="process-segment" className="px-3 py-2.5 space-y-2">
      {/* 0. 推理轮次标题：编号优先，附带文字状态；缺失分段信息的回退段不虚构轮次 */}
      {roundHeader}

      {/* 1. 段首轻量元信息栏与按需上下文抽屉 */}
      <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <div className="flex items-center gap-1.5 min-w-0">
          <Cpu className="w-3 h-3 flex-shrink-0 text-muted-foreground/80" />
          <span className="truncate font-mono">{segment.model || 'LLM'}</span>
          {segment.live && !meta && (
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
              onClick={() => {
                if (!contextOpen) onUserExpand?.()
                setContextOpen((v) => !v)
              }}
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
      {segment.thinking && <ThinkingBlock thinking={segment.thinking} onExpandFull={onUserExpand} />}

      {/* 3. 中途过渡文本：无左竖线 + 高对比正文色 + 完整 GFM Markdown */}
      {segment.text && (
        <div data-testid="process-mid-text" className="text-foreground [overflow-wrap:anywhere]">
          <MarkdownContent text={segment.text} />
        </div>
      )}

      {/* 4. 工具调用交互子卡片 */}
      {segment.toolSpans.length > 0 && (
        <div className="space-y-1.5">
          {segment.toolSpans.map((span, index) => (
            <TraceSpanCard
              key={span.id || index}
              span={span}
              isInFlight={isInFlight}
              pendingApprovalToolIds={pendingApprovalToolIds}
              messageStatus={messageStatus}
              onExpandDetails={onUserExpand}
            />
          ))}
        </div>
      )}
    </div>
  )
}

const THINKING_LINE_HEIGHT = 1.625
const PREVIEW_LINES = 3
const FULL_MAX_LINES = 12

/**
 * 模型思考：默认只预览渲染后末尾 3 行（显式换行与窄屏自动折行都计入），
 * 可原地展开约 12 行高的全文滚动区；全文在底部时跟随新增内容，上滚后保留阅读位置。
 */
function ThinkingBlock({
  thinking,
  onExpandFull,
}: {
  thinking: string
  /** 用户主动展开全文时通知所属轮次保留展开状态。 */
  onExpandFull?: () => void
}) {
  const [expanded, setExpanded] = useState(false)
  const [overflowing, setOverflowing] = useState(
    () => thinking.split(/\r?\n/).length > PREVIEW_LINES,
  )
  const previewRef = useRef<HTMLDivElement>(null)
  const previewInnerRef = useRef<HTMLDivElement>(null)
  const fullRef = useRef<HTMLDivElement>(null)
  const followRef = useRef(true)

  useEffect(() => {
    const el = previewRef.current
    if (!el) return
    const measure = () => {
      const explicitOverflow = thinking.split(/\r?\n/).length > PREVIEW_LINES
      const inner = previewInnerRef.current
      // 预览容器把内容底部对齐，溢出的上部不计入 scrollHeight，因此比较内容实际渲染高度。
      const wrappedOverflow = Boolean(
        inner && inner.getBoundingClientRect().height > el.getBoundingClientRect().height + 1,
      )
      setOverflowing(explicitOverflow || wrappedOverflow)
    }
    measure()
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null
    observer?.observe(el)
    window.addEventListener('resize', measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [thinking, expanded])

  useLayoutEffect(() => {
    if (!expanded || !followRef.current) return
    const el = fullRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [expanded, thinking])

  const toggle = () => {
    if (!expanded) onExpandFull?.()
    setExpanded((prev) => {
      if (!prev) followRef.current = true
      return !prev
    })
  }

  const handleFullScroll = () => {
    const el = fullRef.current
    if (!el) return
    followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 4
  }

  return (
    <div data-testid="process-thinking" className="border-l-2 border-primary/40 pl-3">
      <div className="flex items-center justify-between gap-2 text-[11px] text-primary/80 mb-1">
        <span className="flex items-center gap-1">
          <Sparkles className="w-3 h-3" />
          <span>模型思考</span>
        </span>
        {(overflowing || expanded) && (
          <button
            type="button"
            data-testid="process-thinking-toggle"
            aria-expanded={expanded}
            onClick={toggle}
            className="text-primary/80 hover:text-primary underline-offset-2 hover:underline"
          >
            {expanded ? '收起全文' : '查看全文'}
          </button>
        )}
      </div>
      {expanded ? (
        <div
          ref={fullRef}
          data-testid="process-thinking-full"
          onScroll={handleFullScroll}
          className="text-muted-foreground whitespace-pre-wrap [overflow-wrap:anywhere] overflow-y-auto"
          style={{
            lineHeight: THINKING_LINE_HEIGHT,
            maxHeight: `calc(${FULL_MAX_LINES} * ${THINKING_LINE_HEIGHT}em)`,
          }}
        >
          {thinking}
        </div>
      ) : (
        <div
          ref={previewRef}
          data-testid="process-thinking-preview"
          className="text-muted-foreground whitespace-pre-wrap [overflow-wrap:anywhere] overflow-hidden flex flex-col justify-end"
          style={{
            lineHeight: THINKING_LINE_HEIGHT,
            maxHeight: `calc(${PREVIEW_LINES} * ${THINKING_LINE_HEIGHT}em)`,
          }}
        >
          {/* 底部对齐：超出预览高度时裁掉顶部旧行，只露出末尾预览行 */}
          <div ref={previewInnerRef} className="flex-shrink-0">
            {thinking}
          </div>
        </div>
      )}
    </div>
  )
}

function TraceSpanCard({
  span,
  isInFlight,
  pendingApprovalToolIds,
  messageStatus,
  onExpandDetails,
}: {
  span: AgentTraceSpan
  isInFlight: boolean
  pendingApprovalToolIds: string[]
  /** 回答级终态：未成功结束的委派子级沿用与主智能体相同的轮次状态规则。 */
  messageStatus?: AssistantMessageStatus
  /** 用户主动展开工具详情时通知所属轮次保留展开状态。 */
  onExpandDetails?: () => void
}) {
  const [expanded, setExpanded] = useState(false)
  const toolName = span.name
  const displayName = getToolDisplayName(toolName)
  const spanOutcome = getSpanOutcome(span)
  const isRunning = spanOutcome === 'running'
  const isError = spanOutcome === 'error'
  const agentName = span.agent_name || (span.agent_id === 'orchestrator' ? 'Orchestrator' : span.agent_id ? span.agent_id : 'Orchestrator')
  const isOrchestrator = span.agent_id === 'orchestrator'

  const rawData = span.data || {}
  const rawInput = (rawData as Record<string, unknown>).input ?? (rawData as Record<string, unknown>).args
  const rawOutput = (rawData as Record<string, unknown>).output ?? (rawData as Record<string, unknown>).result ?? (rawData as Record<string, unknown>).content
  const childSpans: AgentTraceSpan[] = Array.isArray((rawData as any)?.details?.spans)
    ? (rawData as any).details.spans
    : []
  // 该 span 已明确成功结束（有结束时间且无错误）时子级轨迹是既成事实：不再继承父级后续的
  // 在途/失败/中断状态，只按子级自身证据展示；未完成或出错的仍沿用父级状态。
  const spanCompleted = spanOutcome === 'completed'
  const childIsInFlight = isInFlight && !spanCompleted
  const childMessageStatus = spanCompleted ? undefined : messageStatus
  // 子智能体内部轨迹复用同一套按请求分段的统一过程视图（含收尾分段的结论文本）。
  const childSegments = buildProcessSegments(childSpans, {
    includeAllText: true,
    isInFlight: childIsInFlight,
  })

  const usage = span.usage || (rawData as any)?.usage || (rawData as any)?.details?.usage
  const formattedInput = rawInput !== undefined ? (typeof rawInput === 'object' ? JSON.stringify(rawInput, null, 2) : String(rawInput)) : ''
  const formattedOutput = rawOutput !== undefined ? (typeof rawOutput === 'object' ? JSON.stringify(rawOutput, null, 2) : String(rawOutput)) : ''
  const formattedError = span.error ? (typeof span.error === 'object' ? JSON.stringify(span.error, null, 2) : String(span.error)) : ''

  return (
    <div data-testid="process-tool" className="border border-border/70 rounded-md bg-background/50 overflow-hidden text-xs">
      <div
        data-testid="process-tool-header"
        onClick={() => {
          if (!expanded) onExpandDetails?.()
          setExpanded(!expanded)
        }}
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
                <ProcessSegments
                  segments={childSegments}
                  isInFlight={childIsInFlight}
                  pendingApprovalToolIds={pendingApprovalToolIds}
                  messageStatus={childMessageStatus}
                />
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
