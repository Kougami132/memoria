import { Button } from '@/components/ui/button'
import { useEffect, useMemo, useRef, useState, type ReactNode, type UIEvent } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useParams } from 'react-router-dom'
import { Badge } from '@/components/ui/badge'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Check,
  Copy,
  AlertCircle,
  Bot,
  BookOpen,
  ChevronDown,
  ChevronUp,
  Pencil,
  Plus,
  ArrowUp,
  RotateCcw,
  Sparkles,
  Square,
  Trash2,
  BrainCircuit,
  Globe,
  Terminal,
  MessageSquarePlus,
} from 'lucide-react'
import * as api from '@/api'
import type {
  AgentTraceSpan,
  AgentTraceSummary,
  AssistantMessageStatus,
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
import { formatContextWindow } from '@/lib/model-spec'
import { generateId } from '@/lib/utils'
import { MarkdownContent } from '@/components/MarkdownContent'
import { CompactionDivider, CompactionRecovery, ContextDetails, ContextRing } from '@/components/SessionContext'
import type { CompactionRecord } from '../../../shared/context-usage.ts'
import {
  isSendingMessageId,
  isTempMessageId,
  matchesMessageId,
  parseEntryMessageId,
  sendingMessageId,
  submissionMessageId,
  tempMessageId,
} from '../../../shared/types.ts'
import {
  ProcessTimeline,
  buildMessageSegments,
  processStats,
} from '@/components/ProcessTimeline'

const MODEL_KEY_SEP = '::'

/** 把 `(provider, modelId)` 编码为选择器键值；模型标识自身含 `::` 时仍可无损还原。 */
const encodeModelKey = (provider: string, modelId: string) =>
  `${provider}${MODEL_KEY_SEP}${modelId}`

/** 按首个分隔符切分还原 `(provider, modelId)`，避免模型标识含 `::` 时被截断。 */
const decodeModelKey = (key: string): [string, string] | null => {
  const idx = key.indexOf(MODEL_KEY_SEP)
  if (idx <= 0) return null
  return [key.slice(0, idx), key.slice(idx + MODEL_KEY_SEP.length)]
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
  inputId?: string
  thought: string
  thoughtExpanded: boolean
  traces: AgentTraceSpan[]
  answer: string
  isStreaming: boolean
  /** 同一轮可能并发触发多个 host_exec 审批，必须按队列保存，不能只留最后一个。 */
  pendingApprovals: HostApprovalPrompt[]
  retryStatus?: string
  compacting?: boolean
  error?: string
}

function startReply(inputId?: string): StreamingAssistantState {
  return { inputId, thought: '', thoughtExpanded: true, traces: [], answer: '', isStreaming: true, pendingApprovals: [] }
}

// 一条或多条插话可以排在当前回答之后，不能只检查消息列表的末行。
function hasActiveReply(messages: Message[]) {
  return messages.some((m) => m.status === 'streaming' || m.status === 'pending_approval' ||
    (m.status === 'approved' && !m.content))
}

/** 一路流式运行只属于它自己的会话：切走时不能继续渲染在别人的会话里。 */
interface ActiveStream {
  sessionId: string
  controller: AbortController
  state: StreamingAssistantState
}

// 条目 ID 跨会话分配，未必连续。临时消息和在途回答总在已有记录之后。
function withCompactions(messages: Message[], history: CompactionRecord[] = []) {
  if (!history.length) return messages
  const rows: (Message | CompactionRecord)[] = []
  let next = 0
  for (const msg of messages) {
    const entryId = msg.entry_id ?? parseEntryMessageId(msg.id)
    while (next < history.length && (!entryId || history[next].entryId < entryId)) {
      rows.push(history[next++])
    }
    rows.push(msg)
  }
  return rows.concat(history.slice(next))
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
  const [sendError, setSendError] = useState('')
  const failedSendBySessionRef = useRef<Map<string, { text: string; error: string }>>(new Map())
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
  // 插话提交或生效前发出的轮询，不能覆盖之后的用户消息或把等待状态加回来。
  const messageRevision = useRef(0)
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

  const queryClient = useQueryClient()
  const { data: sessions = [], refetch: refetchSessions } = useQuery({
    queryKey: ['agent-sessions'],
    queryFn: api.listAgentSessions,
    refetchInterval: ({ state }) => state.data?.some((s) => s.id !== activeSessionId && s.contextUsage?.status === 'compacting')
      ? 3000 : false,
  })

  const { data: sessionDetail } = useQuery({
    queryKey: ['agent-session', activeSessionId],
    queryFn: () => api.getAgentSession(activeSessionId!),
    enabled: !!activeSessionId,
    retry: false,
    // run_end 只结束回答。若后台压缩仍在运行，继续读取详情，发送框无需等待。
    refetchInterval: ({ state }) => state.data?.contextUsage?.status === 'compacting' ? 1500 : false,
  })

  const refreshSession = (id: string) => {
    void queryClient.invalidateQueries({ queryKey: ['agent-session', id] })
    void refetchSessions()
  }

  // 详情可能比列表更晚拿到后台任务的最终结果。切走后该会话的圆环也要保留新读数。
  useEffect(() => {
    if (!sessionDetail?.contextUsage) return
    const usage = { ...sessionDetail.contextUsage, history: undefined }
    queryClient.setQueryData<api.Session[]>(['agent-sessions'], (prev) =>
      prev?.map((row) => row.id === sessionDetail.id ? { ...row, contextUsage: usage } : row),
    )
  }, [sessionDetail, queryClient])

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

  // 显式选择只适用于当前页面的对应会话。切换会话不应带走模型和窗口。
  const [modelChoices, setModelChoices] = useState<Record<string, api.AvailableModelOption>>({})
  const chosenModel = modelChoices[activeSessionId ?? '']
  const defaultModel = { provider: settings?.default_provider || 'default', modelId: settings?.llm_model || '' }
  const modelFor = (id: string) => modelChoices[id] ?? defaultModel
  const { provider: modelProvider, modelId } = modelFor(activeSessionId ?? '')
  const [modelMenuOpen, setModelMenuOpen] = useState(false)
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
    const next = encodeModelKey(settings.default_provider || 'default', settings.llm_model)
    if (lastDefaultModelRef.current === next) return
    lastDefaultModelRef.current = next
    setModelChoices({})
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

  // 切换会话时清空草稿并恢复底部跟随，避免把 A 会话没发出去的内容发进 B 会话；若该会话后台提交失败则恢复提示与原文。
  useEffect(() => {
    const pendingFailure = activeSessionId ? failedSendBySessionRef.current.get(activeSessionId) : undefined
    if (pendingFailure && activeSessionId) {
      failedSendBySessionRef.current.delete(activeSessionId)
      setInput(pendingFailure.text)
      setSendError(pendingFailure.error)
    } else {
      setInput('')
      setSendError('')
    }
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

  const mergePolledMessages = (prev: Message[], msgs: Message[], targetSessionId: string): Message[] => {
    if (prev.some((m) => m.status === 'queued' && isSendingMessageId(m.id))) return prev
    if (
      msgs.length === 0 &&
      currentSessionIdRef.current === targetSessionId &&
      prev.some((m) => isTempMessageId(m.id))
    ) {
      return prev
    }
    return msgs
  }

  const pollSessionMessages = async (
    targetSessionId: string,
    schedule: (next: () => void, delayMs: number) => void,
    isActive: () => boolean,
    refreshUsage = false,
  ) => {
    try {
      const revision = messageRevision.current
      const rawMsgs = await api.getAgentMessages(targetSessionId)
      if (!isActive()) return
      if (revision !== messageRevision.current) {
        schedule(() => void pollSessionMessages(targetSessionId, schedule, isActive, refreshUsage), 0)
        return
      }
      // 刷新或切回后没有本地事件流，跟随原有消息轮询一起更新占用。
      if (refreshUsage) {
        void queryClient.invalidateQueries({ queryKey: ['agent-session', targetSessionId] })
      }
      const msgs = sanitizePolledMessages(rawMsgs)
      setMessages((prev) => mergePolledMessages(prev, msgs, targetSessionId))
      if (hasActiveReply(msgs)) {
        schedule(() => void pollSessionMessages(targetSessionId, schedule, isActive, true), 1500)
      }
    } catch (err) {
      console.error('Failed to fetch agent messages:', err)
    }
  }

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
    let pollTimer: ReturnType<typeof setTimeout> | null = null
    const schedule = (next: () => void, delayMs: number) => {
      pollTimer = setTimeout(next, delayMs)
    }
    void pollSessionMessages(activeSessionId, schedule, () => isMounted)

    return () => {
      isMounted = false
      if (pollTimer) clearTimeout(pollTimer)
    }
  }, [activeSessionId, queryClient])

  const handleMessagesScroll = (event?: UIEvent<HTMLDivElement>) => {
    const el = messagesContainerRef.current
    if (!el) return
    const target = event?.target as HTMLElement | null
    // 嵌套滚动区（如思考全文）向上翻阅时同样暂停整页跟随，避免新输出把正在阅读的内容拉出视野；
    // 该区回到底部且消息区本身在底部时再恢复跟随。
    if (target && target !== el && el.contains(target) && target.scrollHeight - target.scrollTop - target.clientHeight >= 4) {
      stickToBottomRef.current = false
      return
    }
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 64
    stickToBottomRef.current = atBottom
  }

  // 只有当前会话自己的运行才算「本页正在响应」。
  const streamState = activeStream && activeStream.sessionId === (activeSessionId ?? '') ? activeStream.state : null

  useEffect(() => {
    if (!stickToBottomRef.current) return
    // 平滑滚动的中间帧也会触发 scroll，被误认为用户上滚。压缩分隔记录可晚于最后一条消息。
    messagesEndRef.current?.scrollIntoView({ behavior: 'instant' })
  }, [messages, streamState, sessionDetail?.contextUsage?.status, sessionDetail?.contextUsage?.compactionCount])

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
    attachOnly = false,
  ) => {
    currentSendingTextRef.current = text
    currentTempUserMsgIdRef.current = userMsgId ?? null
    currentUserMsgIdRef.current = null
    const abortController = new AbortController()
    abortControllerRef.current = abortController
    const ownsStream = () => abortControllerRef.current === abortController

    // 先归到目标会话（新会话尚未分配 id 时用空串），init 拿到真实 id 后再改归属。
    let streamOwner = targetSessionId || activeSessionId || ''
    const isNewConversation = !targetSessionId && !activeSessionId
    stickToBottomRef.current = true
    setActiveStream({
      sessionId: streamOwner,
      controller: abortController,
      state: startReply(),
    })
    const updateStream = (updater: (prev: StreamingAssistantState) => StreamingAssistantState | null) => {
      setActiveStream((prev) => {
        if (prev?.controller !== abortController) return prev
        const next = updater(prev.state)
        return next ? { ...prev, state: next } : null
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
        attachOnly,
      })) {
        if (event.type === 'init') {
          if (!ownsStream()) {
            currentSessionId = event.session_id || currentSessionId
            continue
          }
          if (event.user_message_id) {
            currentUserMsgIdRef.current = event.user_message_id
          }
          if (event.session_id && event.session_id !== streamOwner) {
            currentSessionId = event.session_id
            currentSessionIdRef.current = event.session_id
            if (isNewConversation && chosenModel) {
              const id = event.session_id
              setModelChoices((prev) => {
                const next = { ...prev, [id]: chosenModel }
                delete next['']
                return next
              })
            }
            // 归属必须和路由同步改，否则跳转后自己的气泡会立刻消失。
            streamOwner = event.session_id
            setActiveStream((prev) => prev?.controller === abortController ? { ...prev, sessionId: event.session_id! } : prev)
            navigate(`/agentic-chat/${encodeURIComponent(event.session_id)}`, { replace: true })
            refetchSessions()
          }
        } else if (event.type === 'input_placed' && currentSessionId && ownsStream()) {
          // 上一回答已完成时，停止生成只能回退新回答的提问。
          if (event.startsRun) {
            currentUserMsgIdRef.current = event.user_message_id ?? null
            currentTempUserMsgIdRef.current = null
            currentSendingTextRef.current = ''
          }
          const isPlaced = (m: Message) =>
            m.status === 'queued' &&
            (m.id === event.requestId ||
              (event.submissionId !== undefined && m.id === submissionMessageId(event.submissionId)))
          const applyHistory = (history: Message[]) => {
            const boundary = history.findIndex((m) => m.id === event.user_message_id)
            if (boundary < 0 || !ownsStream() || viewedSessionIdRef.current !== currentSessionId) return false
            if (event.startsRun) currentSendingTextRef.current = history[boundary].content
            setMessages((prev) => {
              const idx = prev.findIndex((m) => m.id === event.user_message_id)
              const tail = idx >= 0
                ? prev.slice(idx + 1)
                : prev.filter((m) => m.status === 'queued' && !isPlaced(m))
              return [...history.slice(0, boundary + 1), ...tail]
            })
            return true
          }
          // 读取插话之前的过程卡，之后的增量只归新气泡。单次历史读取失败不中断事件流，后台补取。
          if (viewedSessionIdRef.current === currentSessionId) {
            const targetId = currentSessionId
            try {
              applyHistory(await api.getAgentMessages(targetId))
            } catch {
              if (ownsStream() && viewedSessionIdRef.current === targetId) {
                setMessages((prev) =>
                  prev.map((m) => {
                    if (!isPlaced(m)) return m
                    if (event.startsRun) currentSendingTextRef.current = m.content
                    return { ...m, id: event.user_message_id ?? m.id, status: 'completed' }
                  }),
                )
                void api.getAgentMessages(targetId).then(applyHistory).catch(() => {})
              }
            }
          }
          messageRevision.current++
          updateStream((prev) => ({ ...startReply(event.user_message_id), compacting: prev.compacting }))
        } else if (event.type === 'compaction_start' || event.type === 'compaction_end') {
          const compacting = event.type === 'compaction_start'
          updateStream((prev) => ({ ...prev, compacting }))
          if (!compacting && currentSessionId) refreshSession(currentSessionId)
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
          let updatedMsgs: Message[] | null = null
          const finalId = event.session_id || currentSessionId
          if (ownsStream() && event.session_id && event.session_id !== streamOwner) {
            streamOwner = event.session_id
            navigate(`/agentic-chat/${encodeURIComponent(event.session_id)}`, { replace: true })
          }
          if (finalId) {
            refreshSession(finalId)
            while (ownsStream()) {
              const revision = ++messageRevision.current
              updatedMsgs = await api.getAgentMessages(finalId)
              if (revision === messageRevision.current) break
            }
            // 用户可能已经切到别的会话，不要把 A 的消息灌进 B 的列表；保留仍在提交中的插话。
            if (updatedMsgs && ownsStream() && viewedSessionIdRef.current === finalId) {
              const nextMsgs = sanitizePolledMessages(updatedMsgs)
              setMessages((prev) => [
                ...nextMsgs,
                ...prev.filter((m) => m.status === 'queued' && isSendingMessageId(m.id)),
              ])
            }
          }
          updateStream(() => null)
          if (
            finalId &&
            updatedMsgs &&
            hasActiveReply(updatedMsgs) &&
            ownsStream() &&
            viewedSessionIdRef.current === finalId
          ) {
            abortControllerRef.current = null
            void executeAgentStream('', finalId, undefined, undefined, true)
          }
          break
        } else if (event.type === 'error') {
          // 后端已把失败条目落盘时直接切到落定消息视图并卸载 activeStream；
          // 未落盘失败条目（如连接中断）才保留 activeStream 错误态展示。
          const finalId = currentSessionId || activeSessionId || undefined
          let settledFailed = false
          if (finalId) {
            refreshSession(finalId)
            if (!ownsStream()) break
            try {
              const updatedMsgs = await api.getAgentMessages(finalId)
              const last = updatedMsgs[updatedMsgs.length - 1]
              if (last?.role === 'assistant' && last.status === 'failed') {
                if (ownsStream() && viewedSessionIdRef.current === finalId) {
                  setMessages(sanitizePolledMessages(updatedMsgs))
                }
                settledFailed = true
              }
            } catch (err) {
              console.error('Failed to reload failed messages:', err)
            }
          }
          if (settledFailed) {
            updateStream(() => null)
          } else {
            updateStream((prev) => ({ ...prev, isStreaming: false, compacting: false, error: event.detail || '处理失败' }))
          }
          break
        }
      }
   } catch (err: any) {
     if (err.name === 'AbortError') {
       updateStream(() => null)
       return
     }
     if (currentSessionId) refreshSession(currentSessionId)
     updateStream((prev) => ({ ...prev, isStreaming: false, compacting: false, error: err.message || '请求发生错误' }))
   } finally {
     if (ownsStream()) {
       abortControllerRef.current = null
       currentSendingTextRef.current = ''
       currentTempUserMsgIdRef.current = null
       currentUserMsgIdRef.current = null
     }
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
        if (messages[i].role === 'user' && messages[i].status !== 'queued') {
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
          if (prev[i].role === 'user' && prev[i].status !== 'queued') {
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
        refreshSession(sessId)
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
    setSendError('')

    const userMsg: Message = {
      id: tempMessageId(),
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
      const targetIdx = messages.findIndex((m) => matchesMessageId(m.id, messageId))
      const keptMessages = targetIdx >= 0 ? messages.slice(0, targetIdx) : messages
      const userMsg: Message = {
        id: tempMessageId(),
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
    const targetIdx = messages.findIndex((m) => matchesMessageId(m.id, assistantMsgId))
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
    messageRevision.current++
    const requestId = sendingMessageId(generateId())
    failedSendBySessionRef.current.delete(sessId)
    setSendError('')
    const activated = extractActivatedMentionIds(text, mentionTargets, mention.getSelectedTargets())
    setInput('')
    mention.close()
    mention.clearSelected()
    setMessages((prev) => [
      ...prev,
      {
        id: requestId,
        session_id: sessId,
        role: 'user',
        content: text,
        status: 'queued',
        metadata: { whenBusy },
        created_at: new Date().toISOString(),
        sources: [],
      },
    ])
    try {
      const { submissionId } = await api.submitToConversation(sessId, {
        content: text,
        requestId,
        whenBusy,
        activateKbIds: activated.kbIds.length > 0 ? activated.kbIds : undefined,
        activateHostIds: activated.hostIds.length > 0 ? activated.hostIds : undefined,
      })
      messageRevision.current++
      if (viewedSessionIdRef.current === sessId) {
        const nextId = submissionMessageId(submissionId)
        setMessages((prev) => prev.map((m) => m.id === requestId ? { ...m, id: nextId } : m))
        if (!abortControllerRef.current) {
          void executeAgentStream(text, sessId, nextId, undefined, true)
        }
      }
    } catch {
      const kind = whenBusy === 'steer' ? '插话' : '追问'
      if (viewedSessionIdRef.current !== sessId) {
        const existing = failedSendBySessionRef.current.get(sessId)
        failedSendBySessionRef.current.set(sessId, {
          text: existing ? existing.text : text,
          error: `${kind}发送失败，请重试。${existing ? text : ''}`,
        })
        return
      }
      setMessages((prev) => prev.filter((m) => m.id !== requestId))
      setInput((draft) => draft || text)
      setSendError(`${kind}发送失败，请重试。${inputRef.current?.value ? text : ''}`)
    } finally {
      messageRevision.current++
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
        const targetId = activeSessionId
        const schedule = (next: () => void, delayMs: number) => {
          setTimeout(next, delayMs)
        }
        schedule(() => void pollSessionMessages(targetId, schedule, () => viewedSessionIdRef.current === targetId), 800)
      }
   } catch (err) {
     console.error('Failed to respond to approval:', err)
   }
 }

  const isResponding = Boolean(streamState?.isStreaming || hasActiveReply(messages))

  // 顶栏模型选择器：按模型渠道分组展示文本生成模型，并为每个选项标注紧凑上下文窗口容量。
  const modelGroups: Array<[string, { providerName: string; models: api.AvailableModelOption[] }]> = []
  {
    const byProvider = new Map<string, { providerName: string; models: api.AvailableModelOption[] }>()
    for (const option of availableModels) {
      const group = byProvider.get(option.provider) ?? {
        providerName: option.providerName,
        models: [],
      }
      group.models.push(option)
      byProvider.set(option.provider, group)
    }
    modelGroups.push(...byProvider.entries())
  }
  const options = new Map(availableModels.map((m) => [encodeModelKey(m.provider, m.modelId), m]))
  const optionFor = (id: string) => {
    const model = modelFor(id)
    return options.get(encodeModelKey(model.provider, model.modelId))
  }
  const currentModelOption = optionFor(activeSessionId ?? '')
  const currentModelSupportsReasoning = currentModelOption
    ? currentModelOption.reasoning !== false
    : true
  const effectiveThinkingLevel = currentModelSupportsReasoning ? thinkingLevel : 'off'
  const currentModelLabel = currentModelOption
    ? `${currentModelOption.providerName}: ${currentModelOption.name}`
    : `${modelProvider}: ${modelId || settings?.llm_model || '默认模型'}`
  const savedUsage = sessionDetail?.contextUsage ?? sessions.find((session) => session.id === activeSessionId)?.contextUsage
  // 以将要发送的模型为准。切换模型时不用等待 PATCH，也不修改服务端返回的历史读数。
  const contextUsage: api.Session['contextUsage'] = savedUsage && {
    ...savedUsage,
    contextWindow: currentModelOption?.contextWindow || savedUsage.contextWindow,
    status: streamState?.compacting ? 'compacting' : savedUsage.status,
  }
  const queued = messages.filter((m) => m.status === 'queued')
  const visibleMessages = messages.filter((m) => m.status !== 'queued' &&
    !(streamState && (m.status === 'streaming' || m.status === 'pending_approval')))
  const blocked = contextUsage?.status === 'blocked' && !isResponding
  const placeholderOnly = streamState && !streamState.answer && !streamState.thought &&
    !streamState.traces.length && !streamState.pendingApprovals.length &&
    !streamState.error && !streamState.retryStatus
  const showStream = streamState && !blocked && !(queued.length && placeholderOnly)
  // 先渲染正在生成的原回复，再显示等待处理的输入。
  const rows: (Message | CompactionRecord | StreamingAssistantState)[] = [
    ...withCompactions(visibleMessages, contextUsage?.history),
    ...(showStream ? [streamState] : []),
    ...queued,
  ]
  const retryMessage = blocked && visibleMessages.findLast((msg) => msg.role === 'user' && msg.session_id === activeSessionId)
  // 压缩失败时保留原始提问和执行过程。普通的「重新生成」会先截断消息，不能用于这里。
  const recovery = blocked && (
    <CompactionRecovery
      error={contextUsage.error}
      onRetry={retryMessage ? () => void executeAgentStream(retryMessage.content, activeSessionId!) : undefined}
      onSwitch={() => setModelMenuOpen(true)}
    />
  )
  const lastMessage = visibleMessages.at(-1)
  const failedMessage = lastMessage?.role === 'assistant' && lastMessage.status === 'failed' ? lastMessage : null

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
              const choice = optionFor(sess.id)
              const usage = isActive ? contextUsage : choice?.contextWindow && sess.contextUsage
                ? { ...sess.contextUsage, contextWindow: choice.contextWindow }
                : sess.contextUsage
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
                      <span className="flex min-w-0 items-center gap-2 pr-8">
                        {usage && <ContextRing usage={usage} title={sess.title || '新会话'} />}
                        <span className="truncate">{sess.title || '新会话'}</span>
                      </span>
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

              {/* Model Selector（主题化分组选择器：按渠道分组 + 上下文窗口容量标注） */}
              <Select
                open={modelMenuOpen}
                onOpenChange={setModelMenuOpen}
                value={encodeModelKey(modelProvider, modelId)}
                onValueChange={(val) => {
                  const decoded = decodeModelKey(val)
                  if (decoded) {
                    const [prov, mod] = decoded
                    const selected = availableModels.find((m) => m.provider === prov && m.modelId === mod)
                    if (selected) {
                      setModelChoices((prev) => ({ ...prev, [activeSessionId ?? '']: selected }))
                      void persistConversationConfig({ modelProvider: prov, modelId: mod })
                    }
                  }
                }}
              >
                <SelectTrigger
                  data-testid="model-selector-trigger"
                  data-value={encodeModelKey(modelProvider, modelId)}
                  className="h-7 w-auto max-w-[260px] gap-1.5 rounded-lg border-border bg-card px-2.5 py-1 text-xs text-foreground shadow-none hover:bg-accent focus:ring-1 focus:ring-primary"
                  title="选择会话模型"
                >
                  <SelectValue>{currentModelLabel}</SelectValue>
                </SelectTrigger>
                <SelectContent className="max-h-80 border-border bg-popover text-popover-foreground">
                  {modelGroups.length > 0 ? (
                    modelGroups.map(([providerId, group]) => (
                      <SelectGroup key={providerId}>
                        <SelectLabel
                          data-testid="model-select-group-label"
                          className="px-2 py-1 text-[11px] font-semibold text-muted-foreground"
                        >
                          {group.providerName}
                        </SelectLabel>
                        {group.models.map((m) => (
                          <SelectItem
                            key={encodeModelKey(m.provider, m.modelId)}
                            value={encodeModelKey(m.provider, m.modelId)}
                            className="text-xs"
                          >
                            <span className="flex items-center justify-between gap-3">
                              <span>{m.name}</span>
                              <span className="text-[10px] text-muted-foreground">
                                {formatContextWindow(m.contextWindow)}
                              </span>
                            </span>
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    ))
                  ) : (
                    <SelectGroup>
                      <SelectLabel
                        data-testid="model-select-group-label"
                        className="px-2 py-1 text-[11px] font-semibold text-muted-foreground"
                      >
                        当前模型
                      </SelectLabel>
                      <SelectItem
                        value={encodeModelKey(
                          modelProvider,
                          modelId || settings?.llm_model || 'default',
                        )}
                        className="text-xs"
                      >
                        {currentModelLabel}
                      </SelectItem>
                    </SelectGroup>
                  )}
                </SelectContent>
              </Select>

              {/* Thinking Level Selector（模型未开启思考能力时锁定为关闭并置灰禁用） */}
              <div className="flex items-center gap-1 rounded-lg border border-border bg-card p-0.5 text-[11px]">
                <span className="px-1.5 text-muted-foreground">思考:</span>
                {(['off', 'low', 'medium', 'high'] as const).map((lvl) => {
                  const labels: Record<string, string> = { off: '关', low: '低', medium: '中', high: '高' }
                  const active = effectiveThinkingLevel === lvl
                  const disabled = !currentModelSupportsReasoning && lvl !== 'off'
                  return (
                    <button
                      key={lvl}
                      type="button"
                      disabled={disabled}
                      aria-pressed={active}
                      title={
                        disabled
                          ? '当前模型未开启思考推理能力，可在系统设置 → 模型服务中调整'
                          : undefined
                      }
                      onClick={() => {
                        if (disabled) return
                        setThinkingLevel(lvl)
                        void persistConversationConfig({ thinkingLevel: lvl })
                      }}
                      className={`px-2 py-0.5 rounded-md transition-colors ${
                        active
                          ? 'bg-primary text-primary-foreground font-medium'
                          : 'text-muted-foreground hover:text-foreground'
                      } ${disabled ? 'opacity-40 cursor-not-allowed' : 'cursor-pointer'}`}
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
          role="log"
          aria-label="对话消息"
          onScroll={handleMessagesScroll}
          onScrollCapture={handleMessagesScroll}
          className="flex-1 overflow-y-auto p-4 space-y-6"
        >
          {rows.length === 0 && !streamState && !blocked && contextUsage?.status !== 'compacting' ? (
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
              {rows.map((msg) => 'isStreaming' in msg ? (
                <StreamingMessageItem key={`stream-${msg.inputId ?? ''}`} state={msg} onRespondApproval={handleRespondApproval} />
              ) : 'entryId' in msg ? (
                <CompactionDivider key={`compact-${msg.entryId}`} record={msg} />
              ) : (
                <ChatMessageItem
                  key={msg.id}
                  msg={msg}
                  labelSteer={Boolean(placeholderOnly)}
                  recovery={msg === failedMessage && recovery}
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

              {!failedMessage && recovery}
              {contextUsage?.status === 'compacting' && (
                <div role="status" className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
                  <Sparkles className="size-3.5 motion-safe:animate-pulse" />
                  正在压缩上下文…
                </div>
              )}
            </>
          )}
          <div ref={messagesEndRef} />
        </div>

        {/* Input Bar */}
        <div className="p-4 border-t border-border bg-background">
          <form onSubmit={handleSend} className="max-w-3xl mx-auto flex flex-col gap-2">
            {sendError && <p role="alert" className="text-xs text-destructive [overflow-wrap:anywhere]">{sendError}</p>}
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
                  {contextUsage && <ContextDetails key={activeSessionId} usage={contextUsage} model={currentModelLabel} />}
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

/**
 * 助手消息的统一渲染骨架：过程总卡 → 待审批卡片列表（总卡外部下方）→ 主气泡/错误/等待态。
 * 已落定的历史消息与实时流式消息共用同一套投影与层级，避免两份渲染骨架走歧。
 */
function AssistantProcessShell({
  spans,
  fallbackThought,
  summary,
  isInFlight,
  approvals,
  messageStatus,
  onRespondApproval,
  children,
}: {
  spans: AgentTraceSpan[] | undefined
  fallbackThought?: string
  summary?: AgentTraceSummary | null
  isInFlight: boolean
  approvals: HostApprovalPrompt[]
  messageStatus?: AssistantMessageStatus
  onRespondApproval?: (approvalId: string, decision: HostApprovalDecision, reason?: string) => void
  children: ReactNode
}) {
  const segments = useMemo(
    () => buildMessageSegments(spans, fallbackThought, isInFlight),
    [spans, fallbackThought, isInFlight],
  )
  const stats = useMemo(() => processStats(spans, summary), [spans, summary])
  const pendingApprovalToolIds = approvals
    .map((approval) => approval.tool_call_id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)

  return (
    <>
      {/* 统一「思考与执行过程」折叠总卡（在途默认只展开当前轮，落定自动收起） */}
      {segments.length > 0 && (
        <ProcessTimeline
          segments={segments}
          isInFlight={isInFlight}
          stats={stats}
          pendingApprovalToolIds={pendingApprovalToolIds}
          messageStatus={messageStatus}
        />
      )}

      {/* 待审批卡片：始终位于过程总卡外部下方，折叠过程卡也绝不遮挡审批操作 */}
      {approvals.map((approval) => (
        <ApprovalCard
          key={approval.approval_id}
          approval={approval}
          onRespond={(decision, reason) =>
            onRespondApproval?.(approval.approval_id, decision, reason)
          }
        />
      ))}

      {children}
    </>
  )
}

function ChatMessageItem({
  msg,
  labelSteer,
  recovery,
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
  labelSteer: boolean
  recovery?: ReactNode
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
  // 底部操作栏只服务于落定后的有效回复：在途挂起态（content 暂存中途文本）与 failed 错误消息
  // 都不提供「复制」，避免把过程过渡文本或报错文本当成最终回复写入剪贴板。
  const showActionBar =
    !isInFlight &&
    !msg.metadata?.before_steer &&
    msg.status !== 'failed' &&
    !(msg.status === 'approved' && !msg.content) &&
    Boolean(msg.content)
  const rawThought =
    trace?.metadata?.thought || trace?.metadata?.reasoning_content || trace?.summary?.reasoning
  const fallbackThought = typeof rawThought === 'string' ? rawThought : undefined
  // 审批挂起时把审批单一并交给骨架渲染（兼容单审批与多审批两种元数据形态）。
  const approvals: HostApprovalPrompt[] =
    msg.status === 'pending_approval'
      ? Array.isArray(msg.metadata?.pending_approvals)
        ? (msg.metadata!.pending_approvals as HostApprovalPrompt[])
        : msg.metadata?.approval_id
          ? [msg.metadata as unknown as HostApprovalPrompt]
          : []
      : []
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
              {msg.status === 'queued' && (
                <span role="status" className="px-1 text-xs text-muted-foreground">
                  {msg.metadata?.whenBusy === 'followUp' ? '排队追问 · ' : labelSteer ? '插话 · ' : ''}
                  等待处理
                </span>
              )}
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
            <AssistantProcessShell
              spans={trace?.spans}
              fallbackThought={fallbackThought}
              summary={trace?.summary}
              isInFlight={isInFlight}
              approvals={approvals}
              messageStatus={msg.status as AssistantMessageStatus | undefined}
              onRespondApproval={onRespondApproval}
            >
              {/* 最终回复主气泡（失败渲染错误提示，绝不把中途文本当作最终回复） */}
              {recovery || (msg.status === 'failed' ? (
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
                  <MarkdownContent text={msg.content} />
                </div>
              ) : null)}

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
              {showActionBar && (
                <div
                  data-testid="assistant-action-bar"
                  className="flex items-center gap-1 pt-1 text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity"
                >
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
            </AssistantProcessShell>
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

  return (
    <div className="flex gap-3 max-w-4xl mx-auto justify-start">
      <div className="w-8 h-8 rounded-lg bg-primary/10 flex items-center justify-center text-primary flex-shrink-0 mt-0.5 animate-pulse">
        <Bot className="w-4 h-4" />
      </div>

      <div className="flex flex-col gap-2.5 max-w-[85%] w-full">
        <AssistantProcessShell
          spans={state.traces}
          fallbackThought={state.thought || undefined}
          isInFlight={isInFlight}
          approvals={state.pendingApprovals}
          onRespondApproval={onRespondApproval}
        >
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
              <MarkdownContent text={state.answer} />
            </div>
          ) : state.isStreaming && state.pendingApprovals.length === 0 ? (
            <div className="bg-card border border-border px-4 py-3 rounded-2xl rounded-tl-sm text-sm shadow-sm text-muted-foreground flex items-center gap-2">
              <Sparkles className="w-4 h-4 animate-spin text-primary" />
              <span className="text-xs">{state.retryStatus || '助手正在思考与响应中，请稍候...'}</span>
            </div>
          ) : null}
        </AssistantProcessShell>
      </div>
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
