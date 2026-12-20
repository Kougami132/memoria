import { useState, useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { PasswordInput } from '@/components/ui/password-input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  Save,
  Check,
  FlaskConical,
  Plus,
  Trash2,
  Layers,
  Sparkles,
  Brain,
  Pencil,
  Database,
  X,
  Cpu,
  Download,
  CheckCircle2,
  AlertTriangle,
} from 'lucide-react'
import * as api from '@/api'
import type {
  Settings,
  SettingsUpdate,
  ProviderProtocol,
  ThinkingLevel,
  ModelConfigItem,
  ModelRole,
  FetchedModelInfo,
} from '@/api'
import { formatContextWindow, inferFamilyChatSpec, looksLikeEmbeddingModel, modelRole } from '@/lib/model-spec'
import ModelRoleEditor from './ModelRoleEditor'

type TestState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ok'; msg: string }
  | { status: 'err'; msg: string }

type FetchState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ok'; msg: string; models: FetchedModelInfo[] }
  | { status: 'err'; msg: string }

interface ModelsTabProps {
  settings?: Settings
}

interface EditingProviderState {
  id: string
  name: string
  protocol: ProviderProtocol
  baseUrl: string
  apiKey: string
  models: ModelConfigItem[]
}

const PROTOCOL_OPTIONS: Array<{ value: ProviderProtocol; label: string }> = [
  { value: 'openai-completions', label: 'OpenAI Completions (/v1/chat/completions)' },
  { value: 'openai-responses', label: 'OpenAI Responses (/v1/responses)' },
  { value: 'anthropic-messages', label: 'Anthropic Messages (Claude 原生协议)' },
  { value: 'google-generative-ai', label: 'Google Generative AI (Gemini 原生协议)' },
]

/** 远端拉取响应 → 富元数据候选列表（后端未返回富元数据时按模型标识兜底）。 */
function toFetchedInfos(res: { models?: string[]; modelInfos?: FetchedModelInfo[] }): FetchedModelInfo[] {
  if (res.modelInfos?.length) return res.modelInfos
  return (res.models || []).map((id) => {
    if (looksLikeEmbeddingModel(id)) return { id, role: 'embedding' as ModelRole }
    const spec = inferFamilyChatSpec(id)
    return {
      id,
      role: 'chat' as ModelRole,
      contextWindow: spec.contextWindow,
      maxTokens: spec.maxTokens,
      reasoning: spec.reasoning,
    }
  })
}

export default function ModelsTab({ settings }: ModelsTabProps) {
  const qc = useQueryClient()
  const [form, setForm] = useState<Partial<Record<string, string>>>({})
  const [saved, setSaved] = useState(false)
  const [isSaving, setIsSaving] = useState(false)

  // LLM and Embedding tests
  const [chatTest, setChatTest] = useState<TestState>({ status: 'idle' })
  const [embedTest, setEmbedTest] = useState<TestState>({ status: 'idle' })

  // Multi-model providers list
  const { data: providers = [] } = useQuery({
    queryKey: ['providers'],
    queryFn: api.listProviders,
  })

  // 已入库文档：用于全局嵌入模型变更时的维度兼容提示
  const { data: docs = [] } = useQuery({
    queryKey: ['documents'],
    queryFn: api.listAllDocs,
  })

  // Provider creation state
  const [isAddingProvider, setIsAddingProvider] = useState(false)
  const [newProvName, setNewProvName] = useState('')
  const [newProvProtocol, setNewProvProtocol] = useState<ProviderProtocol>('openai-completions')
  const [newProvBaseUrl, setNewProvBaseUrl] = useState('')
  const [newProvApiKey, setNewProvApiKey] = useState('')
  const [newProvModels, setNewProvModels] = useState<ModelConfigItem[]>([])
  const [newProvFetchState, setNewProvFetchState] = useState<FetchState>({ status: 'idle' })

  // Provider edit modal state
  const [editingProvider, setEditingProvider] = useState<EditingProviderState | null>(null)
  const [editFetchState, setEditFetchState] = useState<FetchState>({ status: 'idle' })

  // Custom manual input toggle states
  const [customChatModel, setCustomChatModel] = useState(false)
  const [customEmbedModel, setCustomEmbedModel] = useState(false)

  useEffect(() => {
    if (settings) {
      setForm({
        default_provider: settings.default_provider || 'default',
        llm_model: settings.llm_model ?? '',
        default_thinking_level: settings.default_thinking_level || 'medium',
        embedding_provider: settings.embedding_provider || settings.default_provider || 'default',
        embedding_model: settings.embedding_model ?? '',
      })
    }
  }, [settings])

  const handleSaveAssignments = async () => {
    setIsSaving(true)
    try {
      const payload: SettingsUpdate = {
        default_provider: form.default_provider,
        llm_model: form.llm_model,
        default_thinking_level: form.default_thinking_level as ThinkingLevel,
        embedding_provider: form.embedding_provider,
        embedding_model: form.embedding_model,
      }

      await api.updateSettings(payload)
      qc.invalidateQueries({ queryKey: ['settings'] })
      qc.invalidateQueries({ queryKey: ['providers'] })
      qc.invalidateQueries({ queryKey: ['available-models'] })
      setSaved(true)
      setTimeout(() => setSaved(false), 3000)
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e)
      alert(`保存失败: ${msg}`)
    } finally {
      setIsSaving(false)
    }
  }

  // Test Chat model connectivity
  const handleTestChat = async () => {
    setChatTest({ status: 'loading' })
    try {
      const res = await api.testChat({
        providerId: form.default_provider,
        modelId: form.llm_model,
      })
      if (res.ok) {
        setChatTest({
          status: 'ok',
          msg: `✓ 对话模型连接正常 (响应耗时: ${res.elapsed_ms}ms)`,
        })
      } else {
        setChatTest({ status: 'err', msg: `✗ 对话测试失败: ${res.detail || '服务未响应'}` })
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e)
      setChatTest({ status: 'err', msg: `✗ ${msg}` })
    }
  }

  // Test Embedding model connectivity
  const handleTestEmbedding = async () => {
    setEmbedTest({ status: 'loading' })
    try {
      const res = await api.testEmbedding({
        embedding_provider: form.embedding_provider,
        embedding_model: form.embedding_model,
      })
      if (res.ok) {
        setEmbedTest({
          status: 'ok',
          msg: `✓ 嵌入连通正常 (返回向量维度: ${res.dimensions}${res.elapsed_ms ? `，耗时: ${res.elapsed_ms}ms` : ''})`,
        })
      } else {
        setEmbedTest({ status: 'err', msg: `✗ 嵌入测试失败` })
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e)
      setEmbedTest({ status: 'err', msg: `✗ ${msg}` })
    }
  }

  // Fetch models for editing provider
  const handleFetchModelsForEditing = async () => {
    if (!editingProvider) return
    const baseUrl = editingProvider.baseUrl.trim()
    if (!baseUrl) {
      setEditFetchState({ status: 'err', msg: '请先填写 Base URL' })
      return
    }
    setEditFetchState({ status: 'loading' })
    try {
      const res = await api.fetchModels({
        providerId: editingProvider.id,
        baseUrl: editingProvider.baseUrl,
        apiKey: editingProvider.apiKey.trim() || undefined,
      })
      const infos = toFetchedInfos(res)
      setEditFetchState({
        status: 'ok',
        msg: `成功获取到 ${infos.length} 个远端模型`,
        models: infos,
      })
    } catch (e: any) {
      setEditFetchState({ status: 'err', msg: `获取模型失败: ${e.message || e}` })
    }
  }

  // Fetch models for new provider
  const handleFetchModelsForNew = async () => {
    const baseUrl = newProvBaseUrl.trim()
    if (!baseUrl) {
      setNewProvFetchState({ status: 'err', msg: '请先填写 Base URL' })
      return
    }
    setNewProvFetchState({ status: 'loading' })
    try {
      const res = await api.fetchModels({
        baseUrl: newProvBaseUrl.trim(),
        apiKey: newProvApiKey.trim() || undefined,
      })
      const infos = toFetchedInfos(res)
      setNewProvFetchState({
        status: 'ok',
        msg: `成功获取到 ${infos.length} 个远端模型`,
        models: infos,
      })
    } catch (e: any) {
      setNewProvFetchState({ status: 'err', msg: `获取模型失败: ${e.message || e}` })
    }
  }

  // Save new provider
  const handleAddProvider = async () => {
    if (!newProvName.trim() || !newProvBaseUrl.trim()) return
    try {
      await api.createProvider({
        name: newProvName.trim(),
        protocol: newProvProtocol,
        baseUrl: newProvBaseUrl.trim(),
        apiKey: newProvApiKey.trim(),
        enabled: true,
        models: newProvModels,
      })
      setNewProvName('')
      setNewProvBaseUrl('')
      setNewProvApiKey('')
      setNewProvModels([])
      setNewProvFetchState({ status: 'idle' })
      setIsAddingProvider(false)
      qc.invalidateQueries({ queryKey: ['providers'] })
      qc.invalidateQueries({ queryKey: ['available-models'] })
    } catch (e: any) {
      alert(`添加厂商失败: ${e.message || e}`)
    }
  }

  // Save edited provider（完整保留每个模型条目的角色与自定义容量/思考规格）
  const handleSaveEditProvider = async () => {
    if (!editingProvider || !editingProvider.name.trim() || !editingProvider.baseUrl.trim()) return

    try {
      await api.updateProvider(editingProvider.id, {
        name: editingProvider.name.trim(),
        protocol: editingProvider.protocol,
        baseUrl: editingProvider.baseUrl.trim(),
        apiKey: editingProvider.apiKey.trim() || undefined,
        models: editingProvider.models,
      })
      setEditingProvider(null)
      setEditFetchState({ status: 'idle' })
      qc.invalidateQueries({ queryKey: ['providers'] })
      qc.invalidateQueries({ queryKey: ['available-models'] })
    } catch (e: any) {
      alert(`保存厂商配置失败: ${e.message || e}`)
    }
  }

  const handleDeleteProvider = async (id: string) => {
    if (!confirm(`确认删除此模型厂商？已配置使用此厂商的模型可能会受到影响。`)) return
    try {
      await api.deleteProvider(id)
      qc.invalidateQueries({ queryKey: ['providers'] })
      qc.invalidateQueries({ queryKey: ['available-models'] })
    } catch (e: any) {
      alert(`删除厂商失败: ${e.message || e}`)
    }
  }

  const chatProvider = providers.find((p) => p.id === (form.default_provider || 'default')) || providers[0]
  const chatModels = (chatProvider?.models || []).filter((m) => modelRole(m) === 'chat')

  const embedProvider =
    providers.find((p) => p.id === (form.embedding_provider || form.default_provider || 'default')) || providers[0]
  const embedModels = (embedProvider?.models || []).filter((m) => modelRole(m) === 'embedding')

  const selectedChatModel = chatModels.find((m) => m.id === form.llm_model)
  const chatModelSupportsReasoning = selectedChatModel ? selectedChatModel.reasoning !== false : true

  const savedEmbedProvider = settings?.embedding_provider || settings?.default_provider || 'default'
  const savedEmbedModel = settings?.embedding_model ?? ''
  const embeddingAssignmentChanged =
    (form.embedding_model ?? '') !== savedEmbedModel ||
    (form.embedding_provider || form.default_provider || 'default') !== savedEmbedProvider
  const showEmbeddingDimensionHint = docs.length > 0 && embeddingAssignmentChanged

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-bold tracking-tight">模型服务中心 (Model Hub)</h2>
          <p className="text-sm text-muted-foreground mt-0.5">
            配置模型服务商（厂商端点与密钥只配一次），在全局指派对话与知识库向量嵌入模型
          </p>
        </div>
        <Button
          onClick={handleSaveAssignments}
          disabled={isSaving}
          data-testid="save-assignments"
          className="rounded-xl bg-foreground text-background hover:opacity-90 gap-2 shadow-xs cursor-pointer"
        >
          {saved ? <Check className="h-4 w-4 text-emerald-400" /> : <Save className="h-4 w-4" />}
          {isSaving ? '保存中…' : saved ? '已保存' : '保存'}
        </Button>
      </div>

      {/* 1. 上方：模型服务商与渠道管理 (Provider Hub) —— 先配厂商 */}
      <Card className="rounded-2xl border-border bg-card shadow-xs">
        <CardHeader className="pb-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Layers className="w-4 h-4 text-foreground" />
              <CardTitle className="text-base font-semibold">模型服务商中心 (Providers)</CardTitle>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setIsAddingProvider(!isAddingProvider)}
              className="rounded-xl text-xs gap-1.5 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              新增服务商
            </Button>
          </div>
          <CardDescription>
            集中配置各 AI 厂商端点与访问密钥。点击「编辑」可自动拉取服务商模型并勾选录入
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {/* 新增厂商内联表单 */}
          {isAddingProvider && (
            <div className="p-4 rounded-xl border border-dashed border-border bg-card space-y-3.5">
              <div className="flex items-center justify-between">
                <div className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                  <Plus className="w-3.5 h-3.5" />
                  <span>添加新服务商渠道</span>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-6 w-6 rounded-lg text-muted-foreground"
                  onClick={() => setIsAddingProvider(false)}
                >
                  <X className="w-3.5 h-3.5" />
                </Button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Input
                  placeholder="厂商名称 (如: Anthropic / DeepSeek / 硅基流动 / Ollama)"
                  value={newProvName}
                  onChange={(e) => setNewProvName(e.target.value)}
                  className="rounded-xl text-xs"
                />
                <Select
                  value={newProvProtocol}
                  onValueChange={(val) => setNewProvProtocol(val as ProviderProtocol)}
                >
                  <SelectTrigger
                    data-testid="new-provider-protocol"
                    className="rounded-xl border-border bg-background text-xs h-9"
                  >
                    <SelectValue placeholder="通信协议" />
                  </SelectTrigger>
                  <SelectContent>
                    {PROTOCOL_OPTIONS.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value} className="text-xs">
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Input
                  placeholder="Base URL (如: https://api.deepseek.com 或 http://localhost:11434)"
                  value={newProvBaseUrl}
                  onChange={(e) => setNewProvBaseUrl(e.target.value)}
                  className="rounded-xl text-xs font-mono"
                />
                <PasswordInput
                  placeholder="API Key (密钥)"
                  value={newProvApiKey}
                  onChange={(e) => setNewProvApiKey(e.target.value)}
                  className="rounded-xl text-xs font-mono"
                />
              </div>

              {/* 自动获取模型与选择录入区 */}
              <div className="p-3 rounded-xl border border-border bg-background space-y-2.5">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={handleFetchModelsForNew}
                      disabled={newProvFetchState.status === 'loading'}
                      className="rounded-xl h-7 px-2.5 text-xs gap-1.5 cursor-pointer"
                    >
                      <Download className="w-3 h-3" />
                      {newProvFetchState.status === 'loading' ? '拉取模型中…' : '从远端端点拉取可用模型'}
                    </Button>
                    {newProvFetchState.status === 'ok' && (
                      <span className="text-[11px] text-emerald-600 dark:text-emerald-400">
                        {newProvFetchState.msg}
                      </span>
                    )}
                    {newProvFetchState.status === 'err' && (
                      <span className="text-[11px] text-destructive">{newProvFetchState.msg}</span>
                    )}
                  </div>
                  <span className="text-[11px] text-muted-foreground">
                    已选入 {newProvModels.length} 个模型
                  </span>
                </div>

                <ModelRoleEditor
                  models={newProvModels}
                  onChange={setNewProvModels}
                  candidates={newProvFetchState.status === 'ok' ? newProvFetchState.models : []}
                />
              </div>

              <div className="flex justify-end gap-2 pt-1">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setIsAddingProvider(false)}
                  className="rounded-xl text-xs"
                >
                  取消
                </Button>
                <Button
                  type="button"
                  size="sm"
                  data-testid="save-new-provider"
                  onClick={() => void handleAddProvider()}
                  disabled={!newProvName.trim() || !newProvBaseUrl.trim()}
                  className="rounded-xl gap-1 text-xs shrink-0 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  添加
                </Button>
              </div>
            </div>
          )}

          {/* 厂商列表卡片 */}
          <div className="space-y-2.5">
            {providers.map((p) => {
              const isDefaultChat = (form.default_provider || 'default') === p.id
              const isDefaultEmbed = (form.embedding_provider || form.default_provider || 'default') === p.id
              const cardChatModels = p.models.filter((m) => modelRole(m) === 'chat')
              const cardEmbedModels = p.models.filter((m) => modelRole(m) === 'embedding')
              return (
                <div
                  key={p.id}
                  data-testid={`provider-card-${p.id}`}
                  className={`flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-xl border transition-all text-xs ${
                    isDefaultChat || isDefaultEmbed
                      ? 'border-primary/40 bg-accent shadow-xs'
                      : 'border-border bg-card hover:border-foreground/20'
                  }`}
                >
                  <div className="space-y-1 min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-semibold text-foreground text-sm">{p.name}</span>
                      <span className="px-1.5 py-0.5 rounded bg-secondary text-muted-foreground font-mono text-[10px]">
                        {p.protocol}
                      </span>
                      {isDefaultChat && (
                        <span className="px-1.5 py-0.5 rounded bg-primary/10 text-primary font-medium text-[10px]">
                          默认对话
                        </span>
                      )}
                      {isDefaultEmbed && (
                        <span className="px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 font-medium text-[10px]">
                          默认嵌入
                        </span>
                      )}
                    </div>
                    <div className="text-muted-foreground font-mono truncate">{p.baseUrl}</div>
                    {p.models.length === 0 ? (
                      <div className="text-muted-foreground italic">暂未录入模型，可点击编辑自动拉取</div>
                    ) : (
                      <div className="space-y-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-medium text-foreground/80">
                            对话模型 ({cardChatModels.length}):
                          </span>
                          {cardChatModels.length > 0 ? (
                            cardChatModels.map((m) => (
                              <span
                                key={m.id}
                                className="px-1.5 py-0.2 rounded bg-muted font-mono text-[11px] text-muted-foreground"
                              >
                                {m.id}
                                {m.contextWindow ? (
                                  <span className="ml-1 text-[10px] text-foreground/70">
                                    {formatContextWindow(m.contextWindow)}
                                  </span>
                                ) : null}
                              </span>
                            ))
                          ) : (
                            <span className="italic text-muted-foreground">暂无</span>
                          )}
                        </div>
                        {cardEmbedModels.length > 0 && (
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-medium text-emerald-600 dark:text-emerald-400">
                              嵌入模型 ({cardEmbedModels.length}):
                            </span>
                            {cardEmbedModels.map((m) => (
                              <span
                                key={m.id}
                                className="px-1.5 py-0.2 rounded bg-emerald-500/10 border border-emerald-500/30 font-mono text-[11px] text-emerald-700 dark:text-emerald-300"
                              >
                                {m.id}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-1 shrink-0 self-end sm:self-center">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setEditingProvider({
                          id: p.id,
                          name: p.name,
                          protocol: p.protocol,
                          baseUrl: p.baseUrl,
                          apiKey: '',
                          models: p.models.map((m) => ({ ...m, name: m.name || m.id })),
                        })
                        setEditFetchState({ status: 'idle' })
                      }}
                      className="rounded-xl h-8 px-2.5 text-xs gap-1 cursor-pointer"
                      title="编辑此厂商"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                      编辑
                    </Button>
                    {p.id !== 'default' && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        onClick={() => void handleDeleteProvider(p.id)}
                        className="text-muted-foreground hover:text-destructive h-8 w-8 rounded-lg cursor-pointer"
                        title="删除厂商"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </Button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </CardContent>
      </Card>

      {/* 2. 下方：系统全局模型指派 (Global Model Assignments) —— 基于厂商选模型 */}
      <Card className="rounded-2xl border-border bg-card shadow-xs">
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2">
            <Cpu className="w-4 h-4 text-foreground" />
            <CardTitle className="text-base font-semibold">系统全局模型指派</CardTitle>
          </div>
          <CardDescription>
            直接从上方已接入的服务商中，为智能体指定全局默认的对话生成模型与知识库 RAG 向量嵌入模型
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* 对话模型指派卡片 */}
            <div className="p-4 rounded-xl border border-border bg-muted space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <Sparkles className="w-3.5 h-3.5 text-primary" />
                  <span>AI 对话生成模型 (LLM)</span>
                </div>
              </div>

              <div className="space-y-1">
                <Label className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
                  服务厂商 (Provider)
                </Label>
                <Select
                  value={form.default_provider || 'default'}
                  onValueChange={(val) => {
                    const p = providers.find((prov) => prov.id === val)
                    const nextModel = p?.models?.find((m) => modelRole(m) === 'chat')?.id || ''
                    setForm((f) => ({
                      ...f,
                      default_provider: val,
                      // 新渠道暂无 chat 模型时置空，不得残留旧渠道模型标识导致保存时误补录
                      llm_model: nextModel,
                    }))
                    setChatTest({ status: 'idle' })
                  }}
                >
                  <SelectTrigger
                    data-testid="chat-provider-select"
                    className="rounded-xl border-border bg-background text-xs h-9"
                  >
                    <SelectValue placeholder="选择服务厂商" />
                  </SelectTrigger>
                  <SelectContent>
                    {providers.map((p) => (
                      <SelectItem key={p.id} value={p.id} className="text-xs">
                        {p.name} ({p.protocol})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <Label className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
                    对话模型 (Model ID)
                  </Label>
                  {chatModels.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setCustomChatModel(!customChatModel)}
                      className="text-[10px] text-muted-foreground hover:text-foreground flex items-center gap-1 cursor-pointer"
                    >
                      {customChatModel ? (
                        <>
                          <CheckCircle2 className="w-2.5 h-2.5" />
                          <span>从厂商列表选</span>
                        </>
                      ) : (
                        <>
                          <Pencil className="w-2.5 h-2.5" />
                          <span>手动输入 ID</span>
                        </>
                      )}
                    </button>
                  )}
                </div>
                <div className="flex gap-2">
                  <div className="flex-1">
                    {chatModels.length === 0 && (
                      <p
                        data-testid="chat-model-empty-hint"
                        className="text-[11px] text-muted-foreground leading-relaxed mb-1"
                      >
                        该渠道下暂无已录入的文本生成模型：可先在上方「编辑」该服务商，在「文本生成模型」分栏录入，或直接手动输入模型标识。
                      </p>
                    )}
                    {!customChatModel && chatModels.length > 0 ? (
                      <Select
                        value={form.llm_model ?? ''}
                        onValueChange={(val) => {
                          setForm((f) => ({ ...f, llm_model: val }))
                          setChatTest({ status: 'idle' })
                        }}
                      >
                        <SelectTrigger
                          data-testid="chat-model-select"
                          className="rounded-xl border-border bg-background font-mono text-xs h-9"
                        >
                          <SelectValue placeholder="从该厂商选择对话模型" />
                        </SelectTrigger>
                        <SelectContent>
                          {chatModels.map((m) => (
                            <SelectItem key={m.id} value={m.id} className="font-mono text-xs">
                              <span className="flex items-center gap-2">
                                <span>{m.name || m.id}</span>
                                <span className="text-[10px] text-muted-foreground">
                                  {formatContextWindow(m.contextWindow)}
                                  {m.maxTokens ? ` / ${formatContextWindow(m.maxTokens)}` : ''}
                                </span>
                              </span>
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    ) : (
                      <Input
                        placeholder="输入模型 ID"
                        value={form.llm_model ?? ''}
                        onChange={(e) => {
                          setForm((f) => ({ ...f, llm_model: e.target.value }))
                          setChatTest({ status: 'idle' })
                        }}
                        className="rounded-xl border-border bg-background font-mono text-xs h-9"
                      />
                    )}
                  </div>
                  {/* LLM 对话模型测试按钮 */}
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="shrink-0 gap-1.5 rounded-xl border-border text-xs h-9 cursor-pointer"
                    disabled={chatTest.status === 'loading' || !form.llm_model}
                    onClick={handleTestChat}
                  >
                    <FlaskConical className="h-3.5 w-3.5" />
                    {chatTest.status === 'loading' ? '测试中…' : '测试'}
                  </Button>
                </div>
              </div>

              <div className="space-y-1">
                <Label className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider flex items-center gap-1">
                  <Brain className="w-3 h-3" />
                  <span>默认思考深度 (Thinking)</span>
                </Label>
                <Select
                  value={chatModelSupportsReasoning ? form.default_thinking_level || 'medium' : 'off'}
                  disabled={!chatModelSupportsReasoning}
                  onValueChange={(val) => setForm((f) => ({ ...f, default_thinking_level: val }))}
                >
                  <SelectTrigger
                    data-testid="default-thinking-select"
                    className="rounded-xl border-border bg-background text-xs h-9"
                  >
                    <SelectValue placeholder="思考深度" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="off" className="text-xs">
                      关闭思考 (Off)
                    </SelectItem>
                    <SelectItem value="low" className="text-xs">
                      快速思考 (Low)
                    </SelectItem>
                    <SelectItem value="medium" className="text-xs">
                      标准思考 (Medium - 推荐)
                    </SelectItem>
                    <SelectItem value="high" className="text-xs">
                      深度推理 (High)
                    </SelectItem>
                  </SelectContent>
                </Select>
                {!chatModelSupportsReasoning && (
                  <p
                    data-testid="thinking-disabled-hint"
                    className="text-[11px] text-muted-foreground leading-relaxed"
                  >
                    当前选定的对话模型未开启「支持思考」，默认思考深度已锁定为关闭；可在上方编辑该模型开启。
                  </p>
                )}
              </div>

              <div className="pt-0.5">
                {chatTest.status === 'ok' && (
                  <p className="text-xs text-emerald-600 dark:text-emerald-400 break-all">{chatTest.msg}</p>
                )}
                {chatTest.status === 'err' && (
                  <p className="text-xs text-destructive break-all">{chatTest.msg}</p>
                )}
              </div>
            </div>

            {/* 向量嵌入模型指派卡片 */}
            <div className="p-4 rounded-xl border border-border bg-muted space-y-3">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                <Database className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                <span>知识库向量嵌入模型 (Embedding)</span>
              </div>

              <div className="space-y-1">
                <Label className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
                  服务厂商 (Provider)
                </Label>
                <Select
                  value={form.embedding_provider || form.default_provider || 'default'}
                  onValueChange={(val) => {
                    const p = providers.find((prov) => prov.id === val)
                    const nextModel = p?.models?.find((m) => modelRole(m) === 'embedding')?.id || ''
                    setForm((f) => ({
                      ...f,
                      embedding_provider: val,
                      embedding_model: nextModel,
                    }))
                    setEmbedTest({ status: 'idle' })
                  }}
                >
                  <SelectTrigger
                    data-testid="embedding-provider-select"
                    className="rounded-xl border-border bg-background text-xs h-9"
                  >
                    <SelectValue placeholder="选择服务厂商" />
                  </SelectTrigger>
                  <SelectContent>
                    {providers.map((p) => (
                      <SelectItem key={p.id} value={p.id} className="text-xs">
                        {p.name} ({p.protocol})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <Label className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
                    向量模型 (Model ID)
                  </Label>
                  {embedModels.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setCustomEmbedModel(!customEmbedModel)}
                      className="text-[10px] text-muted-foreground hover:text-foreground flex items-center gap-1 cursor-pointer"
                    >
                      {customEmbedModel ? (
                        <>
                          <CheckCircle2 className="w-2.5 h-2.5" />
                          <span>从厂商列表选</span>
                        </>
                      ) : (
                        <>
                          <Pencil className="w-2.5 h-2.5" />
                          <span>手动输入 ID</span>
                        </>
                      )}
                    </button>
                  )}
                </div>
                {embedModels.length === 0 && (
                  <p
                    data-testid="embedding-model-empty-hint"
                    className="text-[11px] text-muted-foreground leading-relaxed"
                  >
                    该渠道下暂无已录入的向量嵌入模型：可先在上方「编辑」该服务商，在「向量嵌入模型」分栏录入，或直接手动输入模型标识。
                  </p>
                )}
                <div className="flex gap-2">
                  <div className="flex-1">
                    {!customEmbedModel && embedModels.length > 0 ? (
                      <Select
                        value={form.embedding_model ?? ''}
                        onValueChange={(val) => {
                          setForm((f) => ({ ...f, embedding_model: val }))
                          setEmbedTest({ status: 'idle' })
                        }}
                      >
                        <SelectTrigger
                          data-testid="embedding-model-select"
                          className="rounded-xl border-border bg-background font-mono text-xs h-9"
                        >
                          <SelectValue placeholder="从该厂商选择向量模型" />
                        </SelectTrigger>
                        <SelectContent>
                          {embedModels.map((m) => (
                            <SelectItem key={m.id} value={m.id} className="font-mono text-xs">
                              {m.name || m.id}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    ) : (
                      <Input
                        placeholder="如: text-embedding-3-large 或 nomic-embed-text"
                        value={form.embedding_model ?? ''}
                        onChange={(e) => {
                          setForm((f) => ({ ...f, embedding_model: e.target.value }))
                          setEmbedTest({ status: 'idle' })
                        }}
                        className="rounded-xl border-border bg-background font-mono text-xs h-9"
                      />
                    )}
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="shrink-0 gap-1.5 rounded-xl border-border text-xs h-9 cursor-pointer"
                    disabled={embedTest.status === 'loading' || !form.embedding_model}
                    onClick={handleTestEmbedding}
                  >
                    <FlaskConical className="h-3.5 w-3.5" />
                    {embedTest.status === 'loading' ? '测试中…' : '测试'}
                  </Button>
                </div>
              </div>

              {showEmbeddingDimensionHint && (
                <div
                  data-testid="embedding-dimension-hint"
                  className="flex items-start gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2 text-[11px] text-amber-700 dark:text-amber-300 leading-relaxed"
                >
                  <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                  <span>
                    向量维度兼容提示：不同嵌入模型的向量维度可能不一致，存量旧维度文档在检索时会自动跳过向量路并回退至全文检索；如需按新模型生效向量语义检索，可在保存后重新同步对应笔记库或重新上传文档。
                  </span>
                </div>
              )}

              <div className="pt-1">
                {embedTest.status === 'ok' && (
                  <p className="text-xs text-emerald-600 dark:text-emerald-400 break-all">{embedTest.msg}</p>
                )}
                {embedTest.status === 'err' && (
                  <p className="text-xs text-destructive break-all">{embedTest.msg}</p>
                )}
                {embedTest.status === 'idle' && (
                  <p className="text-[11px] text-muted-foreground leading-relaxed">
                    专用于知识库切片向量化。可选用与对话同一厂商，亦可单独使用本地 Ollama 厂商零费用嵌入。
                  </p>
                )}
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* 厂商编辑模态框 (Modal) —— 支持自动获取模型并勾选录入 */}
      {editingProvider && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-in fade-in duration-200">
          <div className="bg-card border border-border rounded-2xl max-w-2xl w-full p-6 shadow-2xl space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between pb-2 border-b border-border">
              <div className="flex items-center gap-2">
                <Pencil className="w-4 h-4 text-primary" />
                <h3 className="font-semibold text-base">配置厂商与录入模型 - {editingProvider.name}</h3>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7 rounded-lg text-muted-foreground cursor-pointer"
                onClick={() => setEditingProvider(null)}
              >
                <X className="w-4 h-4" />
              </Button>
            </div>

            <div className="space-y-3.5 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
                    厂商名称
                  </Label>
                  <Input
                    value={editingProvider.name}
                    onChange={(e) => setEditingProvider({ ...editingProvider, name: e.target.value })}
                    className="rounded-xl text-xs"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
                    通信协议
                  </Label>
                  <Select
                    value={editingProvider.protocol}
                    onValueChange={(val) =>
                      setEditingProvider({
                        ...editingProvider,
                        protocol: val as ProviderProtocol,
                      })
                    }
                  >
                    <SelectTrigger
                      data-testid="edit-provider-protocol"
                      className="rounded-xl border-border bg-background text-xs h-9"
                    >
                      <SelectValue placeholder="通信协议" />
                    </SelectTrigger>
                    <SelectContent>
                      {PROTOCOL_OPTIONS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value} className="text-xs">
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
                    Base URL (服务商端点)
                  </Label>
                  <Input
                    value={editingProvider.baseUrl}
                    onChange={(e) => setEditingProvider({ ...editingProvider, baseUrl: e.target.value })}
                    className="rounded-xl font-mono text-xs"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
                    API Key (留空表示保持现有密钥)
                  </Label>
                  <PasswordInput
                    placeholder="留空则保持现有密钥不变"
                    value={editingProvider.apiKey}
                    onChange={(e) => setEditingProvider({ ...editingProvider, apiKey: e.target.value })}
                    className="rounded-xl font-mono text-xs"
                  />
                </div>
              </div>

              {/* 核心：自动拉取模型并按角色双分栏录入 */}
              <div className="p-3.5 rounded-xl border border-border bg-background space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={handleFetchModelsForEditing}
                      disabled={editFetchState.status === 'loading'}
                      className="rounded-xl h-7 px-2.5 text-xs gap-1.5 cursor-pointer"
                    >
                      <Download className="w-3 h-3" />
                      {editFetchState.status === 'loading' ? '正在拉取模型…' : '从该厂商自动获取可用模型'}
                    </Button>
                    {editFetchState.status === 'ok' && (
                      <span className="text-[11px] text-emerald-600 dark:text-emerald-400">
                        {editFetchState.msg}
                      </span>
                    )}
                    {editFetchState.status === 'err' && (
                      <span className="text-[11px] text-destructive">{editFetchState.msg}</span>
                    )}
                  </div>
                  <span className="text-[11px] text-muted-foreground">
                    已录入 <b>{editingProvider.models.length}</b> 个模型
                  </span>
                </div>

                <ModelRoleEditor
                  models={editingProvider.models}
                  onChange={(models) => setEditingProvider({ ...editingProvider, models })}
                  candidates={editFetchState.status === 'ok' ? editFetchState.models : []}
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-border">
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="cancel-edit-provider"
                onClick={() => setEditingProvider(null)}
                className="rounded-xl text-xs cursor-pointer"
              >
                取消
              </Button>
              <Button
                type="button"
                size="sm"
                data-testid="save-edit-provider"
                onClick={() => void handleSaveEditProvider()}
                className="rounded-xl text-xs cursor-pointer"
              >
                保存
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
