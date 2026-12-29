import { useId, useRef, useState } from 'react'
import { AlertCircle, X } from 'lucide-react'
import type { CompactionRecord, ContextUsage } from '../../../shared/context-usage.ts'

const tokens = new Intl.NumberFormat('zh-CN')
const dateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
const statusLabels = {
  idle: '已开启',
  compacting: '压缩中',
  background_failed: '后台压缩失败',
  blocked: '压缩失败，生成已中断',
}

function change({ beforeTokens, afterTokens }: CompactionRecord) {
  return `${tokens.format(beforeTokens)} → ${tokens.format(afterTokens)} Token`
}

export function CompactionDivider({ record }: { record: CompactionRecord }) {
  return (
    <div className="mx-auto flex max-w-4xl items-center gap-3 text-xs text-muted-foreground tabular-nums">
      <div className="grow border-t" />
      <span>上下文已压缩 · {change(record)}</span>
      <div className="grow border-t" />
    </div>
  )
}

export function CompactionRecovery({ error, onRetry, onSwitch }: {
  error?: string
  onRetry?: () => void
  onSwitch: () => void
}) {
  return (
    <div role="alert" className="mx-auto max-w-4xl rounded-xl border border-destructive/20 bg-destructive/5 p-3 text-xs">
      <div className="flex items-center gap-2 font-semibold">
        <AlertCircle className="size-4 text-destructive" />
        上下文压缩失败，生成已中断
      </div>
      <p className="my-2 break-words">{error || '请重试或切换到上下文窗口更大的模型。'}</p>
      <div className="flex gap-2">
        {onRetry && (
          <button type="button" className="rounded-lg bg-primary px-3 py-1.5 text-primary-foreground hover:opacity-90" onClick={onRetry}>
            重试
          </button>
        )}
        <button type="button" className="rounded-lg border bg-background px-3 py-1.5 hover:bg-accent" onClick={onSwitch}>
          切换模型
        </button>
      </div>
    </div>
  )
}

function CompactionTime({ iso }: { iso: string }) {
  return <time dateTime={iso}>{dateTime.format(new Date(iso))}</time>
}

function occupancy({ usedTokens, contextWindow }: ContextUsage) {
  const ratio = contextWindow > 0 ? usedTokens / contextWindow : 0
  const percent = Math.round(ratio * 100)
  const label = ratio > 0 && percent === 0 ? '<1%' : `${percent}%`
  const color = ratio >= 0.85 ? 'text-rose-600 dark:text-rose-400'
    : ratio >= 0.7 ? 'text-amber-600 dark:text-amber-400' : 'text-teal-600 dark:text-teal-400'
  return { label, color, value: Math.min(percent, 100) }
}

export function ContextRing({ usage, title }: { usage: ContextUsage; title?: string }) {
  const { label, color, value } = occupancy(usage)
  const description = `上下文占用${usage.estimated ? '约' : ''} ${label}`
  return (
    <svg
      role={title ? 'meter' : undefined}
      aria-hidden={!title}
      aria-label={title && `${title} 上下文占用`}
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={value} aria-valuetext={description}
      viewBox="0 0 20 20" fill="none" strokeWidth="2.5"
      className={`size-4 shrink-0 -rotate-90 ${color}`}
    >
      <title>{description}</title>
      <circle cx="10" cy="10" r="8" stroke="var(--border)" />
      <circle cx="10" cy="10" r="8" stroke="currentColor" pathLength="100" strokeDasharray={`${value} 100`} />
    </svg>
  )
}

export function ContextDetails({ usage, model }: { usage: ContextUsage; model: string }) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const id = useId()
  const { label, color, value } = occupancy(usage)
  const remaining = Math.max(0, usage.contextWindow - usage.usedTokens)
  const close = () => {
    setOpen(false)
    button.current?.focus()
  }
  return (
    <div
      className="relative text-xs tabular-nums"
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false) }}
      onKeyDown={(e) => { if (e.key === 'Escape' && open) close() }}
    >
      <button
        ref={button} type="button" aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
        aria-label={`上下文占用${usage.estimated ? '约' : ''} ${label}`}
        onClick={() => setOpen(!open)}
        className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <ContextRing usage={usage} />
        {label}
      </button>
      {open && (
        <div
          id={id} role="dialog" aria-label="上下文占用" tabIndex={-1}
          className="fixed bottom-16 right-4 lg:absolute lg:bottom-full lg:-right-10 z-40 mb-2 w-80 max-w-[calc(100vw-2rem)] max-h-[60vh] overflow-y-auto rounded-xl border bg-popover p-4 text-popover-foreground shadow-lg"
        >
          <div className="flex items-center gap-2">
            <h3 className="font-semibold text-sm">上下文占用</h3>
            <span className={color}>{label}</span>
            {usage.estimated && <span className="text-muted-foreground">估算</span>}
            <button type="button" aria-label="关闭" onClick={close} className="ml-auto rounded p-1 hover:bg-accent">
              <X className="size-3.5" />
            </button>
          </div>
          <div className="my-3 h-1.5 rounded-full bg-muted">
            <div className={`h-full rounded-full bg-current ${color}`} style={{ width: `${value}%` }} />
          </div>
          <dl className="grid grid-cols-3 gap-2">
            {([['已用 Token', usage.usedTokens], ['窗口上限', usage.contextWindow], ['剩余可用', remaining]] as const).map(([name, count]) => (
              <div key={name}>
                <dt className="text-muted-foreground">{name}</dt>
                <dd className="mt-1 text-sm font-medium">{tokens.format(count)}</dd>
              </div>
            ))}
          </dl>
          <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 border-t pt-3 text-right [&>dt]:text-left [&>dt]:text-muted-foreground">
            <dt>当前模型</dt><dd className="break-all">{model}</dd>
            <dt>自动压缩</dt><dd>{statusLabels[usage.status]}</dd>
            <dt>累计压缩</dt><dd>{usage.compactionCount} 次</dd>
            <dt>最近压缩</dt><dd>{usage.lastCompactedAt ? <CompactionTime iso={usage.lastCompactedAt} /> : '暂无'}</dd>
          </dl>
          {usage.status === 'background_failed' && usage.error && (
            <p className="mt-2 break-words rounded-md bg-amber-500/10 p-2 text-amber-800 dark:text-amber-300">{usage.error}</p>
          )}
          {!!usage.history?.length && (
            <details className="mt-3 border-t pt-3">
              <summary className="cursor-pointer font-medium">压缩记录</summary>
              <ol className="mt-2 space-y-2">
                {usage.history.map((item) => (
                  <li key={item.entryId} className="flex flex-wrap justify-between gap-1">
                    <span className="text-muted-foreground"><CompactionTime iso={item.createdAt} /></span>
                    <span>{change(item)}</span>
                  </li>
                ))}
              </ol>
            </details>
          )}
        </div>
      )}
    </div>
  )
}
