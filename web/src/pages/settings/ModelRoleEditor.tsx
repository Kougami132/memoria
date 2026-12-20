import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { CheckCircle2, Search, X } from 'lucide-react'
import type { FetchedModelInfo, ModelConfigItem, ModelRole } from '@/api'
import {
  CONTEXT_WINDOW_PRESETS,
  MAX_TOKENS_PRESETS,
  modelRole,
  toChatModelItem,
  toEmbeddingModelItem,
} from '@/lib/model-spec'

interface ModelRoleEditorProps {
  models: ModelConfigItem[]
  onChange: (models: ModelConfigItem[]) => void
  /** 远端拉取到的候选模型（含推荐角色与推荐规格），未拉取时为空数组。 */
  candidates: FetchedModelInfo[]
}

const parsePositiveInt = (raw: string): number | undefined => {
  const num = Number(raw)
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : undefined
}

/**
 * 模型渠道内的双角色录入区：
 * 「文本生成模型」分栏内联编辑上下文窗口 / 最大输出 / 思考开关，
 * 「向量嵌入模型」分栏保持极简标识列表，两栏可一键互转角色。
 */
export default function ModelRoleEditor({ models, onChange, candidates }: ModelRoleEditorProps) {
  const [activeRole, setActiveRole] = useState<ModelRole>('chat')
  const [search, setSearch] = useState('')
  const [customModel, setCustomModel] = useState('')
  const [showAllCandidates, setShowAllCandidates] = useState(false)

  const chatModels = models.filter((m) => modelRole(m) === 'chat')
  const embedModels = models.filter((m) => modelRole(m) === 'embedding')
  const activeModels = activeRole === 'chat' ? chatModels : embedModels

  const candidateById = new Map(candidates.map((c) => [c.id, c]))
  const keyword = search.trim().toLowerCase()
  const visibleCandidates = candidates.filter((c) => {
    if (!showAllCandidates && c.role !== activeRole) return false
    return !keyword || c.id.toLowerCase().includes(keyword)
  })

  /** 以模型标识为主键写入（同标识改角色时直接覆盖，避免重复条目）。 */
  const upsertModel = (next: ModelConfigItem) => {
    onChange([...models.filter((m) => m.id !== next.id), next])
  }

  const addModel = (id: string, meta?: FetchedModelInfo) => {
    const trimmed = id.trim()
    if (!trimmed) return
    const resolved = meta ?? candidateById.get(trimmed)
    upsertModel(
      activeRole === 'chat' ? toChatModelItem(trimmed, resolved) : toEmbeddingModelItem(trimmed),
    )
  }

  const removeModel = (id: string) => onChange(models.filter((m) => m.id !== id))

  const toggleRole = (item: ModelConfigItem) => {
    const nextRole: ModelRole = modelRole(item) === 'chat' ? 'embedding' : 'chat'
    upsertModel(
      nextRole === 'chat'
        ? toChatModelItem(item.id, candidateById.get(item.id))
        : toEmbeddingModelItem(item.id),
    )
  }

  const updateChatSpec = (id: string, patch: Partial<ModelConfigItem>) => {
    onChange(models.map((m) => (m.id === id ? { ...m, ...patch, role: 'chat' } : m)))
  }

  const isSelectedCandidate = (candidate: FetchedModelInfo) =>
    models.some((m) => m.id === candidate.id && modelRole(m) === activeRole)

  const addAllVisibleCandidates = () => {
    const next = [...models]
    for (const candidate of visibleCandidates) {
      // 已录入的同标识模型保留用户自定义的容量、思考与角色，不得覆盖重置。
      if (next.some((m) => m.id === candidate.id)) continue
      const item =
        activeRole === 'chat'
          ? toChatModelItem(candidate.id, candidate)
          : toEmbeddingModelItem(candidate.id)
      next.push(item)
    }
    onChange(next)
  }

  const clearActiveRole = () => onChange(models.filter((m) => modelRole(m) !== activeRole))

  const handleAddCustomModel = () => {
    if (!customModel.trim()) return
    addModel(customModel)
    setCustomModel('')
  }

  const tabClass = (role: ModelRole) =>
    `flex items-center gap-1.5 px-3 py-1.5 rounded-t-lg border-b-2 text-xs font-medium transition-colors cursor-pointer ${
      activeRole === role
        ? 'border-primary text-foreground'
        : 'border-transparent text-muted-foreground hover:text-foreground'
    }`

  const presetChipClass = (active: boolean) =>
    `px-1.5 py-0.5 rounded-md border font-mono text-[10px] transition-colors cursor-pointer ${
      active
        ? 'bg-primary text-primary-foreground border-primary font-medium'
        : 'bg-card text-muted-foreground border-border hover:bg-accent hover:text-foreground'
    }`

  return (
    <div className="space-y-2.5">
      {/* 双 Tab 分栏（带各自数量角标） */}
      <div role="tablist" className="flex items-center gap-1 border-b border-border">
        <button
          type="button"
          role="tab"
          aria-selected={activeRole === 'chat'}
          data-testid="model-tab-chat"
          onClick={() => setActiveRole('chat')}
          className={tabClass('chat')}
        >
          <span>文本生成模型</span>
          <span className="px-1.5 rounded-full bg-secondary text-[10px] text-muted-foreground">
            {chatModels.length}
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeRole === 'embedding'}
          data-testid="model-tab-embedding"
          onClick={() => setActiveRole('embedding')}
          className={tabClass('embedding')}
        >
          <span>向量嵌入模型</span>
          <span className="px-1.5 rounded-full bg-emerald-500/10 text-[10px] text-emerald-600 dark:text-emerald-400">
            {embedModels.length}
          </span>
        </button>
      </div>

      {/* 远端候选池：按推荐角色预分流 + 搜索过滤 */}
      {candidates.length > 0 && (
        <div className="space-y-2 p-2 rounded-lg border border-border bg-card">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="relative flex-1 min-w-[140px] max-w-xs">
              <Search className="w-3.5 h-3.5 absolute left-2.5 top-2 text-muted-foreground" />
              <Input
                placeholder="过滤远端模型…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="rounded-xl pl-8 h-7 text-xs"
              />
            </div>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="toggle-candidate-filter"
                onClick={() => setShowAllCandidates((v) => !v)}
                className="h-6 text-[11px] px-2 cursor-pointer"
              >
                {showAllCandidates ? '仅看当前分类推荐' : '查看全部候选'}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="add-all-candidates"
                onClick={addAllVisibleCandidates}
                className="h-6 text-[11px] px-2 cursor-pointer"
              >
                全选添加
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="clear-active-role"
                onClick={clearActiveRole}
                className="h-6 text-[11px] px-2 text-muted-foreground cursor-pointer"
              >
                清空
              </Button>
            </div>
          </div>

          {visibleCandidates.length > 0 ? (
            <div
              data-testid="remote-candidates"
              className="max-h-36 overflow-y-auto flex flex-wrap gap-1.5 p-2 rounded-lg bg-background border border-border"
            >
              {visibleCandidates.map((candidate) => {
                const selected = isSelectedCandidate(candidate)
                return (
                  <button
                    key={candidate.id}
                    type="button"
                    data-testid={`candidate-${candidate.id}`}
                    onClick={() => (selected ? removeModel(candidate.id) : addModel(candidate.id, candidate))}
                    className={`px-2 py-0.5 rounded-md font-mono text-[11px] transition-all flex items-center gap-1 cursor-pointer border ${
                      selected
                        ? 'bg-primary text-primary-foreground border-primary font-medium'
                        : 'bg-card hover:bg-accent border-border text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {selected && <CheckCircle2 className="w-2.5 h-2.5" />}
                    <span>{candidate.id}</span>
                  </button>
                )
              })}
            </div>
          ) : (
            <p className="text-[11px] text-muted-foreground italic px-1">
              当前分栏下没有匹配的远端候选模型，可切换「查看全部候选」或手动录入。
            </p>
          )}
        </div>
      )}

      {/* 手动录入（归入当前分栏角色） */}
      <div className="flex gap-2 items-center">
        <Input
          placeholder={
            activeRole === 'chat'
              ? '手动输入文本生成模型 ID 并回车添加 (如: gpt-4o)'
              : '手动输入向量嵌入模型 ID 并回车添加 (如: bge-m3)'
          }
          value={customModel}
          onChange={(e) => setCustomModel(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              handleAddCustomModel()
            }
          }}
          className="rounded-xl text-xs font-mono h-7 flex-1"
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={handleAddCustomModel}
          disabled={!customModel.trim()}
          className="rounded-xl text-xs h-7 px-2.5 shrink-0 cursor-pointer"
        >
          添加
        </Button>
      </div>

      {/* 当前分栏已录入模型 */}
      {activeModels.length === 0 ? (
        <p className="text-[11px] text-muted-foreground italic">
          {activeRole === 'chat'
            ? '当前分栏暂无文本生成模型。请从上方候选勾选，或手动录入模型标识。'
            : '当前分栏暂无向量嵌入模型。请从上方候选勾选，或手动录入模型标识。'}
        </p>
      ) : activeRole === 'chat' ? (
        <div className="space-y-2">
          {chatModels.map((item) => (
            <div
              key={item.id}
              data-testid={`model-row-${item.id}`}
              className="rounded-lg border border-border bg-card p-2 space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[11px] text-foreground break-all">{item.id}</span>
                <div className="flex items-center gap-1 shrink-0">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => toggleRole(item)}
                    className="h-6 px-2 text-[10px] text-muted-foreground hover:text-foreground cursor-pointer"
                    title="将模型改归为向量嵌入模型"
                  >
                    移至嵌入
                  </Button>
                  <button
                    type="button"
                    onClick={() => removeModel(item.id)}
                    aria-label={`移除 ${item.id}`}
                    className="text-muted-foreground hover:text-destructive cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[10px] text-muted-foreground w-16 shrink-0">上下文窗口</span>
                {CONTEXT_WINDOW_PRESETS.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    data-testid={`ctx-preset-${preset.label}`}
                    onClick={() => updateChatSpec(item.id, { contextWindow: preset.value })}
                    className={presetChipClass(item.contextWindow === preset.value)}
                  >
                    {preset.label}
                  </button>
                ))}
                <input
                  type="number"
                  data-testid="ctx-input"
                  min={1024}
                  step={1024}
                  value={item.contextWindow ?? ''}
                  onChange={(e) =>
                    updateChatSpec(item.id, { contextWindow: parsePositiveInt(e.target.value) })
                  }
                  className="w-20 rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                />
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[10px] text-muted-foreground w-16 shrink-0">最大输出</span>
                {MAX_TOKENS_PRESETS.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    data-testid={`maxtok-preset-${preset.label}`}
                    onClick={() => updateChatSpec(item.id, { maxTokens: preset.value })}
                    className={presetChipClass(item.maxTokens === preset.value)}
                  >
                    {preset.label}
                  </button>
                ))}
                <input
                  type="number"
                  data-testid="maxtok-input"
                  min={256}
                  step={1024}
                  value={item.maxTokens ?? ''}
                  onChange={(e) =>
                    updateChatSpec(item.id, { maxTokens: parsePositiveInt(e.target.value) })
                  }
                  className="w-20 rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                />
              </div>

              <div className="flex items-center gap-2">
                <Switch
                  data-testid="reasoning-switch"
                  checked={item.reasoning !== false}
                  onCheckedChange={(checked) => updateChatSpec(item.id, { reasoning: checked })}
                  className="h-4 w-7"
                />
                <span className="text-[10px] text-muted-foreground">支持思考</span>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="flex flex-wrap gap-1.5 p-2 rounded-lg bg-background border border-border">
          {embedModels.map((item) => (
            <span
              key={item.id}
              data-testid={`model-row-${item.id}`}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/10 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300 font-mono text-[11px]"
            >
              <span>{item.id}</span>
              <button
                type="button"
                onClick={() => toggleRole(item)}
                className="text-[10px] text-emerald-700 dark:text-emerald-300 hover:underline cursor-pointer"
                title="将模型改归为文本生成模型"
              >
                移至对话
              </button>
              <button
                type="button"
                onClick={() => removeModel(item.id)}
                aria-label={`移除 ${item.id}`}
                className="hover:text-destructive cursor-pointer"
              >
                <X className="w-2.5 h-2.5" />
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  )
}
