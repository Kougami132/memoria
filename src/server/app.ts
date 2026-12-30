import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { CompactionEntry, CompactionTask, type SnapshotEvent, type TaskId } from "@earendil-works/pi-durable";
import { closeSync, createReadStream, existsSync, openSync, readSync, statSync } from "node:fs";
import { Readable } from "node:stream";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import type {
  ConversationScope,
  FetchedModelInfo,
  HostAuditLogItem,
  HostChannelKey,
  HostSecurityMode,
  HostSecurityProfile,
  McpCredentialCreateInput,
  McpCredentialCreateResponse,
  McpCredentialScopeMode,
  McpCredentialUpdateInput,
  ModelProviderConfig,
  OperationRiskTier,
  ThinkingLevel,
} from "../../shared/types.ts";
import { normalizeOperationRiskTier } from "../../shared/types.ts";
import { inferChatModelSpec, recommendModelRole } from "../agent/model-specs.ts";
import { resolveEmbeddingEndpoint } from "../rag/embedder.ts";
import { maskSecret, type AppDatabase } from "../db/database.ts";
import { createLogger, resolveLogPath } from "../logging.ts";
import type { MemoriaAgentRuntime } from "../agent/runtime.ts";
import {
  generateMcpToken,
  handleMcpRequest,
  pruneCredentialHostIds,
} from "../mcp/host-channel.ts";
import { browseLocalPath, normalizeWebdavPath, WebDAVVaultConnector } from "../vault/syncer.ts";

const LOG_TAIL_BUFFER_BYTES = 512 * 1024;

/** 摘要是模型输入，不能作为普通用户消息或原始错误下发。 */
function clientSnapshot(
  snapshot: SnapshotEvent,
  pendingReplacements: ReadonlyArray<{
    entryId: number;
    callId?: string | null;
    toolName?: string | null;
    text: string;
    details?: unknown;
  }> = [],
) {
  const entries: any[] = snapshot.entries.filter((entry) => !CompactionEntry.is(entry));
  if (pendingReplacements.length > 0) {
    // 尚未补交的上下文替换：作为替换记录接在目标条目之后，使 Web 轨迹与实际发给模型的预览一致。
    const byEntryId = new Map<number, any[]>();
    for (const pending of pendingReplacements) {
      const entryId = Number(pending.entryId);
      if (!entries.some((entry) => Number(entry.id) === entryId)) continue;
      const list = byEntryId.get(entryId) ?? [];
      list.push({
        id: `pending_replacement_${entryId}`,
        kind: "memoria.offload",
        edits: [
          {
            target: entryId,
            action: "replace",
            messages: [
              {
                role: "toolResult",
                toolCallId: pending.callId ?? "",
                toolName: pending.toolName ?? "",
                content: [{ type: "text", text: pending.text }],
                ...(pending.details === undefined ? {} : { details: pending.details }),
                isError: false,
                timestamp: 0,
              },
            ],
          },
        ],
        data: {
          items: [
            {
              entryId,
              callId: pending.callId ?? null,
              toolName: pending.toolName ?? null,
              action: "replace",
              chars: pending.text.length,
            },
          ],
        },
      });
      byEntryId.set(entryId, list);
    }
    const ordered: any[] = [];
    for (const entry of entries) {
      ordered.push(entry);
      const extra = byEntryId.get(Number(entry.id));
      if (extra) ordered.push(...extra);
    }
    entries.length = 0;
    entries.push(...ordered);
  }
  return {
    ...snapshot,
    entries,
    compactions: snapshot.compactions.map(({ retry: _retry, ...status }) => status),
  };
}

// 组件名可能自带连字符（如 memoria.vault-syncer），因此分隔符前后必须带空白，
// 否则 `-` 会把组件名截断。
const LOG_LINE_RE =
  /^(\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s+(INFO|WARNING|WARN|ERROR|DEBUG|CRITICAL)\s+(.*?)\s+(?:—|-)\s*(.*)$/;

export function resolveLogFilePath(): string {
  return resolveLogPath();
}

/** 只读文件尾部若干字节，避免把大日志整个读进内存。 */
function readTail(filePath: string, maxBytes = LOG_TAIL_BUFFER_BYTES): string {
  const size = statSync(filePath).size;
  const readSize = Math.min(size, maxBytes);
  const buffer = Buffer.alloc(readSize);
  const fd = openSync(filePath, "r");
  try {
    readSync(fd, buffer, 0, readSize, size - readSize);
  } finally {
    closeSync(fd);
  }
  return buffer.toString("utf8");
}

export function parseSystemLogLines(rawText: string) {
  const items: Array<{ timestamp: string; level: string; component: string; message: string; raw: string }> = [];
  let current: (typeof items)[number] | undefined;
  // 文件末尾的换行不是续行，否则会被并进最后一条记录的消息里。
  for (const line of rawText.replace(/\r?\n+$/, "").split(/\r?\n/)) {
    const m = LOG_LINE_RE.exec(line);
    if (m) {
      if (current) items.push(current);
      const [, ts, lvl, comp, msg] = m;
      current = {
        timestamp: ts,
        level: lvl === "WARNING" ? "WARN" : lvl,
        component: comp.trim(),
        message: msg.trim(),
        raw: line,
      };
    } else if (current) {
      // 多行堆栈/续行归并到上一条
      current.message += `\n${line}`;
      current.raw += `\n${line}`;
    } else if (line.trim()) {
      items.push({ timestamp: "", level: "INFO", component: "", message: line, raw: line });
    }
  }
  if (current) items.push(current);
  return items;
}

type McpCredentialInputParseResult =
  | { ok: true; name: string; scopeMode: McpCredentialScopeMode; hostIds: string[] }
  | { ok: false; detail: string };

/** 外部接入凭证入参校验：创建与更新共用同一套分支与错误文案。 */
function parseMcpCredentialInput(
  db: AppDatabase,
  body: unknown,
  defaults: { name: string | null; scopeMode: McpCredentialScopeMode; hostIds: string[] },
): McpCredentialInputParseResult {
  if (!body || typeof body !== "object") {
    return { ok: false, detail: "请求体必须是 JSON 对象" };
  }
  const input = body as Partial<McpCredentialCreateInput> & Partial<McpCredentialUpdateInput>;

  let name = defaults.name;
  if (name === null || input.name !== undefined) {
    const trimmed = typeof input.name === "string" ? input.name.trim() : "";
    if (!trimmed) return { ok: false, detail: "凭证名称不能为空" };
    name = trimmed;
  }

  const scopeMode: McpCredentialScopeMode = input.scope_mode ?? defaults.scopeMode;
  if (scopeMode !== "subset" && scopeMode !== "all") {
    return { ok: false, detail: "scope_mode 仅支持 subset 或 all" };
  }

  let hostIds = defaults.hostIds;
  if (input.host_ids !== undefined) {
    if (!Array.isArray(input.host_ids)) {
      return { ok: false, detail: "host_ids 必须是受控主机 ID 数组" };
    }
    hostIds = pruneCredentialHostIds(db, Array.from(new Set(input.host_ids.map(String))));
  }

  if (scopeMode === "subset" && hostIds.length === 0) {
    return { ok: false, detail: "指定受控主机子集（subset）模式至少需要绑定 1 台真实存在的受控主机" };
  }

  return { ok: true, name: name ?? "", scopeMode, hostIds: scopeMode === "all" ? [] : hostIds };
}

export function createApp(runtime: MemoriaAgentRuntime): Hono {
  const app = new Hono();
  const { db, modelsManager, pipeline, vaultManager, hostManager, qqBot } = runtime;
  const log = createLogger("memoria.server.app");

  app.use("*", cors());

  // 未捕获的路由异常默认只会变成一个空的 500 响应，现场线索全部丢失。
  // 只把详情写进日志：把内部错误消息回显给调用方等于把堆栈线索送出去。
  app.onError((err, c) => {
    const message = err instanceof Error ? err.message : String(err);
    log.error(`${c.req.method} ${c.req.path} 未捕获异常: ${message}`);
    return c.json({ detail: "Internal Server Error" }, 500);
  });

  // ------------------------------------------------------------------
  // Health
  // ------------------------------------------------------------------
  app.get("/api/health", (c) => {
    return c.json({
      status: "ok",
      runtime: "pi-durable",
      version: "2.0.0",
    });
  });

  // ------------------------------------------------------------------
  // Settings & Multi-Model Providers
  // ------------------------------------------------------------------
  app.get("/api/settings", (c) => {
    const eff = db.getEffectiveSettings();
    return c.json({
      ...eff,
      embedding_api_key: maskSecret(eff.embedding_api_key),
      openai_api_key: maskSecret(eff.openai_api_key),
      web_search_api_key: maskSecret(eff.web_search_api_key),
    });
  });

  const handleUpdateSettings = async (c: any) => {
    const body = await c.req.json().catch(() => ({}));
    const rawSettings = db.getAllRawSettings();

    if (typeof body.embedding_base_url === "string" && body.embedding_base_url.trim()) {
      db.setSetting("embedding_base_url", body.embedding_base_url.trim());
    }
    if (typeof body.openai_base_url === "string" && body.openai_base_url.trim()) {
      db.setSetting("openai_base_url", body.openai_base_url.trim());
      if (!body.embedding_base_url) {
        db.setSetting("embedding_base_url", body.openai_base_url.trim());
      }
    }
    const rawEmbedKey = body.embedding_api_key;
    if (typeof rawEmbedKey === "string" && !rawEmbedKey.includes("****") && rawEmbedKey !== "******") {
      db.setSetting("embedding_api_key", rawEmbedKey.trim());
    }
    const rawKey = body.api_key ?? body.openai_api_key;
    if (typeof rawKey === "string" && !rawKey.includes("****") && rawKey !== "******") {
      db.setSetting("openai_api_key", rawKey.trim());
      if (rawEmbedKey === undefined) {
        db.setSetting("embedding_api_key", rawKey.trim());
      }
    }
    if (typeof body.embedding_model === "string" && body.embedding_model.trim()) {
      db.setSetting("embedding_model", body.embedding_model.trim());
    }
    if (typeof body.llm_model === "string" && body.llm_model.trim()) {
      db.setSetting("llm_model", body.llm_model.trim());
    }
    if (typeof body.default_provider === "string" && body.default_provider.trim()) {
      db.setSetting("default_provider", body.default_provider.trim());
    }
    if (typeof body.embedding_provider === "string" && body.embedding_provider.trim()) {
      db.setSetting("embedding_provider", body.embedding_provider.trim());
    }
    if (typeof body.default_thinking_level === "string" && body.default_thinking_level.trim()) {
      db.setSetting("default_thinking_level", body.default_thinking_level.trim());
    }
    if (typeof body.system_prompt === "string") {
      db.setSetting("system_prompt", body.system_prompt);
    }
    if (body.top_k !== undefined) {
      db.setSetting("top_k", String(body.top_k));
    }
    if (body.min_score !== undefined) {
      db.setSetting("min_score", String(body.min_score));
    }
    if (body.chunk_size !== undefined) {
      db.setSetting("chunk_size", String(body.chunk_size));
    }
    if (body.chunk_overlap !== undefined) {
      db.setSetting("chunk_overlap", String(body.chunk_overlap));
    }
    if (body.vault_sync_interval_minutes !== undefined) {
      const mins = Math.max(1, Number(body.vault_sync_interval_minutes) || 15);
      db.setSetting("vault_sync_interval_minutes", String(mins));
      vaultManager.setPollingInterval(mins);
    }
    if (Array.isArray(body.host_dangerous_patterns)) {
      db.setSetting("host_dangerous_patterns", JSON.stringify(body.host_dangerous_patterns));
    } else if (typeof body.host_dangerous_patterns === "string") {
      db.setSetting("host_dangerous_patterns", body.host_dangerous_patterns);
    }
    if (body.enable_web_search !== undefined) {
      db.setSetting("enable_web_search", String(Boolean(body.enable_web_search)));
    }
    if (typeof body.web_search_provider === "string") {
      db.setSetting("web_search_provider", body.web_search_provider);
    }
    if (
      typeof body.web_search_api_key === "string" &&
      !body.web_search_api_key.includes("****") &&
      body.web_search_api_key !== "******"
    ) {
      db.setSetting("web_search_api_key", body.web_search_api_key);
    } else if (rawSettings.web_search_api_key && body.web_search_api_key === undefined) {
      // preserve existing
    }
    if (typeof body.web_search_endpoint === "string") {
      db.setSetting("web_search_endpoint", body.web_search_endpoint);
    }

    modelsManager.reloadFromDb();

    // 手动输入标识时，按所在指派卡片的角色将新模型补录进对应渠道，保证目录与全局指派自洽；
    // 未显式指定模型标识（如切换到暂无 chat 模型的新渠道）时不得把旧渠道模型误补录进新渠道。
    const assigned = db.getEffectiveSettings();
    const chatModelInput = typeof body.llm_model === "string" ? body.llm_model.trim() : "";
    const embedModelInput =
      typeof body.embedding_model === "string" ? body.embedding_model.trim() : "";
    let modelsRegistered = false;
    if (chatModelInput) {
      modelsRegistered =
        modelsManager.ensureModelRegistered(assigned.default_provider, chatModelInput, "chat") ||
        modelsRegistered;
    }
    if (embedModelInput) {
      modelsRegistered =
        modelsManager.ensureModelRegistered(
          assigned.embedding_provider,
          embedModelInput,
          "embedding",
        ) || modelsRegistered;
    }
    if (modelsRegistered) modelsManager.reloadFromDb();

    const eff = db.getEffectiveSettings();
    return c.json({
      ...eff,
      openai_api_key: maskSecret(eff.openai_api_key),
      web_search_api_key: maskSecret(eff.web_search_api_key),
    });
  };

  app.put("/api/settings", handleUpdateSettings);
  app.patch("/api/settings", handleUpdateSettings);

  app.get("/api/providers", (c) => {
    return c.json(db.listProviders(false));
  });

  app.post("/api/providers", async (c) => {
    const body = (await c.req.json()) as Partial<ModelProviderConfig>;
    if (!body.name || !body.baseUrl) {
      return c.json({ detail: "name and baseUrl are required" }, 400);
    }
    const created = db.upsertProvider({
      id: body.id,
      name: body.name,
      protocol: body.protocol ?? "openai-completions",
      baseUrl: body.baseUrl,
      apiKey: body.apiKey,
      enabled: body.enabled ?? true,
      models: body.models ?? [],
    });
    modelsManager.reloadFromDb();
    return c.json(created, 201);
  });

  app.put("/api/providers/:id", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json()) as Partial<ModelProviderConfig>;
    const existing = db.getProvider(id, true);
    if (!existing && !body.name) {
      return c.json({ detail: "Provider not found" }, 404);
    }
    const updated = db.upsertProvider({
      id,
      name: body.name ?? existing!.name,
      protocol: body.protocol ?? existing?.protocol,
      baseUrl: body.baseUrl ?? existing!.baseUrl,
      apiKey: body.apiKey,
      enabled: body.enabled,
      models: body.models,
    });
    modelsManager.reloadFromDb();
    return c.json(updated);
  });

  app.delete("/api/providers/:id", (c) => {
    const id = c.req.param("id");
    if (id === "default") {
      return c.json({ detail: "Cannot delete default provider" }, 400);
    }
    db.deleteProvider(id);
    modelsManager.reloadFromDb();
    return c.body(null, 204);
  });

  app.get("/api/models/available", (c) => {
    return c.json(modelsManager.listAvailableModelOptions());
  });

  app.post("/api/settings/fetch-models", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const eff = db.getEffectiveSettings();

    let baseUrl = (
      body.baseUrl ||
      body.embedding_base_url ||
      body.openai_base_url ||
      eff.embedding_base_url
    ).replace(/\/+$/, "");

    let rawKey = body.apiKey || body.api_key || body.embedding_api_key;
    if (typeof rawKey === "string" && (rawKey.includes("****") || rawKey === "******" || !rawKey.trim())) {
      rawKey = undefined;
    }

    // If providerId is passed and no unmasked key provided, fetch secret key from DB
    if (body.providerId) {
      const match = db.getProvider(body.providerId, true);
      if (match) {
        if (!baseUrl || baseUrl === eff.embedding_base_url) {
          baseUrl = match.baseUrl.replace(/\/+$/, "");
        }
        if (!rawKey && match.apiKey) {
          rawKey = match.apiKey;
        }
      }
    }

    if (!rawKey) {
      rawKey = eff.embedding_api_key;
    }

    if (!baseUrl.endsWith("/v1") && !baseUrl.includes("anthropic") && !baseUrl.includes("googleapis")) {
      baseUrl += "/v1";
    }

    try {
      const resp = await fetch(`${baseUrl}/models`, {
        headers: rawKey ? { Authorization: `Bearer ${rawKey}` } : {},
        signal: AbortSignal.timeout(10000),
      });
      if (!resp.ok) {
        const errorText = await resp.text().catch(() => "");
        return c.json({ detail: `HTTP ${resp.status}: ${errorText}` }, 502);
      }
      const data = (await resp.json()) as { data?: Array<{ id: string }> };
      const models = Array.isArray(data?.data) ? data.data.map((m) => m.id) : [];
      const modelInfos: FetchedModelInfo[] = models.map((id) => {
        const role = recommendModelRole(id);
        if (role === "embedding") return { id, role };
        const spec = inferChatModelSpec(id);
        return {
          id,
          role,
          contextWindow: spec.contextWindow,
          maxTokens: spec.maxTokens,
          reasoning: spec.reasoning,
        };
      });
      return c.json({ models, modelInfos });
    } catch (err: any) {
      return c.json({ detail: err?.message || "Failed to fetch models" }, 502);
    }
  });

  app.post("/api/settings/test-chat", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const eff = db.getEffectiveSettings();
    const providerId = body.providerId || body.provider || eff.default_provider || "default";
    const model = body.modelId || body.model || body.llm_model || eff.llm_model || "deepseek-v4-flash";

    const providers = db.listProviders(true);
    const targetProvider = db.getProvider(providerId, true) || providers[0];

    const start = Date.now();
    if (!targetProvider) {
      return c.json({ ok: false, detail: "未找到对应的服务商渠道" }, 404);
    }

    let baseUrl = (body.baseUrl || targetProvider.baseUrl).replace(/\/+$/, "");
    let apiKey = body.apiKey || targetProvider.apiKey;

    try {
      if (targetProvider.protocol === "anthropic-messages") {
        const resp = await fetch(`${baseUrl}/v1/messages`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model,
            max_tokens: 10,
            messages: [{ role: "user", content: "Hi" }],
          }),
          signal: AbortSignal.timeout(15000),
        });
        if (!resp.ok) {
          return c.json({ ok: false, detail: `Anthropic HTTP ${resp.status}: ${await resp.text().catch(() => "")}` }, 400);
        }
      } else {
        // OpenAI Completions compatible
        let endpoint = baseUrl;
        if (!endpoint.endsWith("/v1") && !endpoint.includes("/v1/")) {
          endpoint += "/v1";
        }
        const resp = await fetch(`${endpoint}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
          },
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: "Hi" }],
            max_tokens: 5,
          }),
          signal: AbortSignal.timeout(15000),
        });
        if (!resp.ok) {
          return c.json({ ok: false, detail: `HTTP ${resp.status}: ${await resp.text().catch(() => "")}` }, 400);
        }
      }
      return c.json({ ok: true, elapsed_ms: Math.max(1, Date.now() - start), model });
    } catch (err: any) {
      return c.json({ ok: false, detail: err?.message || String(err) }, 502);
    }
  });

  const handleTestEmbedding = async (c: any) => {
    const body = await c.req.json().catch(() => ({}));
    const unmasked = (value: unknown): string | undefined => {
      if (typeof value !== "string") return undefined;
      const trimmed = value.trim();
      if (!trimmed || trimmed.includes("****") || trimmed === "******") return undefined;
      return trimmed;
    };
    const endpoint = resolveEmbeddingEndpoint(db, {
      providerId: unmasked(body.embedding_provider),
      baseUrl:
        unmasked(body.embedding_base_url) ||
        unmasked(body.openai_base_url) ||
        unmasked(body.baseUrl),
      apiKey: unmasked(body.embedding_api_key) ?? unmasked(body.api_key),
      model: unmasked(body.embedding_model),
    });
    const model = endpoint.model;

    const start = Date.now();
    try {
      const resp = await fetch(`${endpoint.baseUrl}/embeddings`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(endpoint.apiKey ? { Authorization: `Bearer ${endpoint.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model,
          input: ["test"],
        }),
        signal: AbortSignal.timeout(10000),
      });
      if (!resp.ok) {
        return c.json({ ok: false, detail: `HTTP ${resp.status}: ${await resp.text().catch(() => "")}` }, 400);
      }
      const data = (await resp.json()) as { data?: Array<{ embedding: number[] }> };
      const dims = data?.data?.[0]?.embedding?.length || 1536;
      return c.json({ ok: true, dimensions: dims, elapsed_ms: Date.now() - start });
    } catch (e: any) {
      return c.json({ ok: false, detail: e.message || String(e) }, 502);
    }
  };
  app.post("/api/settings/test-embedding", handleTestEmbedding);
  app.post("/api/settings/test-embed", handleTestEmbedding);

  app.get("/api/settings/qq", (c) => {
    const qq = db.getQQSettings();
    return c.json({
      ...qq,
      client_secret: maskSecret(qq.client_secret),
    });
  });

  app.put("/api/settings/qq", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    for (const [k, v] of Object.entries(body)) {
      if (k === "client_secret" && (String(v).includes("****") || v === "******")) {
        continue;
      }
      if (Array.isArray(v)) {
        db.setSetting(`qq_${k}`, JSON.stringify(v));
      } else if (v !== undefined) {
        db.setSetting(`qq_${k}`, String(v));
      }
    }
    await qqBot.reload();
    const qq = db.getQQSettings();
    return c.json({
      ...qq,
      client_secret: maskSecret(qq.client_secret),
    });
  });

  app.get("/api/settings/qq/status", (c) => {
    return c.json({
      status: qqBot.status,
      last_error: qqBot.lastError,
    });
  });

  // ------------------------------------------------------------------
  // Unified Conversations API (/api/conversations & /api/agent-sessions)
  // ------------------------------------------------------------------
  const listConversationsHandler = async (c: any) => {
    const list = await Promise.all(db.listConversations().map((item) => runtime.withContextUsage(item, false)));
    return c.json(list);
  };
  app.get("/api/conversations", listConversationsHandler);
  app.get("/api/agent-sessions", listConversationsHandler);

  app.post("/api/conversations", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const { summary } = await runtime.createConversation({
      title: body.title,
      channel: body.channel ?? "web",
      modelProvider: body.modelProvider,
      modelId: body.modelId,
      thinkingLevel: body.thinkingLevel,
      scope: body.scope,
    });
    return c.json(await runtime.withContextUsage(summary), 201);
  });

  const getConversationHandler = async (c: any) => {
    const id = c.req.param("id");
    const conv = db.getConversation(id);
    if (!conv) return c.json({ detail: "Conversation not found" }, 404);
    return c.json(await runtime.withContextUsage(conv));
  };
  app.get("/api/conversations/:id", getConversationHandler);
  app.get("/api/agent-sessions/:id", getConversationHandler);

  const patchConversationHandler = async (c: any) => {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const updated = await runtime.configureConversation(id, {
      title: body.title,
      modelProvider: body.modelProvider,
      modelId: body.modelId,
      thinkingLevel: body.thinkingLevel as ThinkingLevel | undefined,
      scope: body.scope as Partial<ConversationScope> | undefined,
    });
    if (!updated) return c.json({ detail: "Conversation not found" }, 404);
    return c.json(await runtime.withContextUsage(updated));
  };
  app.patch("/api/conversations/:id", patchConversationHandler);
  app.patch("/api/agent-sessions/:id", patchConversationHandler);

  const deleteConversationHandler = async (c: any) => {
    const id = c.req.param("id");
    const existing = db.getConversation(id);
    if (!existing) return c.json({ detail: "Conversation not found" }, 404);
    await runtime.deleteConversation(id);
    return c.body(null, 204);
  };
  app.delete("/api/conversations/:id", deleteConversationHandler);
  app.delete("/api/agent-sessions/:id", deleteConversationHandler);

  const getMessagesHandler = async (c: any) => {
    const id = c.req.param("id");
    const msgs = await runtime.getConversationMessages(id);
    if (!msgs) return c.json({ detail: "Conversation not found" }, 404);
    return c.json(msgs);
  };
  app.get("/api/conversations/:id/messages", getMessagesHandler);
  app.get("/api/agent-sessions/:id/messages", getMessagesHandler);

  // Submit user prompt (supports steer, followUp, and optional wait)
  app.post("/api/conversations/:id/submit", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const content = String(body.content ?? body.message ?? "").trim();
    if (!content) {
      return c.json({ detail: "content is required" }, 400);
    }
    const { summary, submission } = await runtime.submitMessage({
      conversationId: id === "new" ? undefined : id,
      content,
      whenBusy: body.whenBusy ?? "followUp",
      requestId: body.requestId,
      modelProvider: body.modelProvider,
      modelId: body.modelId,
      thinkingLevel: body.thinkingLevel,
      scope: body.scope,
      activateKbIds: Array.isArray(body.activateKbIds) ? body.activateKbIds.map(String) : undefined,
      activateHostIds: Array.isArray(body.activateHostIds)
        ? body.activateHostIds.map(String)
        : undefined,
    });

    if (body.wait) {
      const settled = await submission.wait(BACKGROUND_CONTEXT);
      const messages = await runtime.getConversationMessages(summary.id);
      return c.json({
        conversation: await runtime.withContextUsage(summary),
        submissionId: Number(submission.id),
        status: settled.status,
        messages: messages ?? [],
      });
    }

    return c.json({
      conversation: await runtime.withContextUsage(summary),
      submissionId: Number(submission.id),
      status: "admitted",
    });
  });

  // Native pi-durable watchEvents SSE endpoint (snapshot + live deltas + late-join)
  app.get("/api/conversations/:id/events", async (c) => {
    const id = c.req.param("id");
    const watched = await runtime.watchConversationEvents(id);
    if (!watched) {
      return c.json({ detail: "Conversation not found" }, 404);
    }

    return streamSSE(c, async (stream) => {
      const { summary, stream: eventStream } = watched;
      const snap = eventStream.snapshot;
      const snapshotToolCallIds = new Set<string>(
        Array.isArray(snap?.tools) ? snap.tools.map((t: any) => String(t?.callId ?? "")) : [],
      );

      // 兼容 web/src/api.ts 的 `tool_execution_update` 事件结构：
      // details.approval_id + toolCallId 会驱动前端弹出审批卡片。
      const writeApprovalEvent = async (record: {
        id: string;
        tool_call_id: string;
        tool_name: string;
        host_id: string;
        host_name: string;
        command: string;
        risk_tier: string;
        action_signature?: string | null;
      }) => {
        await stream.writeSSE({
          event: "tool_execution_update",
          data: JSON.stringify({
            type: "tool_execution_update",
            toolCallId: record.tool_call_id,
            toolName: record.tool_name,
            details: {
              approval_id: record.id,
              tool_call_id: record.tool_call_id,
              host_id: record.host_id,
              host_name: record.host_name,
              command: record.command,
              risk_tier: record.risk_tier,
              action_signature: record.action_signature ?? null,
              status: "pending_approval",
            },
          }),
        });
      };

      // 1. 首帧和事件积压后的替换快照共用同一个客户端协议。
      const writeSnapshot = async (snapshot: SnapshotEvent) => stream.writeSSE({
        event: "snapshot",
        data: JSON.stringify({
          type: "snapshot",
          conversation: await runtime.withContextUsage(summary, false),
          snapshot: clientSnapshot(
            snapshot,
            runtime.toolResults.listPendingReplacements(String(summary.durableId)),
          ),
        }),
      });
      await writeSnapshot(snap);

      // 2. 初始快照阶段合并已在途的 pending 审批（含子会话冒泡到本根会话的审批）。
      const pending = hostManager.approvalManager.listPendingApprovals(summary.id);
      for (const record of pending) {
        // 主会话自身的审批已随 snapshot.tools 下发，避免重复弹卡。
        if (snapshotToolCallIds.has(record.tool_call_id)) continue;
        await writeApprovalEvent(record);
      }

      let running = Boolean(snap.run || snap.generation || snap.tools.length || pending.length);
      const compactions = new Set<TaskId>(snap.compactions.map((status) => status.taskId));
      if (!running && !compactions.size) {
        await eventStream.stop();
        return;
      }

      let closed = false;
      const closeStream = () => {
        if (closed) return;
        closed = true;
        void eventStream.stop();
      };
      stream.onAbort(closeStream);

      // 3. 订阅审批创建事件：把归属本根会话的 Subagent 冒泡审批实时推给前端。
      const unsubscribe = hostManager.approvalManager.onApprovalCreated((record) => {
        if (closed) return;
        if (record.conversation_id !== summary.id) return;
        // 主会话自身审批会由 pi-durable 事件流下发，这里只补子会话冒泡的审批。
        if (!record.child_conversation_id) return;
        void writeApprovalEvent(record).catch(() => {});
      });

      eventStream.start(async (events) => {
        if (closed) return;
        for (const [index, ev] of events.entries()) {
          if (closed) break;
          // 原生摘要与普通消息一样产生连续的 message_start / message_end。
          const next = events[index + 1];
          if (ev.type === "message_start" && next?.type === "message_end" && CompactionEntry.is(next.entry)) continue;
          if ((ev.type === "message_end" || ev.type === "entry_appended") && CompactionEntry.is(ev.entry)) continue;
          if (ev.type === "task_failed" && ev.kind === CompactionTask.definition.name) continue;

          if (ev.type === "compaction_start") compactions.add(ev.taskId);
          if (ev.type === "compaction_end") compactions.delete(ev.taskId);
          if (ev.type === "run_end" || ev.type === "task_failed") running = false;
          if (ev.type === "run_start") running = true;
          if (ev.type === "snapshot") {
            running = Boolean(ev.run || ev.generation || ev.tools.length);
            compactions.clear();
            for (const item of ev.compactions) compactions.add(item.taskId);
            await writeSnapshot(ev);
            continue;
          }
          await stream.writeSSE({ event: ev.type, data: JSON.stringify(ev) });
        }
        // 后台压缩可晚于 run_end。最后一个任务结束后再关闭，重连亦同。
        if (!running && !compactions.size) closeStream();
      });

      try {
        while (!closed) {
          await stream.sleep(200);
        }
      } finally {
        unsubscribe();
        closeStream();
      }
    });
  });

  const abortHandler = async (c: any) => {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const aborted = await runtime.abortConversation(id);
    if (!aborted) return c.json({ detail: "Conversation not found" }, 404);

    if (body?.rollback) {
      const conv = db.getConversation(id);
      if (conv) {
        let targetMsgId = body.message_id;
        if (!targetMsgId) {
          const msgs = await runtime.getConversationMessages(id);
          if (msgs && msgs.length > 0) {
            for (let i = msgs.length - 1; i >= 0; i--) {
              if (msgs[i].role === "user") {
                targetMsgId = msgs[i].id;
                break;
              }
            }
          }
        }
        if (targetMsgId) {
          await runtime.truncateConversation(id, targetMsgId, true);
        }
      }
    }

    return c.json({ session_id: id, aborted: true });
  };
  app.post("/api/conversations/:id/abort", abortHandler);
  app.post("/api/agent-sessions/:id/abort", abortHandler);
  app.post("/api/sessions/:id/abort", abortHandler);

  const truncateHandler = async (c: any) => {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    if (!body?.message_id) {
      return c.json({ detail: "message_id is required" }, 400);
    }
    const res = await runtime.truncateConversation(id, body.message_id, body.inclusive !== false);
    if (!res) return c.json({ detail: "Conversation not found" }, 404);
    return c.json(res);
  };
  app.post("/api/conversations/:id/truncate", truncateHandler);
  app.post("/api/agent-sessions/:id/truncate", truncateHandler);
  app.post("/api/sessions/:id/truncate", truncateHandler);

  app.post("/api/conversations/:id/reset", async (c) => {
    const id = c.req.param("id");
    const existing = db.getConversation(id);
    if (!existing) return c.json({ detail: "Conversation not found" }, 404);
    const body = await c.req.json().catch(() => ({}));
    const ok = await runtime.resetConversation(id, body.handoff, BACKGROUND_CONTEXT);
    if (!ok) return c.json({ detail: "Conversation not found" }, 404);
    return c.json({ ok: true });
  });

  // ------------------------------------------------------------------
  // Knowledge Bases, Documents & Vaults
  // ------------------------------------------------------------------
  app.get("/api/knowledge-bases", (c) => {
    return c.json(db.listKBs());
  });

  app.post("/api/knowledge-bases", async (c) => {
    const body = await c.req.json();
    if (!body.name) return c.json({ detail: "name is required" }, 400);
    const kb = db.createKB({
      name: body.name,
      description: body.description,
      type: body.type ?? "upload",
    });

    if (kb.type === "vault" && body.vault_type) {
      vaultManager.createVault(kb.id, {
        type: body.vault_type,
        local_path: body.local_path,
        webdav_url: body.webdav_url,
        webdav_path: body.webdav_path,
        webdav_username: body.webdav_username,
        webdav_password: body.webdav_password,
      });
      void vaultManager.syncVault(kb.id).catch(() => {});
    }
    return c.json(kb, 201);
  });

  app.get("/api/knowledge-bases/:id", (c) => {
    const kb = db.getKB(c.req.param("id"));
    if (!kb) return c.json({ detail: "KB not found" }, 404);
    return c.json(kb);
  });

  app.patch("/api/knowledge-bases/:id", async (c) => {
    const body = await c.req.json();
    const kb = db.updateKB(c.req.param("id"), body);
    if (!kb) return c.json({ detail: "KB not found" }, 404);
    return c.json(kb);
  });

  app.delete("/api/knowledge-bases/:id", (c) => {
    const id = c.req.param("id");
    vaultManager.cancelSync(id);
    const ok = db.deleteKB(id);
    if (!ok) return c.json({ detail: "KB not found" }, 404);
    return c.body(null, 204);
  });

  app.get("/api/knowledge-bases/:id/documents", (c) => {
    return c.json(db.listDocs(c.req.param("id")));
  });

  app.post("/api/knowledge-bases/:id/documents", async (c) => {
    const kbId = c.req.param("id");
    const kb = db.getKB(kbId);
    if (!kb) return c.json({ detail: "KB not found" }, 404);

    const formData = await c.req.formData().catch(() => null);
    const file = formData?.get("file");
    if (!file || typeof file === "string") {
      return c.json({ detail: "file is required" }, 400);
    }

    try {
      const arrayBuf = await (file as File).arrayBuffer();
      const result = await pipeline.ingest({
        kbId,
        filename: (file as File).name,
        contentBuffer: Buffer.from(arrayBuf),
        source: "upload",
      });
      return c.json(result, 201);
    } catch (err: any) {
      return c.json({ detail: err?.message || "Document upload failed" }, 400);
    }
  });

  app.get("/api/documents", (c) => {
    const kbId = c.req.query("kb_id");
    return c.json(db.listDocs(kbId));
  });

  app.delete("/api/documents/:id", (c) => {
    const ok = pipeline.deleteDoc(c.req.param("id"));
    if (!ok) return c.json({ detail: "Document not found" }, 404);
    return c.body(null, 204);
  });

  // Vault Routes
  app.get("/api/vaults/scheduler", (c) => {
    return c.json(vaultManager.getSchedulerStatus());
  });

  app.post("/api/vaults/scheduler/trigger", async (c) => {
    void vaultManager.runPollCycle().catch(() => {});
    return c.json({ ok: true, message: "Sync triggered" });
  });

  app.get("/api/knowledge-bases/:id/vault", (c) => {
    const vault = vaultManager.getVaultByKb(c.req.param("id"));
    if (!vault) return c.json({ detail: "Vault not found" }, 404);
    return c.json(vault);
  });

  app.post("/api/knowledge-bases/:id/vault", async (c) => {
    const kbId = c.req.param("id");
    const kb = db.getKB(kbId);
    if (!kb) return c.json({ detail: "KB not found" }, 404);
    if (kb.type !== "vault") {
      return c.json({ detail: "Upload-type knowledge bases cannot bind a vault" }, 409);
    }
    if (vaultManager.getVaultByKb(kbId)) {
      return c.json({ detail: "Knowledge base already has a vault" }, 409);
    }
    const body = await c.req.json();
    const vault = vaultManager.createVault(kbId, {
      type: body.type,
      local_path: body.local_path,
      webdav_url: body.webdav_url,
      webdav_path: body.webdav_path,
      webdav_username: body.webdav_username,
      webdav_password: body.webdav_password,
    });
    void vaultManager.syncVault(kbId).catch(() => {});
    return c.json(vault, 201);
  });

  app.patch("/api/knowledge-bases/:id/vault", async (c) => {
    const kbId = c.req.param("id");
    const body = await c.req.json();
    const updated = vaultManager.updateVault(kbId, body);
    if (!updated) return c.json({ detail: "Vault not found" }, 404);
    return c.json(updated);
  });

  app.delete("/api/knowledge-bases/:id/vault", (c) => {
    const ok = vaultManager.deleteVault(c.req.param("id"));
    if (!ok) return c.json({ detail: "Vault not found" }, 404);
    return c.body(null, 204);
  });

  app.post("/api/knowledge-bases/:id/vault/sync", async (c) => {
    const kbId = c.req.param("id");
    const vault = vaultManager.getVaultByKb(kbId);
    if (!vault) return c.json({ detail: "Vault not found" }, 404);
    const wait = c.req.query("wait") === "true";
    if (wait) {
      const ok = await vaultManager.syncVault(kbId);
      return c.json({ status: ok ? "synced" : "failed" });
    }
    void vaultManager.syncVault(kbId).catch(() => {});
    return c.json({ status: "syncing" }, 202);
  });

  app.delete("/api/knowledge-bases/:id/vault/sync", (c) => {
    const ok = vaultManager.cancelSync(c.req.param("id"));
    if (!ok) return c.json({ detail: "Vault not found" }, 404);
    return c.body(null, 204);
  });

  app.post("/api/vaults/browse-local", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    try {
      return c.json(browseLocalPath(body.path));
    } catch (err: any) {
      return c.json({ detail: err?.message || "Failed to browse local path" }, 404);
    }
  });

  app.post("/api/vaults/browse-webdav", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    try {
      const conn = new WebDAVVaultConnector(
        body.webdav_url,
        body.webdav_username,
        body.webdav_password,
        "/",
      );
      const currentPath = normalizeWebdavPath(body.path);
      const dirs = await conn.listDirs(currentPath);
      const entries = dirs.map((d) => ({
        name: d.split("/").filter(Boolean).pop() || d,
        path: d,
        type: "directory" as const,
      }));
      const parent =
        currentPath === "/"
          ? null
          : normalizeWebdavPath(currentPath.split("/").slice(0, -1).join("/") || "/");
      return c.json({ path: currentPath, parent, entries });
    } catch (err: any) {
      return c.json({ detail: err?.message || "Failed to browse WebDAV" }, 400);
    }
  });

  app.post("/api/vaults/test-webdav", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    try {
      const conn = new WebDAVVaultConnector(
        body.webdav_url,
        body.webdav_username,
        body.webdav_password,
        body.webdav_path || "/",
      );
      const files = await conn.listFiles();
      return c.json({
        ok: true,
        file_count: files.length,
        path: normalizeWebdavPath(body.webdav_path),
      });
    } catch (err: any) {
      return c.json({ detail: err?.message || "WebDAV connection failed" }, 400);
    }
  });

  // ------------------------------------------------------------------
  // Controlled Hosts & Approval Flow
  // ------------------------------------------------------------------
  app.get("/api/hosts", (c) => {
    return c.json(hostManager.listPublicHosts());
  });

  app.post("/api/hosts", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    if (!body.name || !body.host) {
      return c.json({ detail: "name and host are required" }, 400);
    }
    try {
      const host = hostManager.createHost({
        name: body.name,
        host: body.host,
        port: body.port,
        username: body.username ?? "root",
        auth_type: body.auth_type,
        credential: body.credential,
        proxy_url: body.proxy_url,
        description: body.description,
        tags: body.tags,
        safe_mode: body.safe_mode,
        security_mode: body.security_mode as HostSecurityMode | undefined,
        security_profile: body.security_profile as HostSecurityProfile | undefined,
        timeout_seconds: body.timeout_seconds,
      });
      return c.json(host, 201);
    } catch (err: any) {
      return c.json({ detail: err?.message || "Invalid host configuration" }, 422);
    }
  });

  app.get("/api/hosts/:id", (c) => {
    const host = hostManager.toPublicHost(hostManager.getDecryptedHost(c.req.param("id")));
    if (!host) return c.json({ detail: "Host not found" }, 404);
    return c.json(host);
  });

  app.put("/api/hosts/:id", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    try {
      const updated = hostManager.updateHost(id, {
        name: body.name,
        host: body.host,
        port: body.port,
        username: body.username,
        auth_type: body.auth_type,
        credential: body.credential,
        proxy_url: body.proxy_url,
        description: body.description,
        tags: body.tags,
        safe_mode: body.safe_mode,
        security_mode: body.security_mode as HostSecurityMode | undefined,
        security_profile: body.security_profile as HostSecurityProfile | undefined,
        timeout_seconds: body.timeout_seconds,
        status: body.status,
        os_info: body.os_info,
      });
      if (!updated) return c.json({ detail: "Host not found" }, 404);
      return c.json(updated);
    } catch (err: any) {
      return c.json({ detail: err?.message || "Invalid host update" }, 422);
    }
  });

  app.delete("/api/hosts/:id", (c) => {
    const ok = db.deleteHost(c.req.param("id"));
    if (!ok) return c.json({ detail: "Host not found" }, 404);
    return c.body(null, 204);
  });

  // ------------------------------------------------------------------
  // MCP External Access Credentials & Stateless Host Gateway
  // ------------------------------------------------------------------
  app.get("/api/mcp/credentials", (c) => {
    const items = db.listMcpCredentials().map((cred) => ({
      ...cred,
      host_ids: cred.scope_mode === "all" ? [] : pruneCredentialHostIds(db, cred.host_ids),
    }));
    return c.json(items);
  });

  app.post("/api/mcp/credentials", async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = parseMcpCredentialInput(db, body, {
      name: null,
      scopeMode: "subset",
      hostIds: [],
    });
    if (!parsed.ok) return c.json({ detail: parsed.detail }, 400);
    const { token, tokenHash, tokenMask } = generateMcpToken();
    const created = db.createMcpCredential({
      name: parsed.name,
      tokenHash,
      tokenMask,
      scopeMode: parsed.scopeMode,
      hostIds: parsed.hostIds,
    });
    const payload: McpCredentialCreateResponse = { ...created, token };
    return c.json(payload, 201);
  });

  const updateMcpCredentialHandler = async (c: any) => {
    const id = c.req.param("id");
    const existing = db.getMcpCredential(id);
    if (!existing) return c.json({ detail: "Credential not found" }, 404);
    const body = await c.req.json().catch(() => null);
    const parsed = parseMcpCredentialInput(db, body, {
      name: existing.name,
      scopeMode: existing.scope_mode,
      hostIds: pruneCredentialHostIds(db, existing.host_ids),
    });
    if (!parsed.ok) return c.json({ detail: parsed.detail }, 400);
    const updated = db.updateMcpCredential(id, {
      name: parsed.name,
      scopeMode: parsed.scopeMode,
      hostIds: parsed.hostIds,
    });
    return c.json(updated);
  };
  app.patch("/api/mcp/credentials/:id", updateMcpCredentialHandler);
  app.put("/api/mcp/credentials/:id", updateMcpCredentialHandler);

  app.delete("/api/mcp/credentials/:id", (c) => {
    const ok = db.deleteMcpCredential(c.req.param("id"));
    if (!ok) return c.json({ detail: "Credential not found" }, 404);
    return c.body(null, 204);
  });

  // 无状态 Streamable HTTP MCP 主机网关：唯一入口固定 Bearer 鉴权。
  app.all("/mcp", (c) => handleMcpRequest(c.req.raw, { db, hostManager }));

  app.post("/api/hosts/:id/test", async (c) => {
    const id = c.req.param("id");
    if (!hostManager.getDecryptedHost(id)) {
      return c.json({ detail: "Host not found" }, 404);
    }
    const res = await hostManager.testConnection(id);
    return c.json(res);
  });

  app.post("/api/hosts/approvals/:id/respond", async (c) => {
    const approvalId = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    // 三态决策：完全向后兼容旧版 { approved: boolean }。
    let decision: "approve_once" | "approve_session" | "reject";
    if (body?.decision === "approve_session" || body?.decision === "reject" || body?.decision === "approve_once") {
      decision = body.decision;
    } else if (body?.approved === false) {
      decision = "reject";
    } else {
      decision = "approve_once";
    }
    const updated = await runtime.respondHostApproval(approvalId, {
      decision,
      approved: typeof body?.approved === "boolean" ? body.approved : undefined,
      reason: typeof body?.reason === "string" ? body.reason : undefined,
    });
    if (!updated) {
      return c.json({ detail: "Approval not found" }, 404);
    }
    return c.json({
      id: updated.id,
      status: updated.status,
      decision_scope: updated.decision_scope ?? null,
      command: updated.command,
      host_id: updated.host_id,
    });
  });

  // ------------------------------------------------------------------
  // Logs API (/api/logs/*)
  // ------------------------------------------------------------------
  app.get("/api/logs/qqbot/status", (c) => {
    return c.json({
      status: qqBot.status,
      last_error: qqBot.lastError,
      stats: db.getQQBotStats(),
    });
  });

  app.get("/api/logs/qqbot/events", (c) => {
    const category = c.req.query("category");
    const level = c.req.query("level");
    const limit = Math.min(500, Math.max(1, Number(c.req.query("limit") || 100)));
    const offset = Math.max(0, Number(c.req.query("offset") || 0));
    const items = db.listQQBotLogs({ category, level, limit, offset });
    return c.json({
      items,
      limit,
      offset,
      stats: db.getQQBotStats(),
    });
  });

  app.delete("/api/logs/qqbot/events", (c) => {
    const category = c.req.query("category");
    db.clearQQBotLogs(category);
    return c.body(null, 204);
  });

  app.get("/api/logs/system", (c) => {
    const lines = Math.min(1000, Math.max(10, Number(c.req.query("lines") || 200)));
    const level = (c.req.query("level") || "").toUpperCase();
    const search = (c.req.query("search") || "").trim().toLowerCase();

    const logPath = resolveLogFilePath();
    if (!existsSync(logPath)) {
      return c.json({
        status: "ok",
        file_exists: false,
        total: 0,
        items: [],
        message: `日志文件 ${logPath} 尚未生成`,
      });
    }

    let items = parseSystemLogLines(readTail(logPath));
    if (level && level !== "ALL") {
      const target = level === "WARNING" ? "WARN" : level;
      items = items.filter((it) => it.level === target);
    }
    if (search) {
      items = items.filter(
        (it) =>
          it.message.toLowerCase().includes(search) ||
          it.component.toLowerCase().includes(search) ||
          it.raw.toLowerCase().includes(search),
      );
    }

    const result = items.slice(-lines);
    return c.json({
      status: "ok",
      file_exists: true,
      file_size: statSync(logPath).size,
      total: result.length,
      items: result,
    });
  });

  app.get("/api/logs/system/download", (c) => {
    const logPath = resolveLogFilePath();
    if (!existsSync(logPath)) {
      return c.json({ detail: `Log file ${logPath} does not exist` }, 404);
    }
    // 日志可能很大（百 MB 级），必须流式下发而不是整体读入内存。
    const stream = Readable.toWeb(createReadStream(logPath)) as ReadableStream;
    return c.body(stream, 200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": String(statSync(logPath).size),
      "Content-Disposition": 'attachment; filename="memoria.log"',
    });
  });

  // 主机操作审计日志（host_audit_logs）
  app.get("/api/logs/hosts", (c) => {
    const limit = Math.min(1000, Math.max(1, Number(c.req.query("limit") || 100)));
    const offset = Math.max(0, Number(c.req.query("offset") || 0));
    const hostId = c.req.query("host_id") || undefined;
    const channel = (c.req.query("channel") || undefined) as HostChannelKey | undefined;
    const riskTierRaw = c.req.query("risk_tier") || undefined;
    const riskTier: OperationRiskTier | undefined = riskTierRaw
      ? normalizeOperationRiskTier(riskTierRaw)
      : undefined;
    const verdict = (c.req.query("verdict") || undefined) as HostAuditLogItem["verdict"] | undefined;
    const search = c.req.query("search") || undefined;
    const result = db.listHostAuditLogs({ hostId, channel, riskTier, verdict, search, limit, offset });
    return c.json({ items: result.items, total: result.total, stats: result.stats, limit, offset });
  });

  app.delete("/api/logs/hosts", (c) => {
    const hostId = c.req.query("host_id") || undefined;
    db.clearHostAuditLogs(hostId);
    return c.body(null, 204);
  });

  return app;
}

