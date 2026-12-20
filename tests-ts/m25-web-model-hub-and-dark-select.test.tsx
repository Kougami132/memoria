// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { File as NodeFile } from "node:buffer";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoriaAgentRuntime } from "../src/agent/runtime.ts";
import { AppDatabase } from "../src/db/database.ts";
import { createApp } from "../src/server/app.ts";

/**
 * 工单 03：Web 模型服务双栏与规格编辑界面、会话顶栏主题化选择器及深色模式修复。
 * 单一全栈接缝：JSDOM 里的站内 `/api/*` 请求直接桥接至真实内存应用网关实例，
 * 仅在最外层出站网络 `fetch` 边界模拟上游模型服务商的 `/models` 响应。
 */

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const { default: Settings } = await import("../web/src/pages/Settings.tsx");
const { default: AgenticChat } = await import("../web/src/pages/AgenticChat.tsx");

const REMOTE_MODELS = [
  "gpt-4o",
  "deepseek-chat",
  "bge-m3",
  "text-embedding-3-large",
  "nomic-embed-text",
];

interface Scenario {
  db: AppDatabase;
  runtime: MemoriaAgentRuntime;
  app: ReturnType<typeof createApp>;
  outbound: string[];
}

let scenario: Scenario;
let root: Root | null = null;
let container: HTMLDivElement;
let client: QueryClient;
let origFetch: typeof globalThis.fetch;
let alertSpy: ReturnType<typeof vi.fn>;

const flush = async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
};

async function waitFor(predicate: () => boolean, timeout = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (predicate()) return true;
    await flush();
  }
  return predicate();
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

async function createScenario(): Promise<Scenario> {
  const db = new AppDatabase(":memory:");
  const runtime = await MemoriaAgentRuntime.create({ db });
  const app = createApp(runtime);
  return { db, runtime, app, outbound: [] };
}

function renderAt(ui: React.ReactNode, entry: string) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[entry]}>{ui}</MemoryRouter>
      </QueryClientProvider>,
    );
  });
}

function unmountView() {
  act(() => root?.unmount());
  root = null;
  container?.remove();
}

function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function click(el: Element | null) {
  if (!el) throw new Error("click target not found");
  (el as HTMLElement).click();
}

const byTestId = (id: string, scope: ParentNode = container) =>
  scope.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

function buttonByText(text: string, scope: ParentNode = container): HTMLButtonElement | null {
  return (
    ([...scope.querySelectorAll("button")].find((b) =>
      b.textContent?.includes(text),
    ) as HTMLButtonElement) ?? null
  );
}

/** 主题化 Select（Radix）触发器：点击即展开浮层（浮层挂在 document.body）。 */
async function openSelect(trigger: Element | null) {
  if (!trigger) throw new Error("select trigger not found");
  await act(async () => {
    click(trigger);
  });
  await flush();
}

const selectOptions = () =>
  [...document.querySelectorAll('[role="option"]')] as HTMLElement[];

const selectOptionTexts = () => selectOptions().map((o) => (o.textContent ?? "").trim());

async function pickOption(trigger: Element | null, text: string) {
  await openSelect(trigger);
  const option = selectOptions().find((o) => (o.textContent ?? "").includes(text));
  if (!option) {
    throw new Error(`option "${text}" not found in [${selectOptionTexts().join(" | ")}]`);
  }
  await act(async () => {
    click(option);
  });
  await flush();
}

beforeEach(async () => {
  scenario = await createScenario();
  origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const raw =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (raw.startsWith("/api") || raw.startsWith("/mcp") || raw.startsWith("http://localhost:8000")) {
      const full = raw.startsWith("/") ? `http://localhost:8000${raw}` : raw;
      return scenario.app.request(full, init);
    }
    // 出站网络边界：仅模拟上游模型服务商的 `/models` 清单。
    scenario.outbound.push(raw);
    if (raw.endsWith("/models")) {
      return jsonResponse({ data: REMOTE_MODELS.map((id) => ({ id })) });
    }
    throw new Error(`unexpected outbound request: ${raw}`);
  }) as typeof fetch;

  alertSpy = vi.fn();
  (window as any).alert = alertSpy;
  (window as any).confirm = vi.fn(() => true);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(async () => {
  unmountView();
  globalThis.fetch = origFetch;
  await scenario?.runtime.close();
  vi.restoreAllMocks();
});

/** 预置一个已入库文档的知识库（用于全局嵌入模型变更时的维度兼容提示）。 */
async function seedIndexedKnowledgeBase(s: Scenario): Promise<string> {
  const res = await s.app.request("/api/knowledge-bases", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "运维手册" }),
  });
  const kb = await res.json();
  // JSDOM 覆盖了全局 File/FormData，与 Node 的 Request 不同源：临时换回 node:buffer 的 File
  // 并直接构造标准 multipart 报文，让上传仍然走公开 HTTP 接缝。
  const boundary = "----memoria-m25-boundary";
  const content = "# 备份手册\n\ndocker compose 备份与恢复流程说明。";
  const body = [
    `--${boundary}`,
    'Content-Disposition: form-data; name="file"; filename="backup.md"',
    "Content-Type: text/markdown",
    "",
    content,
    `--${boundary}--`,
    "",
  ].join("\r\n");
  const origFile = globalThis.File;
  (globalThis as unknown as { File: typeof NodeFile }).File = NodeFile;
  let uploadRes: Response;
  try {
    uploadRes = await s.app.request(`/api/knowledge-bases/${kb.id}/documents`, {
      method: "POST",
      headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
      body,
    });
  } finally {
    (globalThis as unknown as { File: typeof origFile }).File = origFile;
  }
  expect(uploadRes.status).toBe(201);
  return kb.id;
}

describe("工单 03：Web 模型服务双栏与规格编辑、顶栏主题化选择器与深色模式", () => {
  it("双 Tab 分栏拉取自动分流 → 一键互转角色 → 内联规格编辑保存后重开不丢失 → 全局指派严格角色过滤与维度提示", async () => {
    await seedIndexedKnowledgeBase(scenario);

    renderAt(
      <Routes>
        <Route path="/settings/:tab" element={<Settings />} />
      </Routes>,
      "/settings/models",
    );
    await flush();

    expect(await waitFor(() => Boolean(buttonByText("新增服务商")))).toBe(true);
    // 尚未修改全局指派时不应出现维度兼容提示
    expect(byTestId("embedding-dimension-hint")).toBeNull();
    // 默认渠道下无已录入的向量嵌入模型：给出友好引导提示
    expect(byTestId("embedding-model-empty-hint")).toBeTruthy();
    act(() => click(buttonByText("新增服务商")));
    await flush();

    // 通信协议已升级为主题化 combobox 触发器（不再是原生 select）
    const protocolTrigger = byTestId("new-provider-protocol");
    expect(protocolTrigger).toBeTruthy();
    expect(protocolTrigger!.getAttribute("role")).toBe("combobox");
    expect(protocolTrigger!.tagName).toBe("BUTTON");

    act(() =>
      setNativeValue(
        container.querySelector('input[placeholder^="厂商名称"]') as HTMLInputElement,
        "聚合网关",
      ),
    );
    act(() =>
      setNativeValue(
        container.querySelector('input[placeholder^="Base URL"]') as HTMLInputElement,
        "https://upstream.test",
      ),
    );
    await pickOption(protocolTrigger, "OpenAI Responses");
    expect(protocolTrigger!.textContent).toContain("OpenAI Responses");

    // 从远端拉取可用模型：后端按推荐角色预分流
    act(() => click(buttonByText("从远端端点拉取可用模型")));
    expect(await waitFor(() => Boolean(byTestId("remote-candidates")))).toBe(true);
    expect(scenario.outbound.some((u) => u === "https://upstream.test/v1/models")).toBe(true);

    // 文本生成模型分栏：默认仅展示推荐为 chat 的候选
    expect(byTestId("candidate-gpt-4o")).toBeTruthy();
    expect(byTestId("candidate-deepseek-chat")).toBeTruthy();
    expect(byTestId("candidate-bge-m3")).toBeNull();
    expect(byTestId("candidate-text-embedding-3-large")).toBeNull();

    // 勾选 gpt-4o：采用拉取元数据的推荐规格（128K / 16K / 非推理）
    act(() => click(byTestId("candidate-gpt-4o")));
    await flush();
    const gptRow = byTestId("model-row-gpt-4o")!;
    expect(gptRow).toBeTruthy();
    expect((gptRow.querySelector('[data-testid="ctx-input"]') as HTMLInputElement).value).toBe(
      "128000",
    );
    expect((gptRow.querySelector('[data-testid="maxtok-input"]') as HTMLInputElement).value).toBe(
      "16384",
    );
    expect(
      gptRow.querySelector('[data-testid="reasoning-switch"]')!.getAttribute("aria-checked"),
    ).toBe("false");

    // 全选添加当前分类候选（chat 分栏不会把嵌入模型带进来）
    act(() => click(byTestId("add-all-candidates")));
    await flush();
    expect(byTestId("model-row-deepseek-chat")).toBeTruthy();
    expect(byTestId("model-row-bge-m3")).toBeNull();

    // 手动输入未知自定义对话模型：采用 128000 / 16384 / 开启思考 默认基线
    const customInput = container.querySelector(
      'input[placeholder^="手动输入文本生成模型"]',
    ) as HTMLInputElement;
    act(() => setNativeValue(customInput, "my-private-llm"));
    await flush();
    act(() => click(buttonByText("添加", customInput.parentElement!)));
    await flush();
    const privateRow = byTestId("model-row-my-private-llm")!;
    expect(privateRow).toBeTruthy();
    expect((privateRow.querySelector('[data-testid="ctx-input"]') as HTMLInputElement).value).toBe(
      "128000",
    );
    expect((privateRow.querySelector('[data-testid="maxtok-input"]') as HTMLInputElement).value).toBe(
      "16384",
    );
    expect(
      privateRow.querySelector('[data-testid="reasoning-switch"]')!.getAttribute("aria-checked"),
    ).toBe("true");

    // 切到向量嵌入分栏：仅展示推荐为 embedding 的候选
    act(() => click(byTestId("model-tab-embedding")));
    await flush();
    expect(byTestId("candidate-bge-m3")).toBeTruthy();
    expect(byTestId("candidate-nomic-embed-text")).toBeTruthy();
    expect(byTestId("candidate-gpt-4o")).toBeNull();
    // 「查看全部候选」可看到全量远端候选
    act(() => click(byTestId("toggle-candidate-filter")));
    await flush();
    expect(byTestId("candidate-gpt-4o")).toBeTruthy();
    act(() => click(byTestId("toggle-candidate-filter")));
    await flush();

    act(() => click(byTestId("add-all-candidates")));
    await flush();
    expect(byTestId("model-row-bge-m3")).toBeTruthy();
    expect(byTestId("model-row-nomic-embed-text")).toBeTruthy();
    // 向量嵌入条目仅展示模型标识与互转/移除，不展示任何对话容量或思考控件
    const embedRow = byTestId("model-row-bge-m3")!;
    expect(embedRow.querySelector('[data-testid="ctx-input"]')).toBeNull();
    expect(embedRow.querySelector('[data-testid="maxtok-input"]')).toBeNull();
    expect(embedRow.querySelector('[data-testid="reasoning-switch"]')).toBeNull();

    // 一键互转角色：文本生成 → 嵌入
    act(() => click(byTestId("model-tab-chat")));
    await flush();
    act(() => click(buttonByText("移至嵌入", byTestId("model-row-deepseek-chat")!)));
    await flush();
    expect(byTestId("model-row-deepseek-chat")).toBeNull();

    // 一键互转角色：嵌入 → 文本生成（自动补齐智能推断规格）
    act(() => click(byTestId("model-tab-embedding")));
    await flush();
    expect(byTestId("model-row-deepseek-chat")).toBeTruthy();
    act(() => click(buttonByText("移至对话", byTestId("model-row-bge-m3")!)));
    await flush();
    expect(byTestId("model-row-bge-m3")).toBeNull();
    act(() => click(byTestId("model-tab-chat")));
    await flush();
    const movedRow = byTestId("model-row-bge-m3")!;
    expect(movedRow).toBeTruthy();
    expect((movedRow.querySelector('[data-testid="ctx-input"]') as HTMLInputElement).value).toBe(
      "128000",
    );
    expect((movedRow.querySelector('[data-testid="maxtok-input"]') as HTMLInputElement).value).toBe(
      "16384",
    );
    expect(
      movedRow.querySelector('[data-testid="reasoning-switch"]')!.getAttribute("aria-checked"),
    ).toBe("true");

    // 内联规格编辑：gpt-4o 改 200K 窗口 / 32K 最大输出 / 开启思考
    const gptRow2 = byTestId("model-row-gpt-4o")!;
    act(() => click(byTestId("ctx-preset-200K", gptRow2)));
    await flush();
    act(() => click(byTestId("maxtok-preset-32K", byTestId("model-row-gpt-4o")!)));
    await flush();
    act(() => click(byTestId("reasoning-switch", byTestId("model-row-gpt-4o")!)));
    await flush();
    const gptRow3 = byTestId("model-row-gpt-4o")!;
    expect((gptRow3.querySelector('[data-testid="ctx-input"]') as HTMLInputElement).value).toBe(
      "200000",
    );
    expect((gptRow3.querySelector('[data-testid="maxtok-input"]') as HTMLInputElement).value).toBe(
      "32768",
    );
    expect(
      gptRow3.querySelector('[data-testid="reasoning-switch"]')!.getAttribute("aria-checked"),
    ).toBe("true");

    // 保存渠道：完整持久化结构化模型条目
    act(() => click(byTestId("save-new-provider")));
    expect(await waitFor(() => (container.textContent ?? "").includes("对话模型 (3)"))).toBe(true);
    const pageText = container.textContent ?? "";
    expect(pageText).toContain("嵌入模型 (3)");
    expect(pageText).toContain("200K");
    expect(alertSpy).not.toHaveBeenCalled();

    // 重新打开编辑弹窗：自定义窗口 / 最大输出 / 思考开关完好保留
    const providerCard = [...container.querySelectorAll('[data-testid^="provider-card-"]')].find(
      (d) => d.textContent?.includes("聚合网关"),
    )!;
    expect(providerCard).toBeTruthy();
    act(() => click(buttonByText("编辑", providerCard)));
    await flush();
    const reopenedRow = byTestId("model-row-gpt-4o")!;
    expect(reopenedRow).toBeTruthy();
    expect((reopenedRow.querySelector('[data-testid="ctx-input"]') as HTMLInputElement).value).toBe(
      "200000",
    );
    expect(
      (reopenedRow.querySelector('[data-testid="maxtok-input"]') as HTMLInputElement).value,
    ).toBe("32768");
    expect(
      reopenedRow.querySelector('[data-testid="reasoning-switch"]')!.getAttribute("aria-checked"),
    ).toBe("true");
    // 编辑弹窗的通信协议同样是主题化 combobox
    expect(byTestId("edit-provider-protocol")!.getAttribute("role")).toBe("combobox");
    act(() => click(byTestId("cancel-edit-provider")));
    await flush();

    // 全局指派：对话模型下拉框仅展示所选渠道的 chat 模型
    const providersRes = await scenario.app.request("/api/providers");
    const providers = await providersRes.json();
    const newProvider = providers.find((p: any) => p.name === "聚合网关");
    expect(newProvider).toBeTruthy();

    await pickOption(byTestId("chat-provider-select"), "聚合网关");
    await openSelect(byTestId("chat-model-select"));
    const chatOptions = selectOptionTexts();
    expect(chatOptions.some((t) => t.includes("gpt-4o"))).toBe(true);
    expect(chatOptions.some((t) => t.includes("bge-m3"))).toBe(true);
    expect(chatOptions.some((t) => t.includes("text-embedding-3-large"))).toBe(false);
    expect(chatOptions.some((t) => t.includes("nomic-embed-text"))).toBe(false);
    act(() => click(selectOptions().find((o) => (o.textContent ?? "").includes("gpt-4o"))!));
    await flush();

    // 向量嵌入模型下拉框仅展示所选渠道的 embedding 模型
    await pickOption(byTestId("embedding-provider-select"), "聚合网关");
    await openSelect(byTestId("embedding-model-select"));
    const embedOptions = selectOptionTexts();
    expect(embedOptions.some((t) => t.includes("text-embedding-3-large"))).toBe(true);
    expect(embedOptions.some((t) => t.includes("nomic-embed-text"))).toBe(true);
    expect(embedOptions.some((t) => t.includes("gpt-4o"))).toBe(false);
    expect(embedOptions.some((t) => t.includes("bge-m3"))).toBe(false);

    // 已有知识库文档且修改了全局嵌入模型 → 出现非阻塞维度兼容提示
    act(() => click(selectOptions().find((o) => (o.textContent ?? "").includes("nomic-embed-text"))!));
    await flush();
    expect(await waitFor(() => Boolean(byTestId("embedding-dimension-hint")))).toBe(true);
    expect(byTestId("embedding-dimension-hint")!.textContent).toContain("全文检索");

    // 保存全局指派：嵌入渠道与模型独立持久化
    act(() => click(byTestId("save-assignments")));
    await flush();
    await flush();
    const settingsRes = await scenario.app.request("/api/settings");
    const saved = await settingsRes.json();
    expect(saved.default_provider).toBe(newProvider.id);
    expect(saved.llm_model).toBe("gpt-4o");
    expect(saved.embedding_provider).toBe(newProvider.id);
    expect(saved.embedding_model).toBe("nomic-embed-text");
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it("会话顶栏主题化分组模型选择器按渠道分组展示窗口标签、不含嵌入模型，并在非思考模型上禁用低/中/高思考档位", async () => {
    const created = await scenario.app.request("/api/providers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "测试聚合网关",
        protocol: "openai-completions",
        baseUrl: "https://upstream.test",
        apiKey: "sk-test",
        enabled: true,
        models: [
          {
            id: "chat-alpha",
            name: "Alpha 对话",
            role: "chat",
            reasoning: true,
            contextWindow: 128000,
            maxTokens: 16384,
          },
          {
            id: "chat-beta",
            name: "Beta 非推理",
            role: "chat",
            reasoning: false,
            contextWindow: 200000,
            maxTokens: 8192,
          },
          {
            id: "vendor::chat-delta",
            name: "Delta 双冒号",
            role: "chat",
            reasoning: true,
            contextWindow: 64000,
            maxTokens: 8192,
          },
          { id: "embed-gamma", name: "Gamma 嵌入", role: "embedding" },
        ],
      }),
    });
    expect(created.status).toBe(201);
    const provider = await created.json();

    const patched = await scenario.app.request("/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        default_provider: provider.id,
        llm_model: "chat-alpha",
        embedding_provider: provider.id,
        embedding_model: "embed-gamma",
      }),
    });
    expect(patched.status).toBe(200);

    renderAt(
      <Routes>
        <Route path="/agentic-chat" element={<AgenticChat />} />
      </Routes>,
      "/agentic-chat",
    );
    await flush();

    const trigger = () =>
      container.querySelector('[data-testid="model-selector-trigger"]') as HTMLElement | null;

    expect(
      await waitFor(() => trigger()?.getAttribute("data-value") === `${provider.id}::chat-alpha`),
    ).toBe(true);

    // 顶栏不再有原生 select，触发器具名 combobox 并展示紧凑「渠道: 模型」
    expect(container.querySelectorAll("select").length).toBe(0);
    expect(trigger()!.getAttribute("role")).toBe("combobox");
    expect(trigger()!.textContent).toContain("测试聚合网关: Alpha 对话");

    await openSelect(trigger());
    // 按渠道分组展示文本生成模型，选项右侧标注上下文窗口容量
    const groupLabels = [...document.querySelectorAll('[data-testid="model-select-group-label"]')].map(
      (el) => (el.textContent ?? "").trim(),
    );
    expect(groupLabels).toContain("测试聚合网关");
    const optionTexts = selectOptionTexts();
    expect(optionTexts.some((t) => t.includes("Alpha 对话") && t.includes("128K"))).toBe(true);
    expect(optionTexts.some((t) => t.includes("Beta 非推理") && t.includes("200K"))).toBe(true);
    // 绝不包含同渠道下的向量嵌入模型
    expect(optionTexts.some((t) => t.includes("embed-gamma") || t.includes("Gamma 嵌入"))).toBe(
      false,
    );

    const thinkingButton = (label: string) =>
      [...container.querySelectorAll("button")].find(
        (b) => (b.textContent ?? "").trim() === label,
      ) as HTMLButtonElement | undefined;

    // 支持思考的模型：低/中/高可点击
    expect(thinkingButton("低")!.disabled).toBe(false);
    expect(thinkingButton("中")!.disabled).toBe(false);
    expect(thinkingButton("高")!.disabled).toBe(false);

    // 切换到 reasoning === false 的模型：思考深度自动切为「关」且其余档位禁用
    await openSelect(trigger());
    const betaOption = selectOptions().find((o) => (o.textContent ?? "").includes("Beta 非推理"))!;
    await act(async () => {
      click(betaOption);
    });
    await flush();
    expect(
      await waitFor(() => trigger()?.getAttribute("data-value") === `${provider.id}::chat-beta`),
    ).toBe(true);
    expect(trigger()!.textContent).toContain("测试聚合网关: Beta 非推理");
    expect(thinkingButton("关")!.getAttribute("aria-pressed")).toBe("true");
    expect(thinkingButton("低")!.disabled).toBe(true);
    expect(thinkingButton("中")!.disabled).toBe(true);
    expect(thinkingButton("高")!.disabled).toBe(true);
    expect(thinkingButton("低")!.getAttribute("title")).toContain("思考");

    // 切回支持思考的模型：档位恢复可点击
    await openSelect(trigger());
    const alphaOption = selectOptions().find((o) => (o.textContent ?? "").includes("Alpha 对话"))!;
    await act(async () => {
      click(alphaOption);
    });
    await flush();
    expect(
      await waitFor(() => trigger()?.getAttribute("data-value") === `${provider.id}::chat-alpha`),
    ).toBe(true);
    expect(thinkingButton("低")!.disabled).toBe(false);
    expect(thinkingButton("高")!.disabled).toBe(false);

    // 模型标识自身含 `::` 时也能无损选中，不得被截断
    await openSelect(trigger());
    const deltaOption = selectOptions().find((o) => (o.textContent ?? "").includes("Delta 双冒号"))!;
    await act(async () => {
      click(deltaOption);
    });
    await flush();
    expect(
      await waitFor(
        () => trigger()?.getAttribute("data-value") === `${provider.id}::vendor::chat-delta`,
      ),
    ).toBe(true);
    expect(trigger()!.textContent).toContain("Delta 双冒号");
  });

  it("全局指派：选定非思考对话模型时默认思考深度锁定为关闭并置灰禁用，切回支持思考模型后恢复", async () => {
    const created = await scenario.app.request("/api/providers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "思考联动渠道",
        protocol: "openai-completions",
        baseUrl: "https://upstream.test",
        apiKey: "sk-test",
        enabled: true,
        models: [
          {
            id: "chat-think",
            name: "Think 模型",
            role: "chat",
            reasoning: true,
            contextWindow: 128000,
            maxTokens: 16384,
          },
          {
            id: "chat-plain",
            name: "Plain 模型",
            role: "chat",
            reasoning: false,
            contextWindow: 128000,
            maxTokens: 8192,
          },
        ],
      }),
    });
    const provider = await created.json();
    await scenario.app.request("/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ default_provider: provider.id, llm_model: "chat-plain" }),
    });

    renderAt(
      <Routes>
        <Route path="/settings/:tab" element={<Settings />} />
      </Routes>,
      "/settings/models",
    );
    await flush();

    const thinkingTrigger = () => byTestId("default-thinking-select");
    expect(
      await waitFor(() => (byTestId("chat-model-select")?.textContent ?? "").includes("Plain 模型")),
    ).toBe(true);
    expect(thinkingTrigger()!.disabled).toBe(true);
    expect(thinkingTrigger()!.textContent).toContain("关闭思考");
    expect(byTestId("thinking-disabled-hint")).toBeTruthy();

    // 切回支持思考的模型：默认思考深度恢复可编辑
    await pickOption(byTestId("chat-model-select"), "Think 模型");
    expect(await waitFor(() => thinkingTrigger()!.disabled === false)).toBe(true);
    expect(byTestId("thinking-disabled-hint")).toBeNull();
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it("手动录入与角色互转按模型家族推断规格，且「全选添加」不覆盖已录入模型的自定义规格", async () => {
    renderAt(
      <Routes>
        <Route path="/settings/:tab" element={<Settings />} />
      </Routes>,
      "/settings/models",
    );
    await flush();

    expect(await waitFor(() => Boolean(buttonByText("新增服务商")))).toBe(true);
    act(() => click(buttonByText("新增服务商")));
    await flush();
    act(() =>
      setNativeValue(
        container.querySelector('input[placeholder^="厂商名称"]') as HTMLInputElement,
        "家族推断网关",
      ),
    );
    act(() =>
      setNativeValue(
        container.querySelector('input[placeholder^="Base URL"]') as HTMLInputElement,
        "https://upstream.test",
      ),
    );

    // 手动录入 deepseek-chat：按模型家族填入 64K / 8K / 非推理
    const chatInput = container.querySelector(
      'input[placeholder^="手动输入文本生成模型"]',
    ) as HTMLInputElement;
    act(() => setNativeValue(chatInput, "deepseek-chat"));
    await flush();
    act(() => click(buttonByText("添加", chatInput.parentElement!)));
    await flush();
    const manualRow = byTestId("model-row-deepseek-chat")!;
    expect((manualRow.querySelector('[data-testid="ctx-input"]') as HTMLInputElement).value).toBe(
      "65536",
    );
    expect((manualRow.querySelector('[data-testid="maxtok-input"]') as HTMLInputElement).value).toBe(
      "8192",
    );
    expect(
      manualRow.querySelector('[data-testid="reasoning-switch"]')!.getAttribute("aria-checked"),
    ).toBe("false");

    // 自定义窗口与最大输出后，远端「全选添加」不得覆盖已录入条目
    act(() => click(byTestId("ctx-preset-32K", byTestId("model-row-deepseek-chat")!)));
    await flush();
    act(() => click(byTestId("maxtok-preset-4K", byTestId("model-row-deepseek-chat")!)));
    await flush();
    act(() => click(buttonByText("从远端端点拉取可用模型")));
    expect(await waitFor(() => Boolean(byTestId("remote-candidates")))).toBe(true);
    act(() => click(byTestId("add-all-candidates")));
    await flush();
    const keptRow = byTestId("model-row-deepseek-chat")!;
    expect((keptRow.querySelector('[data-testid="ctx-input"]') as HTMLInputElement).value).toBe(
      "32768",
    );
    expect((keptRow.querySelector('[data-testid="maxtok-input"]') as HTMLInputElement).value).toBe(
      "4096",
    );
    // 新候选仍按推荐规格录入
    const gptRow = byTestId("model-row-gpt-4o")!;
    expect(gptRow).toBeTruthy();
    expect((gptRow.querySelector('[data-testid="ctx-input"]') as HTMLInputElement).value).toBe(
      "128000",
    );

    // 向量嵌入分栏手动录入后点击「移至对话」：同样按模型家族推断规格
    act(() => click(byTestId("model-tab-embedding")));
    await flush();
    const embedInput = container.querySelector(
      'input[placeholder^="手动输入向量嵌入模型"]',
    ) as HTMLInputElement;
    act(() => setNativeValue(embedInput, "claude-sonnet-4-5"));
    await flush();
    act(() => click(buttonByText("添加", embedInput.parentElement!)));
    await flush();
    act(() => click(buttonByText("移至对话", byTestId("model-row-claude-sonnet-4-5")!)));
    await flush();
    act(() => click(byTestId("model-tab-chat")));
    await flush();
    const movedRow = byTestId("model-row-claude-sonnet-4-5")!;
    expect((movedRow.querySelector('[data-testid="ctx-input"]') as HTMLInputElement).value).toBe(
      "200000",
    );
    expect((movedRow.querySelector('[data-testid="maxtok-input"]') as HTMLInputElement).value).toBe(
      "64000",
    );
    expect(
      movedRow.querySelector('[data-testid="reasoning-switch"]')!.getAttribute("aria-checked"),
    ).toBe("true");
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it("切换对话渠道至暂无 chat 模型的渠道时清空所选模型并避免跨渠道误补录", async () => {
    const createdChat = await scenario.app.request("/api/providers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "对话渠道 A",
        protocol: "openai-completions",
        baseUrl: "https://a.test",
        apiKey: "sk-a",
        enabled: true,
        models: [
          {
            id: "chat-alpha",
            name: "Alpha 对话",
            role: "chat",
            reasoning: true,
            contextWindow: 128000,
            maxTokens: 16384,
          },
        ],
      }),
    });
    const providerA = await createdChat.json();
    const createdEmbed = await scenario.app.request("/api/providers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "嵌入渠道 B",
        protocol: "openai-completions",
        baseUrl: "https://b.test",
        apiKey: "sk-b",
        enabled: true,
        models: [{ id: "embed-only", name: "嵌入模型", role: "embedding" }],
      }),
    });
    const providerB = await createdEmbed.json();
    await scenario.app.request("/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ default_provider: providerA.id, llm_model: "chat-alpha" }),
    });

    renderAt(
      <Routes>
        <Route path="/settings/:tab" element={<Settings />} />
      </Routes>,
      "/settings/models",
    );
    await flush();
    expect(
      await waitFor(() => (byTestId("chat-model-select")?.textContent ?? "").includes("Alpha 对话")),
    ).toBe(true);

    await pickOption(byTestId("chat-provider-select"), "嵌入渠道 B");
    // 新渠道下暂无文本生成模型：清空旧渠道模型 ID 并给出引导提示
    expect(byTestId("chat-model-empty-hint")).toBeTruthy();
    const modelInput = container.querySelector('input[placeholder="输入模型 ID"]') as HTMLInputElement;
    expect(modelInput.value).toBe("");

    act(() => click(byTestId("save-assignments")));
    await flush();
    await flush();

    const providers = await (await scenario.app.request("/api/providers")).json();
    const savedB = providers.find((p: any) => p.id === providerB.id);
    // 绝不把旧渠道的 chat-alpha 误补录进新渠道
    expect(savedB.models.map((m: any) => m.id)).toEqual(["embed-only"]);
    const saved = await (await scenario.app.request("/api/settings")).json();
    expect(saved.default_provider).toBe(providerB.id);
    expect(alertSpy).not.toHaveBeenCalled();
  });
});
