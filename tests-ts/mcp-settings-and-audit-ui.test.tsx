// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoriaAgentRuntime } from "../src/agent/runtime.ts";
import { AppDatabase } from "../src/db/database.ts";
import { createApp } from "../src/server/app.ts";

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const { default: Settings } = await import("../web/src/pages/Settings.tsx");
const { default: Logs } = await import("../web/src/pages/Logs.tsx");

interface Scenario {
  db: AppDatabase;
  runtime: MemoriaAgentRuntime;
  app: ReturnType<typeof createApp>;
  executed: string[];
  prodHostId: string;
  nasHostId: string;
}

let scenario: Scenario;
let root: Root | null = null;
let container: HTMLDivElement;
let client: QueryClient;
let origFetch: typeof globalThis.fetch;
let clipboardWriteText: ReturnType<typeof vi.fn>;

const flush = async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
};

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

function setSelectValue(el: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function click(el: Element | null) {
  if (!el) throw new Error("click target not found");
  (el as HTMLElement).click();
}

function buttonByText(text: string, scope: ParentNode = container): HTMLButtonElement | null {
  return (
    ([...scope.querySelectorAll("button")].find((b) =>
      b.textContent?.includes(text),
    ) as HTMLButtonElement) ?? null
  );
}

async function waitFor(predicate: () => boolean, timeout = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (predicate()) return true;
    await flush();
  }
  return false;
}

async function createScenario(): Promise<Scenario> {
  const db = new AppDatabase(":memory:");
  const executed: string[] = [];
  const runtime = await MemoriaAgentRuntime.create({
    db,
    hostRunner: async (_host, cmd) => {
      executed.push(cmd);
      return { exitCode: 0, stdout: `OK: ${cmd}`, stderr: "" };
    },
  });
  const app = createApp(runtime);
  const prod = runtime.hostManager.createHost({
    name: "prod-api",
    host: "203.0.113.10",
    port: 22222,
    username: "deploy",
    auth_type: "password",
    credential: "secret",
    security_profile: "guarded",
    tags: ["prod"],
  });
  const nas = runtime.hostManager.createHost({
    name: "nas-home",
    host: "203.0.113.20",
    port: 22222,
    username: "ops",
    auth_type: "password",
    credential: "secret",
    security_profile: "observe_only",
    tags: ["nas"],
  });
  return { db, runtime, app, executed, prodHostId: prod.id, nasHostId: nas.id };
}

async function mcpCall(
  name: string,
  args: Record<string, unknown>,
  token: string,
): Promise<{ status: number; json: any; text: string }> {
  const res = await scenario.app.request("/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "call_1",
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const raw = await res.text();
  let json: any = null;
  try {
    json = raw ? JSON.parse(raw) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text: String(json?.result?.content?.[0]?.text ?? "") };
}

beforeEach(async () => {
  scenario = await createScenario();
  origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const full = raw.startsWith("/") ? `http://localhost:8000${raw}` : raw;
    return scenario.app.request(full, init);
  }) as typeof fetch;

  clipboardWriteText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: clipboardWriteText },
    configurable: true,
  });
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

describe("工单03：系统设置 MCP 接入与主机审计联动（全栈 HTTP 接缝）", () => {
  it("凭证创建一次性明文 → 关闭清除 → 在线编辑范围实时生效 → 吊销 → 日志 MCP 通道筛选展示凭证归属", async () => {
    renderAt(
      <Routes>
        <Route path="/settings/:tab" element={<Settings />} />
      </Routes>,
      "/settings/mcp",
    );
    await flush();

    // 系统设置导航新增 MCP 接入 Tab，并保留既有 tabs
    expect(buttonByText("MCP 接入")).toBeTruthy();
    expect(buttonByText("QQ 机器人")).toBeTruthy();
    expect(buttonByText("主机运维")).toBeTruthy();
    expect(await waitFor(() => (container.textContent ?? "").includes("MCP 通道安全边界"))).toBe(
      true,
    );

    const pageText = container.textContent ?? "";
    expect(pageText).toContain("只读查日志");
    expect(pageText).toContain("全权自治");
    expect(pageText).toContain("标准受控");
    // 主机多选列表加载真实已登记受控主机并展示画像徽章
    expect(await waitFor(() => (container.textContent ?? "").includes("prod-api"))).toBe(true);
    expect(container.textContent).toContain("nas-home");
    expect(container.textContent).toContain("只读观测");

    // 默认 subset 模式；未填名称/未选主机时禁用提交并给出校验提示
    const subsetRadio = container.querySelector(
      'input[type="radio"][name="mcp-create-scope"][value="subset"]',
    ) as HTMLInputElement | null;
    expect(subsetRadio?.checked).toBe(true);
    expect(container.textContent).toContain("请至少勾选 1 台受控主机");

    const nameInput = container.querySelector(
      'input[placeholder*="凭证名称"]',
    ) as HTMLInputElement | null;
    expect(nameInput).toBeTruthy();
    act(() => setNativeValue(nameInput!, "主力开发机凭证"));
    await flush();
    const createBtn = buttonByText("创建凭证");
    expect(createBtn?.disabled).toBe(true);

    const prodCheckbox = container.querySelector(
      `input[type="checkbox"][value="${scenario.prodHostId}"]`,
    ) as HTMLInputElement | null;
    expect(prodCheckbox).toBeTruthy();
    act(() => click(prodCheckbox));
    await flush();
    expect(createBtn?.disabled).toBe(false);
    act(() => click(createBtn));

    // 创建成功：一次性明文与 MCP 配置片段展示
    expect(
      await waitFor(() => Boolean(container.querySelector('[data-testid="mcp-plaintext-token"]'))),
    ).toBe(true);
    const dialog = container.querySelector('[data-testid="mcp-created-dialog"]') as HTMLElement;
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain("此密钥仅展示一次");
    expect(dialog.textContent).toContain("关闭后无法再次查看完整明文");

    const token = (
      container.querySelector('[data-testid="mcp-plaintext-token"]')!.textContent ?? ""
    ).trim();
    expect(token).toMatch(/^mem_mcp_/);

    const snippetEl = container.querySelector(
      '[data-testid="mcp-config-snippet"]',
    ) as HTMLElement | null;
    expect(snippetEl).toBeTruthy();
    const snippetText = snippetEl!.textContent ?? "";
    const parsed = JSON.parse(snippetText);
    const serverCfg = parsed.mcpServers["memoria-hosts"];
    expect(serverCfg.url).toBe(`${window.location.origin}/mcp`);
    expect(serverCfg.headers.Authorization).toBe(`Bearer ${token}`);
    expect(snippetText).toContain(`${window.location.origin}/mcp`);

    // 一键复制明文 Token 与配置片段
    act(() => click(buttonByText("复制明文 Token", dialog)));
    await flush();
    expect(clipboardWriteText).toHaveBeenCalledWith(token);
    act(() => click(buttonByText("复制 MCP 配置", dialog)));
    await flush();
    expect(clipboardWriteText).toHaveBeenLastCalledWith(snippetText);

    // 关闭后明文从组件状态与界面彻底清除
    const closeBtn = buttonByText("关闭", dialog);
    act(() => click(closeBtn));
    await flush();
    expect(container.querySelector('[data-testid="mcp-created-dialog"]')).toBeNull();
    expect(container.textContent).not.toContain(token);
    expect(container.querySelector('[data-testid="mcp-plaintext-token"]')).toBeNull();

    // 已签发凭证列表：名称、掩码前缀、绑定主机别名
    const listEl = container.querySelector(
      '[data-testid="mcp-credentials-list"]',
    ) as HTMLElement | null;
    expect(listEl).toBeTruthy();
    expect(await waitFor(() => (listEl!.textContent ?? "").includes("主力开发机凭证"))).toBe(true);
    expect(listEl!.textContent).toContain("mem_mcp_");
    expect(listEl!.textContent).toContain("****");
    expect(listEl!.textContent).toContain("prod-api");
    expect(listEl!.textContent).not.toContain("nas-home");
    expect(listEl!.textContent).not.toContain(token);
    // 标准配置模板含占位符
    expect(container.textContent).toContain("<YOUR_MCP_TOKEN>");

    // 初始 subset 范围：/mcp 可见 prod-api，不可见 nas-home
    const initialVisible = await mcpCall("list_hosts", {}, token);
    expect(initialVisible.status).toBe(200);
    expect(initialVisible.text).toContain("prod-api");
    expect(initialVisible.text).not.toContain("nas-home");

    // 在线编辑凭证名称与可见主机范围（不轮换令牌）
    await waitFor(() => Boolean(buttonByText("编辑", listEl!)));
    act(() => click(buttonByText("编辑", listEl!)));
    await flush();
    const editForm = container.querySelector('[data-testid="mcp-edit-form"]') as HTMLElement | null;
    expect(editForm).toBeTruthy();
    const editNameInput = editForm!.querySelector(
      'input[placeholder*="凭证名称"]',
    ) as HTMLInputElement | null;
    expect(editNameInput).toBeTruthy();
    act(() => setNativeValue(editNameInput!, "主力开发机凭证-改"));
    const editNasCheckbox = editForm!.querySelector(
      `input[type="checkbox"][value="${scenario.nasHostId}"]`,
    ) as HTMLInputElement | null;
    expect(editNasCheckbox).toBeTruthy();
    act(() => click(editNasCheckbox));
    await flush();
    act(() => click(buttonByText("保存修改", editForm!)));

    expect(
      await waitFor(() => (listEl!.textContent ?? "").includes("主力开发机凭证-改")),
    ).toBe(true);
    expect(listEl!.textContent).toContain("prod-api");
    expect(listEl!.textContent).toContain("nas-home");

    // 同一令牌实时生效：/mcp 目录现已包含 nas-home
    const updatedVisible = await mcpCall("list_hosts", {}, token);
    expect(updatedVisible.status).toBe(200);
    expect(updatedVisible.text).toContain("prod-api");
    expect(updatedVisible.text).toContain("nas-home");

    // 通过 /mcp 触发一次真实工具调用并写入主机操作审计
    const readLog = await mcpCall(
      "host_read_log",
      { host_id: scenario.prodHostId, path: "/var/log/app.log", lines: 20 },
      token,
    );
    expect(readLog.status).toBe(200);
    expect(readLog.json.result.isError).toBe(false);
    expect(scenario.executed.some((cmd) => cmd.includes("tail -n 20"))).toBe(true);

    // 吊销凭证后列表清空且 /mcp 立即 401
    act(() => click(buttonByText("吊销", listEl!)));
    expect(
      await waitFor(() => (listEl!.textContent ?? "").includes("尚未签发任何外部接入凭证")),
    ).toBe(true);
    const revoked = await mcpCall("list_hosts", {}, token);
    expect(revoked.status).toBe(401);

    // 日志 -> 主机审计：通道筛选新增 MCP 通道，展示通道标签与凭证归属
    unmountView();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderAt(
      <Routes>
        <Route path="/logs" element={<Logs />} />
      </Routes>,
      "/logs",
    );
    await flush();
    await flush();
    expect(container.textContent).toContain("主机审计");

    const channelSelect = [...container.querySelectorAll("select")].find((s) =>
      [...s.options].some((o) => (o.textContent ?? "").trim() === "全部通道"),
    ) as HTMLSelectElement | undefined;
    expect(channelSelect).toBeTruthy();
    const channelOptions = [...channelSelect!.options].map((o) => (o.textContent ?? "").trim());
    expect(channelOptions).toEqual(["全部通道", "Web 控制台", "QQ 私聊", "MCP 通道"]);
    expect(channelSelect!.querySelector('option[value="mcp"]')).toBeTruthy();

    act(() => setSelectValue(channelSelect!, "mcp"));
    expect(await waitFor(() => Boolean(container.querySelector("table")))).toBe(true);
    expect(
      await waitFor(() => (container.textContent ?? "").includes("tail -n 20 /var/log/app.log")),
    ).toBe(true);

    const auditRow = [...container.querySelectorAll("tbody tr")].find((r) =>
      r.textContent?.includes("tail -n 20 /var/log/app.log"),
    );
    expect(auditRow).toBeTruthy();
    expect(auditRow!.textContent).toContain("MCP 通道");
    expect(auditRow!.textContent).toContain("prod-api");
    expect(auditRow!.textContent).toContain("只读查询");
    expect(auditRow!.textContent).toContain("自动放行");

    act(() => click(auditRow!));
    await flush();
    const detailsText = container.textContent ?? "";
    expect(detailsText).toContain("凭证归属");
    expect(detailsText).toContain("主力开发机凭证-改");
  });
});
