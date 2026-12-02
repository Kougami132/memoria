import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Database, Server } from 'lucide-react'
import { cn } from '@/lib/utils'

/** `@` 提及资源类型：顶层知识库或受控主机。 */
export type MentionKind = 'kb' | 'host'

export interface MentionTarget {
  id: string
  /** 用于补全插入到正文的精确名称。 */
  name: string
  kind: MentionKind
  /** 浮层副标题（主机仅展示描述/安全画像，绝不暴露连接标识）。 */
  subtitle?: string
  /** 参与大小写不敏感过滤的附加关键词（标签、简介等）。 */
  keywords?: string[]
}

export interface MentionGroup {
  kind: MentionKind
  label: string
  items: MentionTarget[]
}

/** 光标前 `@<query>` 触发片段：行首或空白/标点后的 `@`，query 不含空白与换行。 */
export const MENTION_TRIGGER_RE = /(?:^|[\s([{"'，。！？；：])@([^\s@]*)$/

export interface MentionTrigger {
  /** `@` 在文本中的下标。 */
  start: number
  query: string
}

/** 解析光标前的 `@<query>` 触发片段；不匹配时返回 null。 */
export function resolveMentionTrigger(value: string, caret: number): MentionTrigger | null {
  const safeCaret = Math.max(0, Math.min(caret, value.length))
  const before = value.slice(0, safeCaret)
  const match = before.match(MENTION_TRIGGER_RE)
  if (!match) return null
  const query = match[1] ?? ''
  return { start: before.length - query.length - 1, query }
}

/** 按名称、简介、标签大小写不敏感过滤候选。 */
export function filterMentionTargets(targets: MentionTarget[], query: string): MentionTarget[] {
  const q = query.trim().toLowerCase()
  if (!q) return targets
  return targets.filter((target) =>
    [target.name, target.subtitle ?? '', ...(target.keywords ?? [])].some((value) =>
      value.toLowerCase().includes(q),
    ),
  )
}

/** 固定的分组顺序：知识库在前，受控主机在后；空分组不展示。 */
export function groupMentionTargets(targets: MentionTarget[]): MentionGroup[] {
  return [
    { kind: 'kb' as const, label: '知识库', items: targets.filter((t) => t.kind === 'kb') },
    { kind: 'host' as const, label: '受控主机', items: targets.filter((t) => t.kind === 'host') },
  ].filter((group) => group.items.length > 0)
}

/**
 * 从最终文本中提取仍保留 `@<名称>` 的目标 ID。
 *
 * 同时覆盖浮层选中插入的 `@<名称> ` 与用户手打的 `@<精确名称>`；
 * 若用户在发送前删掉了 `@<名称>`，此处自然提取不到，避免误传已删除对象的 ID。
 */
export function extractActivatedMentionIds(
  text: string,
  targets: MentionTarget[],
): { kbIds: string[]; hostIds: string[] } {
  const kbIds: string[] = []
  const hostIds: string[] = []
  // 名称更长的优先，避免较短同名前缀先命中导致歧义。
  const sorted = [...targets].sort((a, b) => b.name.length - a.name.length)
  for (const target of sorted) {
    if (!target.name || !text.includes(`@${target.name}`)) continue
    const bucket = target.kind === 'kb' ? kbIds : hostIds
    if (!bucket.includes(target.id)) bucket.push(target.id)
  }
  return { kbIds, hostIds }
}

export interface UseMentionAutocompleteResult {
  open: boolean
  filtered: MentionTarget[]
  groups: MentionGroup[]
  activeIndex: number
  setActiveIndex: (index: number) => void
  select: (target: MentionTarget) => void
  close: () => void
  /** 在输入框 onChange 中调用，根据新值与光标位置刷新浮层。 */
  syncFromCaret: (next: string, caret: number) => void
  /** 返回 true 表示该按键已被浮层消费（调用方不得再触发发送）。 */
  handleKeyDown: (event: React.KeyboardEvent<HTMLTextAreaElement>) => boolean
}

/**
 * 主输入框 / 编辑框共用的 `@` 提及自动补全逻辑。
 */
export function useMentionAutocomplete(params: {
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  value: string
  onChange: (next: string) => void
  targets: MentionTarget[]
}): UseMentionAutocompleteResult {
  const { textareaRef, value, onChange, targets } = params
  const [trigger, setTrigger] = useState<MentionTrigger | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)

  const filtered = useMemo(
    () => (trigger ? filterMentionTargets(targets, trigger.query) : []),
    [targets, trigger],
  )
  const groups = useMemo(() => groupMentionTargets(filtered), [filtered])

  // query 变化时高亮回落到第一个候选。
  useEffect(() => {
    setActiveIndex(0)
  }, [trigger?.start, trigger?.query])

  const close = useCallback(() => setTrigger(null), [])

  const syncFromCaret = useCallback((next: string, caret: number) => {
    setTrigger(resolveMentionTrigger(next, caret))
  }, [])

  const select = useCallback(
    (target: MentionTarget) => {
      const el = textareaRef.current
      const current = el ? el.value : value
      const currentTrigger =
        trigger ?? resolveMentionTrigger(current, el?.selectionStart ?? current.length)
      if (!currentTrigger) return
      const mentionEnd = currentTrigger.start + 1 + currentTrigger.query.length
      const next = `${current.slice(0, currentTrigger.start)}@${target.name} ${current.slice(mentionEnd)}`
      const caret = currentTrigger.start + target.name.length + 2
      onChange(next)
      setTrigger(null)
      if (el) {
        // React 受控组件在本轮渲染后才把值写回 DOM，等一帧再落光标。
        setTimeout(() => {
          el.focus()
          try {
            el.setSelectionRange(caret, caret)
          } catch {
            /* jsdom 等环境可能不支持，忽略即可 */
          }
        }, 0)
      }
    },
    [onChange, textareaRef, trigger, value],
  )

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (!trigger) return false
      if (event.key === 'Escape') {
        event.preventDefault()
        close()
        return true
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        if (filtered.length === 0) return true
        const delta = event.key === 'ArrowDown' ? 1 : -1
        setActiveIndex((prev) => (prev + delta + filtered.length) % filtered.length)
        return true
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        // 浮层激活时 Enter/Tab 只做补全，绝不直接提交发送消息。
        event.preventDefault()
        const picked = filtered[activeIndex] ?? filtered[0]
        if (picked) select(picked)
        return true
      }
      return false
    },
    [activeIndex, close, filtered, select, trigger],
  )

  return {
    open: Boolean(trigger),
    filtered,
    groups,
    activeIndex,
    setActiveIndex,
    select,
    close,
    syncFromCaret,
    handleKeyDown,
  }
}

/** `@` 提及候选浮层（分组展示 + 键盘高亮 + 鼠标点选）。 */
export function MentionAutocompletePopover({
  groups,
  activeIndex,
  onSelect,
  onClose,
}: {
  groups: MentionGroup[]
  activeIndex: number
  onSelect: (target: MentionTarget) => void
  onClose: () => void
}) {
  const panelRef = useRef<HTMLDivElement>(null)
  const flat = groups.flatMap((group) => group.items)

  useEffect(() => {
    const handleMouseDown = (event: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(event.target as Node)) onClose()
    }
    document.addEventListener('mousedown', handleMouseDown)
    return () => document.removeEventListener('mousedown', handleMouseDown)
  }, [onClose])

  useEffect(() => {
    const active = panelRef.current?.querySelector('[data-active="true"]') as HTMLElement | null
    active?.scrollIntoView?.({ block: 'nearest' })
  }, [activeIndex])

  return (
    <div
      ref={panelRef}
      role="listbox"
      aria-label="资源提及候选"
      data-testid="mention-popover"
      className="absolute bottom-full left-2 right-2 mb-1.5 z-50 max-h-64 overflow-y-auto rounded-xl border border-border bg-popover text-popover-foreground shadow-lg p-1.5"
    >
      {flat.length === 0 ? (
        <div className="px-2.5 py-3 text-xs text-muted-foreground">没有匹配的知识库或受控主机</div>
      ) : (
        groups.map((group) => (
          <div key={group.kind} className="space-y-0.5">
            <div className="px-2 pt-1 pb-0.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              {group.label}
            </div>
            {group.items.map((item) => {
              const index = flat.indexOf(item)
              const active = index === activeIndex
              const Icon = item.kind === 'kb' ? Database : Server
              return (
                <button
                  key={`${item.kind}:${item.id}`}
                  type="button"
                  role="option"
                  aria-selected={active}
                  data-active={active ? 'true' : 'false'}
                  data-testid={`mention-option-${item.kind}-${item.id}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => onSelect(item)}
                  className={cn(
                    'w-full flex items-start gap-2 px-2 py-1.5 rounded-lg text-left text-xs transition-colors cursor-pointer',
                    active
                      ? 'bg-accent text-foreground font-medium'
                      : 'text-foreground/80 hover:bg-accent/50',
                  )}
                >
                  <Icon className="w-3.5 h-3.5 mt-0.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{item.name}</span>
                    {item.subtitle && (
                      <span className="block truncate text-[10px] text-muted-foreground">
                        {item.subtitle}
                      </span>
                    )}
                  </span>
                </button>
              )
            })}
          </div>
        ))
      )}
    </div>
  )
}
