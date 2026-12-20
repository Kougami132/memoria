import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { Provider } from "@earendil-works/pi-ai/models";
import { MemoriaAgentRuntime } from "../src/agent/runtime.ts";
import { AppDatabase } from "../src/db/database.ts";
import { createApp } from "../src/server/app.ts";

/**
 * 工单 02：模型双角色分流、分层规格推断、思考钳制与嵌入链路修复。
 * 统一在单一 HTTP 应用网关接缝（内存 SQLite + 真实运行时 + createApp().request
 * + 最外层出站网络 fetch 边界桩）上验证外部可观测行为。
 */

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
}

let db: AppDatabase;
let runtime: MemoriaAgentRuntime;
let app: ReturnType<typeof createApp>;
let origFetch: typeof globalThis.fetch;
let outbound: CapturedRequest[];
let fetchStub: ((req: CapturedRequest) => Response | Promise<Response>) | undefined;

/** 模拟历史（升级前）未带角色字段的模型渠道记录。 */
function seedLegacyProvider(row: {
  id: string;
  name?: string;
  protocol?: string;
  baseUrl: string;
  apiKey?: string;
  enabled?: boolean;
  models: unknown[];
}) {
  const now = "2026-01-01T00:00:00Z";
  db.raw
    .prepare(
      `INSERT INTO model_providers (id, name, protocol, base_url, api_key, enabled, models_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.name ?? row.id,
      row.protocol ?? "openai-completions",
      row.baseUrl,
      row.apiKey ?? "",
      row.enabled === false ? 0 : 1,
      JSON.stringify(row.models),
      now,
      now,
    );
}

async function getJson(path: string): Promise<any> {
  const res = await app.request(path);
  expect(res.status).toBe(200);
  return res.json();
}

beforeEach(async () => {
  db = new AppDatabase(":memory:");
  runtime = await MemoriaAgentRuntime.create({ db });
  app = createApp(runtime);
  outbound = [];
  fetchStub = undefined;
  origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(typeof input === "string" ? input : (input?.url ?? input));
    const headers: Record<string, string> = {};
    const rawHeaders = init?.headers ?? {};
    for (const [k, v] of Object.entries(rawHeaders)) headers[k.toLowerCase()] = String(v);
    let body: any = undefined;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const captured: CapturedRequest = { url, method: init?.method ?? "GET", headers, body };
    outbound.push(captured);
    if (!fetchStub) throw new Error(`unexpected outbound request: ${url}`);
    return fetchStub(captured);
  }) as typeof fetch;
});

/** 重建场景（需要注入 faux 自定义渠道时使用）。 */
async function resetScenario(customProviders?: Provider[]) {
  await runtime?.close();
  db = new AppDatabase(":memory:");
  runtime = await MemoriaAgentRuntime.create({ db, customProviders });
  app = createApp(runtime);
  outbound.length = 0;
  fetchStub = undefined;
}

/** 通过公开 HTTP 接缝创建一个模型渠道。 */
async function postProvider(input: {
  id?: string;
  name: string;
  baseUrl: string;
  apiKey?: string;
  models?: unknown[];
}): Promise<any> {
  const res = await app.request("/api/providers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ protocol: "openai-completions", ...input }),
  });
  expect(res.status).toBe(201);
  return res.json();
}

/** 通过 HTTP 上传一份文档到指定知识库。 */
async function uploadDoc(kbId: string, filename: string, content: string): Promise<Response> {
  const form = new FormData();
  form.append("file", new File([content], filename, { type: "text/markdown" }));
  return app.request(`/api/knowledge-bases/${kbId}/documents`, { method: "POST", body: form });
}

/** 通过 HTTP 创建一个上传型知识库。 */
async function createKb(name: string): Promise<string> {
  const res = await app.request("/api/knowledge-bases", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as any).id;
}

afterEach(async () => {
  globalThis.fetch = origFetch;
  await runtime?.close();
});

describe("工单02-1: 历史无角色混合模型自动分流与嵌入模型隔离", () => {
  it("读取渠道时历史条目按嵌入命名特征与当前嵌入模型自动归一化，且嵌入模型彻底隔离出可用对话列表", async () => {
    await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ embedding_model: "text-embedding-3-large" }),
    });
    seedLegacyProvider({
      id: "legacy-mixed",
      baseUrl: "https://gateway.example.com/v1",
      apiKey: "sk-legacy",
      models: [
        { id: "deepseek-chat", name: "deepseek-chat" },
        { id: "text-embedding-3-large", name: "text-embedding-3-large" },
        { id: "bge-m3", name: "bge-m3" },
      ],
    });
    // 仅登记向量嵌入模型的渠道：过滤后无任何 chat 模型，不得暴露在可用对话列表
    seedLegacyProvider({
      id: "embed-only",
      baseUrl: "https://embed.example.com/v1",
      apiKey: "sk-embed",
      models: [{ id: "text-embedding-3-small", name: "text-embedding-3-small" }],
    });

    const providers = (await getJson("/api/providers")) as any[];
    const legacy = providers.find((p) => p.id === "legacy-mixed");
    const roles = Object.fromEntries(legacy.models.map((m: any) => [m.id, m.role]));
    expect(roles).toEqual({
      "deepseek-chat": "chat",
      "text-embedding-3-large": "embedding",
      "bge-m3": "embedding",
    });
    // chat 条目补齐生效规格；embedding 条目剥离对话专用字段
    const chatItem = legacy.models.find((m: any) => m.id === "deepseek-chat");
    expect(chatItem.contextWindow).toBeGreaterThanOrEqual(1024);
    expect(chatItem.maxTokens).toBeGreaterThanOrEqual(256);
    expect(typeof chatItem.reasoning).toBe("boolean");
    const embedItem = legacy.models.find((m: any) => m.id === "bge-m3");
    expect(embedItem.contextWindow).toBeUndefined();
    expect(embedItem.maxTokens).toBeUndefined();
    expect(embedItem.reasoning).toBeUndefined();

    const available = (await getJson("/api/models/available")) as any[];
    const ids = available.map((m) => `${m.provider}:${m.modelId}`);
    expect(ids).toContain("legacy-mixed:deepseek-chat");
    expect(ids).not.toContain("legacy-mixed:text-embedding-3-large");
    expect(ids).not.toContain("legacy-mixed:bge-m3");
    expect(ids.some((id) => id.startsWith("embed-only:"))).toBe(false);

    // 可用对话模型选项携带生效的上下文窗口与最大输出
    const option = available.find((m) => m.provider === "legacy-mixed" && m.modelId === "deepseek-chat");
    expect(typeof option.contextWindow).toBe("number");
    expect(typeof option.maxTokens).toBe("number");
  });
});

describe("工单02-2: 远端模型拉取预分流与分层规格推断", () => {
  it("按命名特征预分流候选模型，并依次命中内置目录 / 家族规则 / 未知默认基线", async () => {
    await postProvider({
      id: "gateway",
      name: "gateway",
      baseUrl: "https://gateway.example.com/v1",
      apiKey: "sk-gw",
      models: [],
    });
    const remoteIds = [
      "claude-sonnet-4-5",
      "openai/gpt-4o",
      "qwen2.5-72b-instruct",
      "deepseek-r1",
      "my-private-model-x",
      "bge-m3",
      "text-embedding-3-small",
      "BAAI/bge-reranker-v2-m3",
    ];
    fetchStub = (req) => {
      expect(req.url).toBe("https://gateway.example.com/v1/models");
      return new Response(JSON.stringify({ data: remoteIds.map((id) => ({ id })) }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const res = await app.request("/api/settings/fetch-models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ providerId: "gateway" }),
    });
    expect(res.status).toBe(200);
    const payload = (await res.json()) as any;

    // 向后兼容：models 仍为字符串数组
    expect(payload.models).toEqual(remoteIds);

    const infos = payload.modelInfos as Array<Record<string, any>>;
    const byId = Object.fromEntries(infos.map((i) => [i.id, i]));

    // 1. 内置静态目录精确复用
    expect(byId["claude-sonnet-4-5"]).toMatchObject({
      role: "chat",
      contextWindow: 1000000,
      maxTokens: 64000,
      reasoning: true,
    });
    // 剥离网关厂商前缀后命中目录（gpt-4o 常规非推理模型）
    expect(byId["openai/gpt-4o"]).toMatchObject({
      role: "chat",
      contextWindow: 128000,
      maxTokens: 16384,
      reasoning: false,
    });
    // 2. 家族规则：Qwen 常规对话模型非推理，DeepSeek 推理系列开启思考
    expect(byId["qwen2.5-72b-instruct"]).toMatchObject({
      role: "chat",
      contextWindow: 131072,
      maxTokens: 8192,
      reasoning: false,
    });
    expect(byId["deepseek-r1"]).toMatchObject({
      role: "chat",
      contextWindow: 65536,
      maxTokens: 16384,
      reasoning: true,
    });
    // 3. 未知自定义模型回退默认基线 128000 / 16384 / true
    expect(byId["my-private-model-x"]).toMatchObject({
      role: "chat",
      contextWindow: 128000,
      maxTokens: 16384,
      reasoning: true,
    });
    // 嵌入命名特征预分流，且不携带任何对话专用规格
    for (const id of ["bge-m3", "text-embedding-3-small"]) {
      expect(byId[id].role).toBe("embedding");
      expect(byId[id].contextWindow).toBeUndefined();
      expect(byId[id].maxTokens).toBeUndefined();
      expect(byId[id].reasoning).toBeUndefined();
    }
    // 明确的重排模型不得误判为嵌入模型
    expect(byId["BAAI/bge-reranker-v2-m3"].role).toBe("chat");
  });
});

describe("工单02-3: 渠道 CRUD 参数校验与二次更新保留自定义规格", () => {
  it("校验 chat 模型正整数范围、剥离 embedding 对话字段，并在二次更新时保留已有自定义规格", async () => {
    const createRes = await app.request("/api/providers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "custom-gw",
        name: "自定义网关",
        protocol: "openai-completions",
        baseUrl: "https://custom.example.com/v1",
        apiKey: "sk-custom",
        models: [
          {
            id: "my-chat-model",
            role: "chat",
            contextWindow: 32000,
            maxTokens: 4096,
            reasoning: false,
          },
          { id: "bad-range-model", role: "chat", contextWindow: 100, maxTokens: 999999 },
          {
            id: "text-embedding-3-large",
            role: "embedding",
            contextWindow: 8192,
            maxTokens: 1024,
            reasoning: true,
          },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as any;
    expect(created.models.find((m: any) => m.id === "my-chat-model")).toMatchObject({
      role: "chat",
      contextWindow: 32000,
      maxTokens: 4096,
      reasoning: false,
    });
    // 低于下限的上下文窗口回退推断值；越界的最大输出被夹回上下文窗口内
    const bad = created.models.find((m: any) => m.id === "bad-range-model");
    expect(bad.contextWindow).toBe(128000);
    expect(bad.maxTokens).toBeGreaterThanOrEqual(256);
    expect(bad.maxTokens).toBeLessThanOrEqual(bad.contextWindow);
    // embedding 模型不承载对话专用字段
    const embed = created.models.find((m: any) => m.id === "text-embedding-3-large");
    expect(embed).toMatchObject({ role: "embedding" });
    expect(embed.contextWindow).toBeUndefined();
    expect(embed.maxTokens).toBeUndefined();
    expect(embed.reasoning).toBeUndefined();

    // 二次更新：入参只带模型标识时，已有模型的自定义规格必须完好保留
    const updateRes = await app.request("/api/providers/custom-gw", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ models: [{ id: "my-chat-model" }, { id: "second-model" }] }),
    });
    expect(updateRes.status).toBe(200);
    const updated = (await updateRes.json()) as any;
    expect(updated.models.find((m: any) => m.id === "my-chat-model")).toMatchObject({
      role: "chat",
      contextWindow: 32000,
      maxTokens: 4096,
      reasoning: false,
    });
    expect(updated.models.find((m: any) => m.id === "second-model")).toMatchObject({
      role: "chat",
      contextWindow: 128000,
      maxTokens: 16384,
      reasoning: true,
    });
    expect(updated.models.some((m: any) => m.id === "text-embedding-3-large")).toBe(false);

    // 一键互转角色：对话模型转嵌入后剥离对话规格
    const flipRes = await app.request("/api/providers/custom-gw", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        models: [{ id: "my-chat-model", role: "embedding" }, { id: "second-model" }],
      }),
    });
    const flipped = (await flipRes.json()) as any;
    const flippedEmbed = flipped.models.find((m: any) => m.id === "my-chat-model");
    expect(flippedEmbed.role).toBe("embedding");
    expect(flippedEmbed.contextWindow).toBeUndefined();
    expect(flippedEmbed.maxTokens).toBeUndefined();
    expect(flippedEmbed.reasoning).toBeUndefined();
    // 未变动的 chat 模型仍保留自定义规格
    expect(flipped.models.find((m: any) => m.id === "second-model")).toMatchObject({
      role: "chat",
      contextWindow: 128000,
      maxTokens: 16384,
    });
  });
});

/** 构造一份 OpenAI 兼容的流式对话响应（openai-completions 协议）。 */
function chatSseResponse(model: string): Response {
  const chunk = (delta: Record<string, unknown>, finish: string | null, usage?: unknown) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 1700000000,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(usage ? { usage } : {}),
    })}\n\n`;
  const body =
    chunk({ role: "assistant", content: "好的" }, null) +
    chunk({}, "stop", { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 }) +
    "data: [DONE]\n\n";
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("工单02-4: 非思考模型思考深度双重钳制与出站请求上限", () => {
  it("reasoning=false 时思考档位全链路钳制为 off，且出站载荷按模型 maxTokens 生效", async () => {
    await postProvider({
      id: "fake-gw",
      name: "fake-gw",
      baseUrl: "https://fake.example.com/v1",
      apiKey: "sk-fake",
      models: [],
    });
    await app.request("/api/providers/fake-gw", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        models: [
          {
            id: "plain-model",
            role: "chat",
            contextWindow: 32000,
            maxTokens: 4096,
            reasoning: false,
          },
          { id: "think-model", role: "chat", contextWindow: 32000, maxTokens: 8192, reasoning: true },
        ],
      }),
    });

    // 可用对话模型列表：非思考模型仅返回 off 档位，且下发窗口与最大输出
    const available = (await getJson("/api/models/available")) as any[];
    const plain = available.find((m) => m.provider === "fake-gw" && m.modelId === "plain-model");
    expect(plain).toMatchObject({
      reasoning: false,
      supportedThinkingLevels: ["off"],
      contextWindow: 32000,
      maxTokens: 4096,
    });
    const think = available.find((m) => m.provider === "fake-gw" && m.modelId === "think-model");
    expect(think.reasoning).toBe(true);
    expect(think.supportedThinkingLevels).toContain("high");

    // 创建会话：请求 high 仍被钳制为 off
    const createRes = await app.request("/api/conversations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        modelProvider: "fake-gw",
        modelId: "plain-model",
        thinkingLevel: "high",
      }),
    });
    expect(createRes.status).toBe(201);
    const conv = (await createRes.json()) as any;
    expect(conv.thinkingLevel).toBe("off");

    // 更新会话配置：请求 medium 仍为 off
    const patchRes = await app.request(`/api/conversations/${conv.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ thinkingLevel: "medium" }),
    });
    expect(((await patchRes.json()) as any).thinkingLevel).toBe("off");

    // 提交消息：捕获发往上游的真实请求载荷
    fetchStub = (req) => {
      if (req.url.endsWith("/chat/completions")) return chatSseResponse("plain-model");
      throw new Error(`unexpected outbound request: ${req.url}`);
    };
    const submitRes = await app.request(`/api/conversations/${conv.id}/submit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "你好",
        modelProvider: "fake-gw",
        modelId: "plain-model",
        thinkingLevel: "high",
        wait: true,
      }),
    });
    expect(submitRes.status).toBe(200);
    const submitted = (await submitRes.json()) as any;
    expect(submitted.conversation.thinkingLevel).toBe("off");

    const chatReq = outbound.find((r) => r.url.endsWith("/chat/completions"));
    expect(chatReq).toBeTruthy();
    expect(chatReq!.url).toBe("https://fake.example.com/v1/chat/completions");
    expect(chatReq!.body.model).toBe("plain-model");
    // 单轮最大输出按模型配置的 maxTokens 生效
    expect(chatReq!.body.max_tokens ?? chatReq!.body.max_completion_tokens).toBe(4096);
    // 非思考模型不向上游传递任何思考预算 / 推理强度参数
    expect(chatReq!.body.reasoning_effort).toBeUndefined();
    expect(chatReq!.body.thinking).toBeUndefined();
    expect(chatReq!.body.enable_thinking).toBeUndefined();
    expect(chatReq!.body.thinking_budget).toBeUndefined();
    expect(chatReq!.body.thinking_token_budget).toBeUndefined();
    // 首次加载 openai-completions 协议实现（动态 import）耗时较长，单独放宽本条用例超时。
  }, 30000);
});

describe("工单02-5: 全局 embedding_provider 持久化与手动输入模型按角色补录", () => {
  it("PUT /api/settings 持久化指派的向量嵌入模型渠道，并将新模型按所在指派角色补录进对应渠道", async () => {
    await postProvider({
      id: "chat-gw",
      name: "chat-gw",
      baseUrl: "https://chat.example.com/v1",
      apiKey: "sk-chat",
      models: [],
    });
    await postProvider({
      id: "embed-gw",
      name: "embed-gw",
      baseUrl: "https://embed.example.com/v1",
      apiKey: "sk-embed",
      models: [],
    });

    const putRes = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        default_provider: "chat-gw",
        llm_model: "gpt-4o",
        embedding_provider: "embed-gw",
        embedding_model: "bge-m3",
      }),
    });
    expect(putRes.status).toBe(200);

    const settings = await getJson("/api/settings");
    expect(settings.default_provider).toBe("chat-gw");
    expect(settings.llm_model).toBe("gpt-4o");
    expect(settings.embedding_provider).toBe("embed-gw");
    expect(settings.embedding_model).toBe("bge-m3");

    const providers = (await getJson("/api/providers")) as any[];
    const chatGw = providers.find((p) => p.id === "chat-gw");
    const embedGw = providers.find((p) => p.id === "embed-gw");
    expect(chatGw.models.find((m: any) => m.id === "gpt-4o")).toMatchObject({
      role: "chat",
      contextWindow: 128000,
      maxTokens: 16384,
      reasoning: false,
    });
    const embedEntry = embedGw.models.find((m: any) => m.id === "bge-m3");
    expect(embedEntry).toMatchObject({ role: "embedding" });
    expect(embedEntry.contextWindow).toBeUndefined();
    // 不交叉补录：嵌入模型不会进入对话渠道，反之亦然
    expect(chatGw.models.some((m: any) => m.id === "bge-m3")).toBe(false);
    expect(embedGw.models.some((m: any) => m.id === "gpt-4o")).toBe(false);

    // PATCH 同样持久化，且空值不覆盖已有指派
    const patchRes = await app.request("/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ embedding_provider: "chat-gw", llm_model: "my-new-chat" }),
    });
    expect(patchRes.status).toBe(200);
    const afterPatch = await getJson("/api/settings");
    expect(afterPatch.embedding_provider).toBe("chat-gw");
    const providersAfter = (await getJson("/api/providers")) as any[];
    const chatGwAfter = providersAfter.find((p) => p.id === "chat-gw");
    expect(chatGwAfter.models.find((m: any) => m.id === "my-new-chat")).toMatchObject({
      role: "chat",
      contextWindow: 128000,
      maxTokens: 16384,
      reasoning: true,
    });
  });
});

describe("工单02-6: 本地免密嵌入渠道直连与 /v1 路径规范化", () => {
  it("无全局密钥时 http://localhost:11434 免密 Ollama 渠道真实请求 /v1/embeddings", async () => {
    await postProvider({
      id: "ollama",
      name: "本地 Ollama",
      baseUrl: "http://localhost:11434",
      apiKey: "",
      models: [{ id: "bge-m3", role: "embedding" }],
    });
    // 全局仍残留旧地址与旧密钥，不得被本地免密渠道套用
    const legacyGlobalRes = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        embedding_base_url: "https://global.example.com/v1",
        embedding_api_key: "sk-global-legacy",
      }),
    });
    expect(legacyGlobalRes.status).toBe(200);
    await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ embedding_provider: "ollama", embedding_model: "bge-m3" }),
    });

    fetchStub = (req) => {
      if (req.url !== "http://localhost:11434/v1/embeddings") {
        throw new Error(`unexpected outbound request: ${req.url}`);
      }
      return new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const kbId = await createKb("本地嵌入库");
    const uploadRes = await uploadDoc(kbId, "ollama.md", "本地免密向量化测试内容");
    expect(uploadRes.status).toBe(201);
    expect(((await uploadRes.json()) as any).chunk_count).toBeGreaterThanOrEqual(1);

    const embedReqs = outbound.filter((r) => r.url.endsWith("/embeddings"));
    expect(embedReqs.length).toBe(1);
    expect(embedReqs[0].url).toBe("http://localhost:11434/v1/embeddings");
    expect(embedReqs[0].body.model).toBe("bge-m3");
    // 自定义免密渠道必须使用空密钥，绝不残留套用全局遗留密钥
    expect(embedReqs[0].headers.authorization).toBeUndefined();

    // 嵌入连通性测试走同一端点解析与路径规范化
    outbound.length = 0;
    const testRes = await app.request("/api/settings/test-embedding", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ embedding_provider: "ollama", embedding_model: "bge-m3" }),
    });
    expect(testRes.status).toBe(200);
    expect(((await testRes.json()) as any).ok).toBe(true);
    expect(outbound[0].url).toBe("http://localhost:11434/v1/embeddings");
    expect(outbound[0].headers.authorization).toBeUndefined();
  });
});

describe("工单02-7: 初始空占位态如实降级回归", () => {
  it("未配置任何密钥的默认空占位渠道不发真实请求，嵌入器如实回报降级并退化为纯全文检索", async () => {
    const faux = fauxProvider({
      provider: "faux",
      models: [{ id: "faux-reasoner", name: "Faux Reasoner", reasoning: true }],
    });
    await resetScenario([faux.provider]);

    // 默认空占位渠道（空密钥 + 官方占位地址）下不得发起任何出站嵌入请求
    const kbId = await createKb("降级库");
    const uploadRes = await uploadDoc(kbId, "degrade.md", "PostgreSQL 最大连接数配置说明");
    expect(uploadRes.status).toBe(201);
    expect(outbound.filter((r) => r.url.endsWith("/embeddings")).length).toBe(0);

    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("kb_search", { query: "最大连接数" }, { id: "call_kb_degraded" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("已降级检索到 PostgreSQL 最大连接数配置说明。")]),
    ]);
    const res = await app.request("/api/conversations/new/submit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "最大连接数是多少？",
        modelProvider: "faux",
        modelId: "faux-reasoner",
        scope: { kbIds: [kbId], hostIds: [], webSearch: false, subagentEnabled: false },
        wait: true,
      }),
    });
    expect(res.status).toBe(200);
    const submitted = (await res.json()) as any;
    expect(submitted.status).toBe("done");
    // 混合检索退化为纯全文（BM25）仍能命中，且如实记录降级原因
    const transcript = JSON.stringify(submitted.messages);
    expect(transcript).toContain("PostgreSQL 最大连接数配置说明");
    expect(transcript).toContain("向量检索不可用");
    expect(outbound.filter((r) => r.url.endsWith("/embeddings")).length).toBe(0);
  });
});
