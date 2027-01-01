import type { Context } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Provider } from "@earendil-works/pi-ai/models";
import { randomUUID } from "node:crypto";
import {
  CompactionEntry,
  configure,
  createRegistry,
  Harness,
  InboxDoc,
  LiveDoc,
  ResetEntry,
  UsageDoc,
  watchEvents,
  type AgentEventStream,
  type Conversation,
  type ConversationId,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type SubmissionId,
  type Registry,
} from "@earendil-works/pi-durable";
import {
  channelToHostKey,
  entryMessageId,
  parseEntryMessageId,
  parseSubmissionMessageId,
  submissionMessageId,
  type ConversationScope,
  type ConversationSummary,
  type HostApprovalRecord,
  type SessionDynamicGrant,
  type ThinkingLevel,
} from "../../shared/types.ts";
import { createLogger } from "../logging.ts";
import { AppDatabase, DEFAULT_SCOPE } from "../db/database.ts";
import { HostManager, type HostTransportRunner } from "../host/executor.ts";
import type { HostApprovalDecision } from "../host/guard.ts";
import { QQBotService } from "../qqbot/service.ts";
import { HybridRagPipeline } from "../rag/hybrid-retriever.ts";
import { VaultManager } from "../vault/syncer.ts";
import { withAutomaticCompaction } from "./compaction.ts";
import { MemoriaScopeDoc } from "./documents.ts";
import {
  createMemoriaExtensions,
  resolveExtensionsForScope,
  resolveToolAgentMeta,
  type MemoriaExtensionsBundle,
} from "./extensions.ts";
import { ModelsRegistryManager } from "./models-registry.ts";
import { inferChatModelSpec } from "./model-specs.ts";
import { ContextUsageReader } from "./context-usage.ts";
import {
  ToolResultService,
  effectiveReplacements,
  evaluateRoundPause,
  retryPendingReplacements,
  type PendingReplacement,
} from "./tool-results.ts";
import type { ContextUsage } from "../../shared/context-usage.ts";
import { contentText } from "../../shared/content-text.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export interface FormattedMessage {
  id: string;
  entry_id?: number;
  session_id: string;
  role: "user" | "assistant";
  content: string;
  status: "completed" | "streaming" | "pending_approval" | "interrupted" | "failed" | "queued";
  /** 审批挂起时携带 `approval_id` / `host_*` / `command`，供刷新或重新进入会话后恢复审批卡片。 */
  metadata?: Record<string, unknown>;
  created_at: string;
  sources: Array<{
    text: string;
    score: number;
    doc_id: string;
    kb_id?: string;
    filename?: string;
    path?: string;
    source?: string;
  }>;
  trace?: {
    trace_id: string;
    workflow_name: string;
    metadata: Record<string, unknown>;
    spans: Array<{
      id: string;
      type: string;
      name: string;
      agent_id: string;
      agent_name: string;
      agent_role: string;
      started_at?: string | null;
      ended_at?: string | null;
      duration_ms?: number | null;
      reasoning?: string | null;
      usage?: {
        prompt_tokens: number;
        completion_tokens: number;
        total_tokens: number;
      } | null;
      data?: Record<string, unknown>;
      error?: unknown;
    }>;
    summary: {
      duration_ms: number | null;
      reasoning: string | null;
      span_count: number;
      tool_count: number;
      model_count: number;
      error_count: number;
      total_tokens: number;
      prompt_tokens: number;
      completion_tokens: number;
    };
  } | null;
}

type TokenUsage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
};

type ToolCallRequest = { id: string; name: string; arguments: unknown };

/** generation span 的 `data.output` 结构（与 Web 端 `GenerationSpanOutput` 保持一致）。 */
interface GenerationSpanOutput {
  thought?: string;
  tool_calls?: ToolCallRequest[];
  content?: string;
  usage?: TokenUsage;
}

/** 将模型侧 usage 归一化为 span 用的 Token 统计（全零时返回 null）。 */
function normalizeUsage(input: unknown, output: unknown, total?: unknown): TokenUsage | null {
  const prompt = Number(input ?? 0);
  const completion = Number(output ?? 0);
  const sum = Number(total ?? prompt + completion);
  return prompt > 0 || completion > 0 || sum > 0
    ? { prompt_tokens: prompt, completion_tokens: completion, total_tokens: sum }
    : null;
}

/** 解析一次助手消息的思考 / 文本 / 工具调用块（已落盘与在飞共用同一套切分规则）。 */
function parseAssistantBlocks(
  blocks: readonly any[],
  fallbackCallId: string,
): { thinkingParts: string[]; textParts: string[]; toolCalls: ToolCallRequest[] } {
  const thinkingParts: string[] = [];
  const textParts: string[] = [];
  const toolCalls: ToolCallRequest[] = [];
  for (const block of blocks) {
    if (block?.type === "thinking" && block.thinking) {
      thinkingParts.push(block.thinking);
    } else if (block?.type === "text" && block.text) {
      textParts.push(block.text);
    } else if (block?.type === "toolCall") {
      toolCalls.push({
        id: block.id || fallbackCallId,
        name: block.name,
        arguments: block.arguments,
      });
    }
  }
  return { thinkingParts, textParts, toolCalls };
}

/** 组装 generation span 的 `data.output`（无任何字段时返回 null）。 */
function buildGenerationSpanOutput(
  thought: string,
  text: string,
  toolCalls: ToolCallRequest[],
  usage: TokenUsage | null,
): GenerationSpanOutput | null {
  const output: GenerationSpanOutput = {};
  if (thought) output.thought = thought;
  if (toolCalls.length > 0) output.tool_calls = toolCalls;
  if (text) output.content = text;
  if (usage) output.usage = usage;
  return Object.keys(output).length > 0 ? output : null;
}

export class MemoriaAgentRuntime {
  readonly db: AppDatabase;
  readonly pipeline: HybridRagPipeline;
  readonly vaultManager: VaultManager;
  readonly hostManager: HostManager;
  readonly qqBot: QQBotService;
  readonly modelsManager: ModelsRegistryManager;
  readonly registry: Registry;
  readonly extensionsBundle: MemoriaExtensionsBundle;
  readonly harness: Harness;
  readonly toolResults: ToolResultService;
  private readonly contextUsage: ContextUsageReader;
  private readonly gcTimer: NodeJS.Timeout;

  private constructor(
    db: AppDatabase,
    pipeline: HybridRagPipeline,
    vaultManager: VaultManager,
    hostManager: HostManager,
    modelsManager: ModelsRegistryManager,
    registry: Registry,
    extensionsBundle: MemoriaExtensionsBundle,
    harness: Harness,
    contextUsage: ContextUsageReader,
    toolResults: ToolResultService,
    gcTimer: NodeJS.Timeout,
  ) {
    this.db = db;
    this.pipeline = pipeline;
    this.vaultManager = vaultManager;
    this.hostManager = hostManager;
    this.modelsManager = modelsManager;
    this.registry = registry;
    this.extensionsBundle = extensionsBundle;
    this.harness = harness;
    this.contextUsage = contextUsage;
    this.toolResults = toolResults;
    this.gcTimer = gcTimer;
    this.qqBot = new QQBotService(db, this);
  }

  static async create(options?: {
    db?: AppDatabase;
    dbPath?: string;
    customProviders?: Provider[];
    hostRunner?: HostTransportRunner;
    context?: Context;
    /** 结果文件目录；缺省时与 SQLite 同级的 tool-results 子目录，内存库用临时目录。 */
    toolResultDir?: string;
  }): Promise<MemoriaAgentRuntime> {
    const context = options?.context ?? BACKGROUND_CONTEXT;
    const db = options?.db ?? new AppDatabase(options?.dbPath);
    const pipeline = new HybridRagPipeline(db);
    const vaultManager = new VaultManager(db, pipeline);
    const hostManager = new HostManager(db, { customRunner: options?.hostRunner });
    const modelsManager = new ModelsRegistryManager(db, options?.customProviders);
    const registry = createRegistry();
    const dbPath = db.dbPath;
    const resultDir =
      options?.toolResultDir ??
      process.env.MEMORIA_TOOL_RESULTS_DIR ??
      (dbPath === ":memory:" || !dbPath
        ? mkdtempSync(join(tmpdir(), "memoria-tool-results-"))
        : join(dirname(dbPath), "tool-results"));
    const toolResults = new ToolResultService(db, resultDir);
    const extensionsBundle = createMemoriaExtensions(db, pipeline, hostManager, toolResults);
    for (const ext of extensionsBundle.all) {
      registry.install(ext);
    }

    const storage = await db.openDurableStorage();
    const harness = await Harness.open(
      storage,
      {
        models: modelsManager.models,
        registry: withAutomaticCompaction(registry, evaluateRoundPause, (runtime, context) =>
          retryPendingReplacements(toolResults, runtime as any, context),
        ),
        // 受限只读环境：模型只能读取当前会话获授权的结果文件。
        env: (target) => toolResults.restrictedEnv(String(target.conversationId)),
        settings: {
          extensions: [
            extensionsBundle.base,
            extensionsBundle.discovery,
            extensionsBundle.subagent,
          ],
          progress: { partialIntervalMs: 80, outputIntervalMs: 80 },
          toolExecution: "parallel",
          contextRetentionMs: 0,
        },
        conversationCreated: async (tx, conv) => {
          const eff = db.getEffectiveSettings();
          const scopeDraft = await tx.doc(MemoriaScopeDoc, conv.id);
          scopeDraft.kbIds = [];
          scopeDraft.hostIds = [];
          scopeDraft.webSearch = eff.enable_web_search === "true";
          scopeDraft.subagentEnabled = true;
        },
      },
      context,
    );

    harness.resume();
    toolResults.attach(harness, modelsManager.models);
    // 定期回收失去引用与异常中断遗留的结果文件。
    const gcTimer = setInterval(() => {
      try {
        toolResults.collectGarbage();
      } catch {
        // 回收失败不影响主流程，下次轮询重试。
      }
    }, 10 * 60 * 1000);
    gcTimer.unref?.();
    const eff = db.getEffectiveSettings();
    vaultManager.startPolling(Number(eff.vault_sync_interval_minutes) || 15);
    createLogger("memoria.agent.runtime").info(
      `运行时已启动 (llm=${eff.llm_model || "-"}, 同步间隔=${eff.vault_sync_interval_minutes || 15}min)`,
    );

    const runtime = new MemoriaAgentRuntime(
      db,
      pipeline,
      vaultManager,
      hostManager,
      modelsManager,
      registry,
      extensionsBundle,
      harness,
      new ContextUsageReader(storage),
      toolResults,
      gcTimer,
    );
    return runtime;
  }

  /**
   * 计算会话作用域：激活集合只增不减，动态授权随主机移除而失效。
   */
  private computeScope(
    next: Partial<ConversationScope> | undefined,
    base: ConversationScope,
  ): ConversationScope {
    const n = next ?? {};
    const hostIds = [...(n.hostIds ?? base.hostIds)];
    const grants = [...(n.hostDynamicGrants ?? base.hostDynamicGrants ?? [])].filter(
      (grant: SessionDynamicGrant) => hostIds.includes(grant.hostId),
    );

    return {
      kbIds: [...(n.kbIds ?? base.kbIds)],
      hostIds,
      hostDynamicGrants: grants,
      webSearch: n.webSearch ?? base.webSearch,
      subagentEnabled: n.subagentEnabled ?? base.subagentEnabled,
    };
  }

  async createConversation(
    params?: {
      id?: string;
      title?: string;
      channel?: "web" | "qq";
      modelProvider?: string;
      modelId?: string;
      thinkingLevel?: ThinkingLevel;
      scope?: Partial<ConversationScope>;
    },
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<{ summary: ConversationSummary; conversation: Conversation }> {
    const eff = this.db.getEffectiveSettings();
    const providerId = params?.modelProvider || eff.default_provider || "default";
    const modelId = params?.modelId || eff.llm_model;
    this.modelsManager.ensureModelRegistered(providerId, modelId);
    // 目标模型未开启思考能力时，无论请求或全局默认何档位一律钳制为关闭。
    const thinkingLevel = this.modelsManager.clampThinkingLevelForModel(
      providerId,
      modelId,
      params?.thinkingLevel || eff.default_thinking_level || "medium",
    );
    const baseScope: ConversationScope = {
      ...DEFAULT_SCOPE,
      webSearch: eff.enable_web_search === "true",
    };
    const scope = this.computeScope(params?.scope, baseScope);
    const channel = params?.channel || "web";
    const selectedExtensions = resolveExtensionsForScope(scope, this.extensionsBundle);

    const conv = await this.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: providerId, modelId },
          thinkingLevel: thinkingLevel === "off" ? undefined : (thinkingLevel as any),
          extensions: selectedExtensions,
        },
        init: async (tx, convId) => {
          const doc = await tx.doc(MemoriaScopeDoc, convId);
          doc.kbIds = [...scope.kbIds];
          doc.hostIds = [...scope.hostIds];
          doc.hostDynamicGrants = [...(scope.hostDynamicGrants ?? [])];
          doc.rootConversationId = params?.id || String(convId);
          doc.channel = channelToHostKey(channel);
          doc.webSearch = scope.webSearch;
          doc.subagentEnabled = scope.subagentEnabled;
        },
      },
      context,
    );

    const summary = this.db.registerConversation({
      id: params?.id || String(conv.id),
      durableId: Number(conv.id),
      title: params?.title || "新对话",
      channel,
      modelProvider: providerId,
      modelId,
      thinkingLevel,
      scope,
    });

    return { summary, conversation: conv };
  }

  async getOrCreateConversation(
    id?: string,
    context: Context = BACKGROUND_CONTEXT,
    options?: { channel?: "web" | "qq" },
  ): Promise<{ summary: ConversationSummary; conversation: Conversation }> {
    if (id) {
      const existingMeta = this.db.getConversation(id);
      if (existingMeta) {
        const conv = await this.harness.conversation(existingMeta.durableId as ConversationId, context);
        if (conv) {
          return { summary: existingMeta, conversation: conv };
        }
      }
      return this.createConversation({ id, channel: options?.channel }, context);
    }
    return this.createConversation({ channel: options?.channel }, context);
  }

  async configureConversation(
    id: string,
    patch: {
      title?: string;
      modelProvider?: string;
      modelId?: string;
      thinkingLevel?: ThinkingLevel;
      scope?: Partial<ConversationScope>;
    },
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<ConversationSummary | undefined> {
    const existing = this.db.getConversation(id);
    if (!existing) return undefined;

    const conv = await this.harness.conversation(existing.durableId as ConversationId, context);
    if (!conv) return undefined;

    const nextProvider = patch.modelProvider ?? existing.modelProvider;
    const nextModelId = patch.modelId ?? existing.modelId;
    // 激活集合只增不减：未显式提供的字段一律沿用会话当前作用域。
    const nextScope: ConversationScope = this.computeScope(patch.scope, existing.scope);

    this.modelsManager.ensureModelRegistered(nextProvider, nextModelId);
    const nextThinking = this.modelsManager.clampThinkingLevelForModel(
      nextProvider,
      nextModelId,
      patch.thinkingLevel ?? existing.thinkingLevel,
    );
    const selectedExtensions = resolveExtensionsForScope(nextScope, this.extensionsBundle);

    await conv.commit(async (tx) => {
      const doc = await tx.doc(MemoriaScopeDoc, conv.id);
      doc.kbIds = [...nextScope.kbIds];
      doc.hostIds = [...nextScope.hostIds];
      doc.hostDynamicGrants = [...(nextScope.hostDynamicGrants ?? [])];
      doc.rootConversationId = doc.rootConversationId ?? existing.id;
      doc.channel = doc.channel ?? channelToHostKey(existing.channel);
      doc.webSearch = nextScope.webSearch;
      doc.subagentEnabled = nextScope.subagentEnabled;
      await configure(tx, conv.id, {
        model: { provider: nextProvider, modelId: nextModelId },
        thinkingLevel: nextThinking === "off" ? null : (nextThinking as any),
        extensions: selectedExtensions,
      });
    }, context);

    return this.db.updateConversationMeta(existing.id, {
      title: patch.title,
      modelProvider: nextProvider,
      modelId: nextModelId,
      thinkingLevel: nextThinking,
      scope: nextScope,
    });
  }

  async submitMessage(
    params: {
      conversationId?: string;
      content: string;
      whenBusy?: "steer" | "followUp" | "reject";
      requestId?: string;
      modelProvider?: string;
      modelId?: string;
      thinkingLevel?: ThinkingLevel;
      scope?: Partial<ConversationScope>;
      /** Web `@` 提及随消息附带的知识库增量激活 ID。 */
      activateKbIds?: string[];
      /** Web `@` 提及随消息附带的受控主机增量激活 ID。 */
      activateHostIds?: string[];
      channel?: "web" | "qq";
    },
    context: Context = BACKGROUND_CONTEXT,
  ) {
    const { summary, conversation } = await this.getOrCreateConversation(
      params.conversationId,
      context,
      { channel: params.channel },
    );

    // 显式指定通道的提交（如 QQ 私聊）必须把会话文档的执行通道同步为本轮通道，
    // 否则复用既有 `web` 会话 id 时，主机审计来源仍记录创建时的通道。
    if (params.channel) {
      const desiredChannel = channelToHostKey(params.channel);
      await conversation.commit(async (tx) => {
        const doc = await tx.doc(MemoriaScopeDoc, conversation.id);
        if (doc.channel !== desiredChannel) doc.channel = desiredChannel;
      }, context);
    }

    // 增量激活：过滤真实存在的 ID 后与会话当前激活集合取并集，绝不用前端空数组覆盖。
    const activatedKbIds = (params.activateKbIds ?? []).filter((id) => Boolean(this.db.getKB(id)));
    const activatedHostIds = (params.activateHostIds ?? []).filter((id) =>
      Boolean(this.hostManager.getDecryptedHost(id)),
    );
    let scopePatch: Partial<ConversationScope> | undefined = params.scope
      ? { ...params.scope }
      : undefined;
    // 严格并集保护：只要调用方传入了 scope.kbIds / hostIds（即便是空数组），也必须与会话既有
    // 激活集合及本轮 activate* 取并集去重，绝不允许 submitMessage 用空数组覆盖前序轮次已激活资源。
    const requestedKbIds = params.scope?.kbIds;
    const requestedHostIds = params.scope?.hostIds;
    if (requestedKbIds !== undefined || activatedKbIds.length > 0) {
      scopePatch = {
        ...(scopePatch ?? {}),
        kbIds: Array.from(
          new Set([...(summary.scope.kbIds ?? []), ...(requestedKbIds ?? []), ...activatedKbIds]),
        ),
      };
    }
    if (requestedHostIds !== undefined || activatedHostIds.length > 0) {
      scopePatch = {
        ...(scopePatch ?? {}),
        hostIds: Array.from(
          new Set([
            ...(summary.scope.hostIds ?? []),
            ...(requestedHostIds ?? []),
            ...activatedHostIds,
          ]),
        ),
      };
    }

    // 会话不固持模型：未显式指定时每次提交都重新解析当前全局默认，
    // 否则在系统设置里改了默认模型，老会话重发仍会走旧模型。
    const eff = this.db.getEffectiveSettings();
    const nextProvider = params.modelProvider || eff.default_provider || "default";
    const nextModelId = params.modelId || eff.llm_model;
    const modelChanged =
      nextProvider !== summary.modelProvider || nextModelId !== summary.modelId;
    // 当前生效思考深度：非思考模型无论请求何档位一律钳制为关闭。
    this.modelsManager.ensureModelRegistered(nextProvider, nextModelId);
    const effectiveThinking = this.modelsManager.clampThinkingLevelForModel(
      nextProvider,
      nextModelId,
      params.thinkingLevel || summary.thinkingLevel,
    );

    // 存量升级会话（升级前创建，可能未挂载 discovery 扩展）：即便本轮模型未变且未传 scope，
    // 也要在提交前补齐主会话发现工具，无需用户先 `/new` 即可使用 list_* / activate_*。
    const currentExtensions = (await conversation.agent(context)).extensions;
    const hasDiscovery = currentExtensions.some(
      (extension) => extension.name === this.extensionsBundle.discovery.name,
    );

    // 首轮模型请求前完成激活配置，确保 `@` 直达激活无需额外的目录查询回合。
    if (
      modelChanged ||
      params.thinkingLevel ||
      scopePatch ||
      !hasDiscovery ||
      effectiveThinking !== summary.thinkingLevel
    ) {
      await this.configureConversation(
        summary.id,
        {
          modelProvider: nextProvider,
          modelId: nextModelId,
          thinkingLevel: params.thinkingLevel,
          scope: scopePatch,
        },
        context,
      );
    }

    this.db.touchConversation(summary.id, params.content.trim());

    const submission = await conversation.submit(
      {
        type: "input",
        content: params.content,
        whenBusy: params.whenBusy ?? "followUp",
        requestId: params.requestId,
      },
      context,
    );

    return {
      summary: this.db.getConversation(summary.id)!,
      conversation,
      submission,
    };
  }

  /** 三态审批响应：approve_session 时把动作签名持久化为根会话动态授权。 */
  async respondHostApproval(
    approvalId: string,
    decision: HostApprovalDecision,
    context: Context = BACKGROUND_CONTEXT,
  ) {
    const record = this.hostManager.approvalManager.getApproval(approvalId);
    if (!record) return undefined;
    const wantsSession =
      typeof decision === "object" && decision.decision === "approve_session";
    if (wantsSession && record.action_signature) {
      // 先落授权再唤醒等待器，确保子会话恢复执行后立即感知。
      await this.addDynamicGrant(
        record.conversation_id,
        record.host_id,
        record.action_signature,
        context,
      );
    }
    return this.hostManager.approvalManager.respond(approvalId, decision);
  }

  private async addDynamicGrant(
    conversationId: string,
    hostId: string,
    signature: string,
    context: Context,
  ): Promise<void> {
    const existing = this.db.getConversation(conversationId);
    if (!existing) return;
    const scope: ConversationScope = { ...existing.scope };
    const grants: SessionDynamicGrant[] = [...(scope.hostDynamicGrants ?? [])];
    if (!grants.some((g) => g.hostId === hostId && g.signature === signature)) {
      grants.push({
        id: `grant_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
        hostId,
        signature,
        createdAt: Date.now(),
      });
    }
    scope.hostDynamicGrants = grants;
    const conv = await this.harness.conversation(existing.durableId as ConversationId, context);
    if (conv) {
      await conv.commit(async (tx) => {
        const doc = await tx.doc(MemoriaScopeDoc, conv.id);
        doc.hostDynamicGrants = grants;
      }, context);
    }
    this.db.updateConversationMeta(existing.id, { scope });
  }

  /** 清空某会话的全部动态授权（会话重置 / 手动撤销）。 */
  async clearConversationDynamicGrants(
    id: string,
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<void> {
    const existing = this.db.getConversation(id);
    if (!existing) return;
    const scope: ConversationScope = { ...existing.scope, hostDynamicGrants: [] };
    const conv = await this.harness.conversation(existing.durableId as ConversationId, context);
    if (conv) {
      await conv.commit(async (tx) => {
        const doc = await tx.doc(MemoriaScopeDoc, conv.id);
        doc.hostDynamicGrants = [];
      }, context);
    }
    this.db.updateConversationMeta(existing.id, { scope });
  }

  async watchConversationEvents(
    id: string,
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<{ summary: ConversationSummary; stream: AgentEventStream } | undefined> {
    const existing = this.db.getConversation(id);
    if (!existing) return undefined;
    const stream = await watchEvents(this.harness, existing.durableId as ConversationId, context);
    return { summary: existing, stream };
  }

  async abortConversation(id: string, context: Context = BACKGROUND_CONTEXT): Promise<boolean> {
    const existing = this.db.getConversation(id);
    if (!existing) return false;
    const conv = await this.harness.conversation(existing.durableId as ConversationId, context);
    if (!conv) return false;
    await conv.abort(context, { background: true });
    return true;
  }

  async truncateConversation(
    id: string,
    messageId: string,
    inclusive = true,
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<{ session_id: string; deleted_count: number } | undefined> {
    const existing = this.db.getConversation(id);
    if (!existing) return undefined;

    await this.abortConversation(id, context).catch(() => {});

    const rawId = String(messageId).trim();
    // Web 端的流式入口手里只有 init 事件给的 `user_<submissionId>`，没有条目 id。
    // 之前只剥 `msg_` 就 Number()，`user_1` 得到 NaN 后静默返回 deleted_count: 0，
    // 于是「停止生成」的回滚彻底失效：页面先删掉用户消息，重新拉取又把它放回来。
    const entryId = await this.resolveEntryId(existing.durableId as ConversationId, rawId, context);
    if (entryId === undefined) {
      return { session_id: existing.id, deleted_count: 0 };
    }

    const result = this.db.truncateConversationEntries(existing.durableId, entryId, inclusive);
    // 回退时同步撤销受影响轮次及其子任务的结果引用，并回收无引用文件。
    if (result.count > 0) {
      this.toolResults.revokeForEntries(String(existing.durableId), [], result.callIds);
      for (const childId of result.childConversationIds) {
        this.toolResults.revokeConversation(childId);
      }
      // 被删除轮次的待补交替换一并清理，保留未受影响轮次的待恢复内容。
      this.toolResults.prunePendingReplacements(String(existing.durableId));
      this.toolResults.scheduleGarbageCollection();
    }
    return { session_id: existing.id, deleted_count: result.count };
  }

  /** 删除会话时撤销其与子任务的全部结果引用。 */
  async deleteConversation(
    id: string,
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<boolean> {
    const existing = this.db.getConversation(id);
    if (!existing) return false;
    await this.abortConversation(id, context).catch(() => {});
    const removed = this.db.deleteConversation(id);
    this.toolResults.revokeConversation(String(existing.durableId));
    this.toolResults.scheduleGarbageCollection();
    return removed;
  }

  /** 重置会话时撤销受影响轮次及其子任务的结果引用。 */
  async resetConversation(
    id: string,
    handoff: string | undefined,
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<boolean> {
    const existing = this.db.getConversation(id);
    if (!existing) return false;
    const conv = await this.harness.conversation(existing.durableId as ConversationId, context);
    if (!conv) return false;
    await conv.reset(handoff, context);
    await this.clearConversationDynamicGrants(id, context);
    this.toolResults.revokeConversation(String(existing.durableId));
    this.toolResults.scheduleGarbageCollection();
    return true;
  }

  /** 把 `msg_<entryId>` / `user_<submissionId>` / 裸数字统一解析成条目 id。 */
  private async resolveEntryId(
    conversationId: ConversationId,
    messageId: string,
    context: Context,
  ): Promise<number | undefined> {
    const submissionId = parseSubmissionMessageId(messageId);
    if (submissionId !== undefined) {
      const submission = await this.harness.submission(submissionId as SubmissionId, context);
      const record = await submission?.status(context);
      return record?.entry === undefined ? undefined : Number(record.entry);
    }
    return parseEntryMessageId(messageId);
  }

  async withContextUsage(
    summary: ConversationSummary,
    includeHistory = true,
  ): Promise<ConversationSummary & { contextUsage: ContextUsage }> {
    const model = this.modelsManager.models.getModel(summary.modelProvider, summary.modelId);
    const contextWindow = model?.contextWindow ?? inferChatModelSpec(summary.modelId).contextWindow;
    const conv = await this.harness.conversation(summary.durableId as ConversationId, BACKGROUND_CONTEXT);
    return {
      ...summary,
      contextUsage: await this.contextUsage.read(conv, contextWindow, includeHistory),
    };
  }

  async getConversationMessages(
    id: string,
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<FormattedMessage[] | undefined> {
    const existing = this.db.getConversation(id);
    if (!existing) return undefined;
    const conv = await this.harness.conversation(existing.durableId as ConversationId, context);
    if (!conv) return undefined;

    // 上下文只含摘要和近期原文。聊天回看需要完整记录，逆序取到最近一次重置为止。
    const entries: EntryRecord[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await conv.entries({ order: "descending" }, 256, cursor, context);
      const reset = page.items.findIndex((entry) => ResetEntry.is(entry));
      if (reset >= 0) {
        entries.push(...page.items.slice(0, reset));
        break;
      }
      entries.push(...page.items);
      cursor = page.next;
    } while (cursor);
    const [live, inbox, usage] = await Promise.all([
      this.harness.snapshot(LiveDoc, conv.id, context),
      this.harness.snapshot(InboxDoc, conv.id, context),
      this.harness.snapshot(UsageDoc, conv.id, context),
    ]);
    // 审批冒泡：根会话（含其派生的子会话）在途 pending 审批全部并入消息元数据。
    const pendingApprovals = this.hostManager.approvalManager.listPendingApprovals(existing.id);

    const pendingReplacements = this.toolResults.listPendingReplacements(String(existing.durableId));
    // 当前回答中的插话已经成为用户条目。只在该回答仍运行时保留这些条目前的主气泡。
    const activeSteers = new Set<EntryId>();
    for (const input of live?.run?.inputs.slice(1) ?? []) {
      const submission = await this.harness.submission(input, context);
      const record = await submission?.status(context);
      if (record?.entry !== undefined) activeSteers.add(record.entry);
    }
    const messages = this.formatTranscriptToMessages(
      existing.id,
      entries.reverse(),
      live,
      usage,
      pendingApprovals,
      pendingReplacements,
      activeSteers,
    );
    // 排队中的输入尚无会话条目。只投影用户输入，不把后台写入或尚未处理的文字塞进模型历史。
    for (const item of inbox?.items ?? []) {
      if (item.mode === "write") continue;
      messages.push({
        id: submissionMessageId(item.id),
        session_id: existing.id,
        role: "user",
        content: contentText(item.content, "\n"),
        status: "queued",
        metadata: { whenBusy: item.mode },
        created_at: new Date().toISOString(),
        sources: [],
      });
    }
    return messages;
  }

  formatTranscriptToMessages(
    sessionId: string,
    entries: readonly EntryRecord[],
    live: any,
    _usage: any,
    pendingApprovals: HostApprovalRecord[] = [],
    pendingReplacements: readonly PendingReplacement[] = [],
    activeSteers: ReadonlySet<EntryId> = new Set(),
  ): FormattedMessage[] {
    const messages: FormattedMessage[] = [];
    let currentTurnReasoning: string[] = [];
    let currentTurnSpans: NonNullable<FormattedMessage["trace"]>["spans"] = [];
    let currentTurnSources: FormattedMessage["sources"] = [];
    let currentTurnTokens = { prompt: 0, completion: 0, total: 0 };
    // 本回合已落盘请求中「最新一条非空 text」：在途轮询/刷新时的主气泡回显，
    // 绝不用于落定消息的顶层 content（落定严格取最后一次无工具调用请求的 text）。
    let latestTurnText = "";
    const contextMessages = new Map<EntryId, Record<string, unknown>>();
    // 上下文替换（如整轮卸载的 ContextEdit 与尚未补交的待恢复替换）：
    // 替换从被替换条目生效（模型在下一次请求里就收到它），因此按目标条目回放，而不是等到记录条目才生效。
    const effectiveByEntry = effectiveReplacements(entries, pendingReplacements);
    const cloneContext = () => [...contextMessages.values()].map((message) => ({ ...message }));

    const toolCallSpanMap = new Map<string, NonNullable<FormattedMessage["trace"]>["spans"][number]>();

    // 重试期间每次失败尝试都会落一条 stopReason="error" 的助手条目；只把最后一次保留为一条失败消息。
    let pendingError: { entryId: number; message: string } | undefined;
    let lastAssistantEntryId: number | undefined;

    const flushAssistantTurn = (
      entryId: number,
      text: string,
      status: FormattedMessage["status"],
      metadata?: Record<string, unknown>,
      /** 在飞轮次没有 entry id，用稳定前缀避免与已落库的 `msg_<entryId>` 撞号。 */
      idPrefix = "msg_",
    ) => {
      const reasoningText = currentTurnReasoning.join("\n\n").trim() || null;
      const isInFlight = status === "streaming" || status === "pending_approval";
      const nowIso = new Date().toISOString();
      const spans = currentTurnSpans.map((s) =>
        !isInFlight && !s.ended_at ? { ...s, ended_at: nowIso } : s,
      );
      const sources = [...currentTurnSources];
      const hasDuration = spans.some((s) => typeof s.duration_ms === "number");
      const totalDurationMs = hasDuration
        ? spans.reduce((acc, s) => acc + (typeof s.duration_ms === "number" ? s.duration_ms : 0), 0)
        : null;
      const trace =
        spans.length > 0 || reasoningText || currentTurnTokens.total > 0
          ? {
              trace_id: `trace_${entryId}`,
              workflow_name: "pi-durable-agent",
              metadata: {},
              spans,
              summary: {
                duration_ms: totalDurationMs,
                reasoning: reasoningText,
                span_count: spans.length,
                tool_count: spans.filter((s) => s.type === "tool").length,
                model_count: spans.filter((s) => s.type === "generation").length || 1,
                error_count: spans.filter((s) => Boolean(s.error)).length,
                total_tokens: currentTurnTokens.total,
                prompt_tokens: currentTurnTokens.prompt,
                completion_tokens: currentTurnTokens.completion,
              },
            }
          : null;

      messages.push({
        id: `${idPrefix}${entryId}`,
        entry_id: entryId,
        session_id: sessionId,
        role: "assistant",
        content: text,
        status,
        ...(metadata ? { metadata } : {}),
        created_at: new Date().toISOString(),
        sources,
        trace,
      });

      currentTurnReasoning = [];
      currentTurnSpans = [];
      currentTurnSources = [];
      currentTurnTokens = { prompt: 0, completion: 0, total: 0 };
      latestTurnText = "";
      toolCallSpanMap.clear();
    };

    const flushPendingError = () => {
      if (pendingError === undefined) return;
      const { entryId, message } = pendingError;
      pendingError = undefined;
      flushAssistantTurn(entryId, message, "failed");
    };

    for (const entry of entries) {
      if (CompactionEntry.is(entry) && entry.head !== undefined) {
        // 保留旧 span 的输入快照，只从后续请求的输入中移除已压缩的原文。
        for (const id of contextMessages.keys()) {
          if (id >= entry.head) break;
          contextMessages.delete(id);
        }
      } else if (entry.kind === "pi.system") {
        const sysMsg = entry.model?.[0] as any;
        if (sysMsg) {
          const sections = sysMsg.sections ? Object.values(sysMsg.sections).filter(Boolean).join("\n\n") : "";
          const sysContent = typeof sysMsg.content === "string" ? sysMsg.content : "";
          const combined = [sysContent, sections].filter(Boolean).join("\n\n");
          if (combined) {
            contextMessages.set(entry.id, { role: "system", content: combined });
          }
        }
      } else if (entry.kind === "pi.user") {
        flushPendingError();
        // 插话或中止后再次提问，都在用户消息前结束上一张过程卡。
        if (currentTurnSpans.length > 0 || currentTurnReasoning.length > 0) {
          const steered = activeSteers.has(entry.id);
          flushAssistantTurn(
            lastAssistantEntryId ?? Number(entry.id),
            steered ? latestTurnText : "",
            steered ? "completed" : "interrupted",
            steered ? { before_steer: true } : undefined,
            "interrupted_",
          );
          lastAssistantEntryId = undefined;
        }
        const userMsg = entry.model?.[0] as any;
        const text =
          typeof userMsg?.content === "string"
            ? userMsg.content
            : Array.isArray(userMsg?.content)
              ? userMsg.content
                  .filter((b: any) => b.type === "text")
                  .map((b: any) => b.text)
                  .join("\n")
              : "";
        contextMessages.set(entry.id, { role: "user", content: text });
        messages.push({
          id: entryMessageId(entry.id),
          entry_id: Number(entry.id),
          session_id: sessionId,
          role: "user",
          content: text,
          status: "completed",
          created_at: new Date().toISOString(),
          sources: [],
          trace: null,
        });
      } else if (entry.kind === "pi.assistant") {
        const asst = entry.model?.[0] as any;
        if (!asst) continue;

        if (asst.stopReason === "error") {
          pendingError = {
            entryId: Number(entry.id),
            message: asst.errorMessage || "模型调用失败",
          };
          continue;
        }
        pendingError = undefined;
        lastAssistantEntryId = Number(entry.id);

        const blocks = Array.isArray(asst.content) ? asst.content : [];
        const { thinkingParts, textParts, toolCalls } = parseAssistantBlocks(
          blocks,
          `call_${entry.id}`,
        );
        currentTurnReasoning.push(...thinkingParts);
        const hasToolCalls = toolCalls.length > 0;

        let genUsage: TokenUsage | null = null;
        if (asst.usage) {
          genUsage = normalizeUsage(asst.usage.input, asst.usage.output, asst.usage.totalTokens);
          if (genUsage) {
            currentTurnTokens.prompt += genUsage.prompt_tokens;
            currentTurnTokens.completion += genUsage.completion_tokens;
            currentTurnTokens.total += genUsage.total_tokens;
          }
        }

        const startedMs = typeof asst.timestamp === "number" ? asst.timestamp : undefined;
        const durationMs = typeof asst.durationMs === "number" ? asst.durationMs : 0;
        const endedMs = startedMs !== undefined ? startedMs + durationMs : undefined;
        const genThinking = thinkingParts.join("\n\n").trim();
        const rawGenText = textParts.join("\n");
        const genText = rawGenText.trim();
        if (genText) latestTurnText = rawGenText;

        currentTurnSpans.push({
          id: `gen_${entry.id}`,
          type: "generation",
          name: asst.model || "llm",
          agent_id: "orchestrator",
          agent_name: "Orchestrator",
          agent_role: "orchestrator",
          started_at: startedMs !== undefined ? new Date(startedMs).toISOString() : new Date().toISOString(),
          ended_at: endedMs !== undefined ? new Date(endedMs).toISOString() : new Date().toISOString(),
          duration_ms: durationMs,
          reasoning: genThinking || null,
          usage: genUsage,
          data: {
            input: cloneContext(),
            output: buildGenerationSpanOutput(genThinking, genText, toolCalls, genUsage),
          },
        });

        contextMessages.set(entry.id, {
          role: "assistant",
          ...(genText ? { content: genText } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        });

        for (const tc of toolCalls) {
          const roleMeta = resolveToolAgentMeta(tc.name);
          const span: NonNullable<FormattedMessage["trace"]>["spans"][number] = {
            id: tc.id,
            type: "tool",
            name: tc.name,
            agent_id: roleMeta.agent_id,
            agent_name: roleMeta.agent_name,
            agent_role: roleMeta.agent_role,
            started_at: endedMs !== undefined ? new Date(endedMs).toISOString() : undefined,
            data: {
              input: tc.arguments,
            } as Record<string, unknown>,
          };
          currentTurnSpans.push(span);
          toolCallSpanMap.set(tc.id, span);
        }

        if (!hasToolCalls) {
          const stopStatus =
            asst.stopReason === "aborted"
              ? "interrupted"
              : "completed";
          flushAssistantTurn(Number(entry.id), genText, stopStatus);
        }
      } else if (entry.kind === "pi.tool-result") {
        const toolMsg = entry.model?.[0] as any;
        if (!toolMsg) continue;
        const outText = Array.isArray(toolMsg.content)
          ? toolMsg.content
              .filter((b: any) => b.type === "text")
              .map((b: any) => b.text)
              .join("\n")
          : "";
        const effective = effectiveByEntry.get(Number(entry.id));
        const effectiveText = effective ? effective.text : outText;
        const effectiveDetails = effective?.details ?? toolMsg.details;
        contextMessages.set(entry.id, {
          role: "tool",
          tool_call_id: toolMsg.toolCallId,
          name: toolMsg.toolName,
          content: effectiveText,
        });
        const span = toolCallSpanMap.get(toolMsg.toolCallId);
        if (span && span.data) {
          span.data.output = effectiveText;
          if (effectiveText !== outText) span.data.original_output = outText;
          span.data.details = effectiveDetails;
          // 落盘了 pi.tool-result 说明该工具已执行完毕；之前没填 ended_at，
          // 前端按 `!span.ended_at && !span.error` 判定，导致所有历史成功工具永远显示「执行中」。
          span.ended_at =
            typeof toolMsg.timestamp === "number"
              ? new Date(toolMsg.timestamp).toISOString()
              : new Date().toISOString();
          if (typeof toolMsg.durationMs === "number") {
            span.duration_ms = toolMsg.durationMs;
          }
          if (toolMsg.details) {
            const maybeSources = (effectiveDetails as any)?.sources;
            if (Array.isArray(maybeSources)) {
              currentTurnSources.push(...maybeSources);
            }
            const maybeUsage = (effectiveDetails as any)?.usage;
            if (maybeUsage && typeof maybeUsage === "object") {
              const usage = normalizeUsage(
                maybeUsage.prompt_tokens,
                maybeUsage.completion_tokens,
                maybeUsage.total_tokens,
              );
              if (usage) {
                span.usage = usage;
                currentTurnTokens.prompt += usage.prompt_tokens;
                currentTurnTokens.completion += usage.completion_tokens;
                currentTurnTokens.total += usage.total_tokens;
              }
            }
          }
          if (toolMsg.isError) {
            span.error = outText || "Tool execution failed";
          }
        }
      }
    }

    // If a run is currently active in `pi.live`, append the in-flight streaming assistant message
    if (live?.run || live?.generation || (Array.isArray(live?.tools) && live.tools.length > 0)) {
      const inFlightId = Number(live?.run?.inputs?.[live.run.inputs.length - 1]) || 0;
      const partialMsg = live?.generation?.message;
      const blocks = Array.isArray(partialMsg?.content) ? partialMsg.content : [];
      const { thinkingParts: liveThinkingParts, textParts, toolCalls: liveToolCalls } =
        parseAssistantBlocks(blocks, `call_live_${inFlightId}`);
      const rawLiveText = textParts.join("\n");
      currentTurnReasoning.push(...liveThinkingParts);
      const hasRunningTools =
        Array.isArray(live?.tools) && live.tools.some((t: any) => t.status !== "done");
      if (live?.generation || (live?.run && !hasRunningTools)) {
        const liveUsage = normalizeUsage(
          partialMsg?.usage?.input,
          partialMsg?.usage?.output,
          partialMsg?.usage?.totalTokens,
        );
        if (liveUsage) {
          currentTurnTokens.prompt += liveUsage.prompt_tokens;
          currentTurnTokens.completion += liveUsage.completion_tokens;
          currentTurnTokens.total += liveUsage.total_tokens;
        }
        const liveThought = liveThinkingParts.join("\n\n").trim();
        const liveText = rawLiveText.trim();
        currentTurnSpans.push({
          id: `gen_live_${inFlightId}_${live?.generation?.attempt ?? 1}`,
          type: "generation",
          name: partialMsg?.model || this.db.getEffectiveSettings().llm_model || "llm",
          agent_id: "orchestrator",
          agent_name: "Orchestrator",
          agent_role: "orchestrator",
          started_at:
            typeof partialMsg?.timestamp === "number"
              ? new Date(partialMsg.timestamp).toISOString()
              : new Date().toISOString(),
          ended_at: undefined,
          reasoning: liveThought || null,
          usage: liveUsage,
          data: {
            input: cloneContext(),
            output: buildGenerationSpanOutput(liveThought, liveText, liveToolCalls, liveUsage),
          },
        });
      }
      if (Array.isArray(live?.tools)) {
        for (const t of live.tools) {
          const existingSpan = toolCallSpanMap.get(t.callId);
          if (existingSpan) {
            if (existingSpan.data) {
              if (t.output !== undefined && existingSpan.data.output === undefined) {
                existingSpan.data.output = t.output;
              }
              if (t.details !== undefined && existingSpan.data.details === undefined) {
                existingSpan.data.details = t.details;
              }
            }
            if (t.status === "done" && !existingSpan.ended_at) {
              existingSpan.ended_at = new Date().toISOString();
            }
          } else {
            const roleMeta = resolveToolAgentMeta(t.name);
            currentTurnSpans.push({
              id: t.callId,
              type: "tool",
              name: t.name,
              agent_id: roleMeta.agent_id,
              agent_name: roleMeta.agent_name,
              agent_role: roleMeta.agent_role,
              ended_at: t.status === "done" ? new Date().toISOString() : undefined,
              data: {
                input: t.args,
                output: t.output,
                details: t.details,
              },
            });
          }
        }
      }
      // 审批挂起时把 approval 写进消息，刷新或重新进入会话后才能恢复审批卡片，
      // 否则页面只剩「思考与响应中」，用户无从批准，只能等到 5 分钟审批超时。
      // 注意：只有仍处于 pending 的审批才算数；用户点过允许后 SSH 仍在跑的窗口期不能再当成待审批返回。
      // 同一轮可能并发挂起多个工具审批，全部放进 pending_approvals 一并返回，避免审批卡片逐个延迟蹦出。
      const liveApprovalTools = Array.isArray(live?.tools)
        ? live.tools.filter((t: any) => {
            const approvalId = t?.details?.approval_id;
            if (!approvalId || t?.status === "done") return false;
            if (t?.details?.status && t.details.status !== "pending_approval") return false;
            const record = this.hostManager.approvalManager.getApproval(String(approvalId));
            return record?.status === "pending";
          })
        : [];
      const liveApprovals = liveApprovalTools.map((t: any) => ({
        ...(t.details as Record<string, unknown>),
        tool_call_id: t.callId,
      }));
      const mergedApprovals: Array<Record<string, unknown>> = [...liveApprovals];
      for (const record of pendingApprovals) {
        if (mergedApprovals.some((a) => a.approval_id === record.id)) continue;
        mergedApprovals.push({
          approval_id: record.id,
          tool_call_id: record.tool_call_id,
          host_id: record.host_id,
          host_name: record.host_name,
          command: record.command,
          risk_tier: record.risk_tier,
          action_signature: record.action_signature ?? null,
          status: "pending_approval",
        });
      }
      const firstApproval = mergedApprovals[0];
      flushAssistantTurn(
        inFlightId,
        // 在途主气泡回显：在飞请求已吐出非空 text 则取在飞原文，
        // 否则（正在思考或执行工具）回退取本回合最近一条已落盘的非空请求原文。
        rawLiveText.trim() ? rawLiveText : latestTurnText,
        firstApproval ? "pending_approval" : "streaming",
        firstApproval ? { ...firstApproval, pending_approvals: mergedApprovals } : undefined,
        "inflight_",
      );
    } else if (pendingApprovals.length > 0) {
      // 会话已无在飞轮次，但根会话仍存在 pending 审批（例如子会话挂起后父轮次短暂空闲）：
      // 追加一条挂起态助手消息，保证刷新/轮询仍能恢复审批卡片。
      flushPendingError();
      const mapped: Array<Record<string, unknown>> = pendingApprovals.map((record) => ({
        approval_id: record.id,
        tool_call_id: record.tool_call_id,
        host_id: record.host_id,
        host_name: record.host_name,
        command: record.command,
        risk_tier: record.risk_tier,
        action_signature: record.action_signature ?? null,
        status: "pending_approval",
      }));
      flushAssistantTurn(
        0,
        "",
        "pending_approval",
        { ...mapped[0], pending_approvals: mapped },
        "pending_",
      );
    } else {
      // 重试仍在进行时不要提前宣告失败；只有这一轮彻底结束才落失败消息。
      flushPendingError();
      // 工具循环中途被中止（interrupted）：不存在无工具调用的收尾回复，
      // 顶层 content 必须保持为空，前序带工具调用请求的中途文本仅留在 trace.spans 分段中。
      if (currentTurnSpans.length > 0) {
        flushAssistantTurn(
          lastAssistantEntryId ?? 0,
          "",
          "interrupted",
          undefined,
          "interrupted_",
        );
      }
    }

    return messages;
  }

  async close(context: Context = BACKGROUND_CONTEXT): Promise<void> {
    clearInterval(this.gcTimer);
    await this.qqBot.stop();
    this.qqBot.dispose();
    await this.harness.close(context);
    this.db.close();
  }
}
