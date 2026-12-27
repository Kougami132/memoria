// 推理轮次相关的 Web 工作台集成测试共用骨架：挂载 AgenticChat、驱动公开交互、按可访问语义查询。
// 四个测试文件（工单 01~04 与 m26）共用同一份实现，避免逐字复制导致漂移。
import { expect, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { BrowserRouter, MemoryRouter, Route, Routes } from "react-router-dom";
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as api from "@/api";
import { AgenticChat } from "../../web/src/pages/AgenticChat.tsx";

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** 当前用例挂载的页面容器；`mount` 每次替换，测试直接按可见内容查询。 */
export let container: HTMLDivElement;

let root: Root | null = null;
let activeRuntime: { close(): Promise<void> } | null = null;
let activeReleases: Array<() => void> = [];
let restoreFetch: (() => void) | null = null;

/** 登记用例运行期资源：结束时统一恢复网络边界、放行闸门并关闭运行时。 */
export function trackHarnessResources(resources: {
  runtime?: { close(): Promise<void> };
  restoreFetch?: () => void;
  releases?: Array<() => void>;
}) {
  if (resources.runtime) activeRuntime = resources.runtime;
  if (resources.restoreFetch) restoreFetch = resources.restoreFetch;
  if (resources.releases) activeReleases = resources.releases;
}

function chatRoutes() {
  return (
    <Routes>
      <Route path="/agentic-chat/:sessionId" element={<AgenticChat />} />
      <Route path="/agentic-chat" element={<AgenticChat />} />
    </Routes>
  );
}

function renderApp(router: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<QueryClientProvider client={client}>{router}</QueryClientProvider>);
  });
}

export function mount(path: string) {
  renderApp(<MemoryRouter initialEntries={[path]}>{chatRoutes()}</MemoryRouter>);
}

/**
 * 真实 `BrowserRouter` 挂载：地址切换走真实 history + react-router v7 的 `startTransition`，
 * 与线上「新会话首次提交后自动切地址」的地址与路由提交时序一致。
 */
export function mountBrowser(path: string) {
  window.history.replaceState({}, "", path);
  renderApp(<BrowserRouter>{chatRoutes()}</BrowserRouter>);
}

export function unmount() {
  act(() => root?.unmount());
  root = null;
  container?.remove();
}

/** `afterEach` 统一收尾：卸载页面、恢复 fetch、放行闸门、关闭运行时并还原 mock。 */
export async function cleanupHarness() {
  unmount();
  restoreFetch?.();
  restoreFetch = null;
  for (const release of activeReleases) release();
  activeReleases = [];
  const runtime = activeRuntime;
  activeRuntime = null;
  if (runtime) await runtime.close();
  vi.restoreAllMocks();
}

export const flush = async (ms = 0) => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
};

export async function waitFor(check: () => boolean, timeout = 8000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (check()) return true;
    await flush(15);
  }
  return check();
}

export async function click(el: HTMLElement | null | undefined) {
  expect(el).toBeTruthy();
  await act(async () => {
    el!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

export async function typeInto(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

export async function submitMainForm() {
  const form = container.querySelector("form")!;
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await flush();
}

/** 消息区的可访问语义定位：不依赖样式类名或特定容器层级。 */
export const messageLog = () => container.querySelector('[role="log"]') as HTMLElement | null;

export const processCard = () =>
  container.querySelector('[data-testid="process-card"]') as HTMLElement | null;

export const processCards = () =>
  [...container.querySelectorAll('[data-testid="process-card"]')] as HTMLElement[];

/** 只取过程总卡内的顶层分段（不含子智能体工具卡内部的嵌套分段）。 */
export const processSegments = () =>
  [
    ...(processCard()?.querySelectorAll(
      '[data-testid="process-card-body"] > [data-testid="process-segment"]',
    ) ?? []),
  ] as HTMLElement[];

export const roundHeaders = (rootEl: ParentNode | null) =>
  [...(rootEl?.querySelectorAll('[data-testid="process-round-header"]') ?? [])] as HTMLElement[];

export const roundHeaderOf = (segment: HTMLElement | null | undefined) =>
  (segment?.querySelector('[data-testid="process-round-header"]') as HTMLElement | null) ?? null;

/** 分段之间的分隔线（并列分段数为 N 时有 N-1 条）。 */
export const segmentDividers = (scope: ParentNode | null = processCard()) =>
  [...(scope?.querySelectorAll('[data-testid="process-segment-divider"]') ?? [])] as HTMLElement[];

/** 断言不存在「查看更早的 N 轮」分组入口：每轮标题都按时间顺序直接可见。 */
export function expectNoEarlierGroup(scope: ParentNode | null = processCard()) {
  expect(scope?.textContent ?? "").not.toContain("更早");
}

/** 顶层可见轮次自身的标题行。 */
export const segmentHeaderTexts = () =>
  processSegments().map((segment) => roundHeaderOf(segment)?.textContent ?? "");

export const answerBubbles = () =>
  [...container.querySelectorAll('[data-testid="assistant-answer"]')] as HTMLElement[];

export const buttonByText = (text: string) =>
  ([...container.querySelectorAll("button")].find((b) => b.textContent?.includes(text)) ??
    null) as HTMLElement | null;

/**
 * 按可见文案点击最内层文本节点：用于整行可点但没有按钮语义的列表项
 * （点击事件会冒泡到行级处理器），不依赖标签名或父级层级。
 */
export async function clickByVisibleText(text: string, scope: ParentNode = container) {
  const target = ([...scope.querySelectorAll("*")].find(
    (el) => el.childElementCount === 0 && el.textContent?.trim() === text,
  ) ?? null) as HTMLElement | null;
  expect(target).toBeTruthy();
  await click(target);
}

export const approvalCard = () =>
  container.querySelector('[data-testid="approval-card"]') as HTMLElement | null;

export async function openProcessCard() {
  const card = processCard()!;
  if (!card.querySelector('[data-testid="process-card-body"]')) {
    await click(card.querySelector('[data-testid="process-card-toggle"]') as HTMLElement);
  }
}

/** 按用户路径展开某轮详情：只有当前轮默认展开，其余轮次需点开自己的标题行。 */
export async function expandRound(segment: HTMLElement | null | undefined) {
  const header = roundHeaderOf(segment);
  if (header?.getAttribute("aria-expanded") === "false") await click(header);
}

/** 按用户路径逐轮点开所有收起的轮次标题（已结束回答重开时每轮默认收起）。 */
export async function expandAllRounds(scope: ParentNode | null = container) {
  for (const header of roundHeaders(scope)) {
    if (header.getAttribute("aria-expanded") === "false") await click(header);
  }
}

export function thinkingBlocks(scope: ParentNode = container) {
  return [...scope.querySelectorAll('[data-testid="process-thinking"]')] as HTMLElement[];
}

export const thinkingBlockIn = (scope: ParentNode) =>
  scope.querySelector('[data-testid="process-thinking"]') as HTMLElement | null;

export const thinkingToggleIn = (block: HTMLElement | null) =>
  (block?.querySelector('[data-testid="process-thinking-toggle"]') as HTMLElement | null) ?? null;

export const thinkingFullIn = (block: HTMLElement | null) =>
  (block?.querySelector('[data-testid="process-thinking-full"]') as HTMLElement | null) ?? null;

export const thinkingPreviewIn = (block: HTMLElement | null) =>
  (block?.querySelector('[data-testid="process-thinking-preview"]') as HTMLElement | null) ?? null;

/** 让滚动容器的 scrollTop 行为可控（jsdom 无布局）。 */
export function mockScrollBox(el: HTMLElement, metrics: { scrollHeight: number; clientHeight: number }) {
  Object.defineProperty(el, "scrollHeight", {
    configurable: true,
    get: () => metrics.scrollHeight,
  });
  Object.defineProperty(el, "clientHeight", {
    configurable: true,
    get: () => metrics.clientHeight,
  });
  let top = 0;
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (v: number) => {
      top = v;
    },
  });
  return {
    setScrollTop: (v: number) => {
      top = v;
    },
    dispatchScroll: async (bubbles = false) => {
      await act(async () => {
        el.dispatchEvent(new Event("scroll", { bubbles }));
      });
    },
  };
}

/** 只替换会话/设置等只读接口，让页面渲染给定的历史消息。 */
export function mockSessions(messages: any[] | (() => Promise<any[]>), title = "推理轮次") {
  vi.spyOn(api, "listAgentSessions").mockResolvedValue([
    { id: "s1", title, thinkingLevel: "medium", scope: undefined } as any,
  ]);
  vi.spyOn(api, "listAvailableModels").mockResolvedValue([]);
  vi.spyOn(api, "listKBs").mockResolvedValue([]);
  vi.spyOn(api, "listHosts").mockResolvedValue([]);
  vi.spyOn(api, "getSettings").mockResolvedValue({
    llm_model: "faux-reasoner",
    default_provider: "faux",
  } as any);
  const resolver = typeof messages === "function" ? messages : async () => messages;
  vi.spyOn(api, "getAgentMessages").mockImplementation(() => resolver() as any);
}

/**
 * 可控流：把 `streamAgentChat` 换成由用例逐事件推进的等价异步流，
 * 返回的 `push` 送入一个事件并唤醒等待中的生成器（mock 由 `cleanupHarness` 统一还原）。
 */
export function controlAgentStream() {
  const queue: api.AgentStreamEvent[] = [];
  let waiter: (() => void) | null = null;
  vi.spyOn(api, "streamAgentChat").mockImplementation(async function* () {
    while (true) {
      if (queue.length === 0) {
        await new Promise<void>((resolve) => {
          waiter = resolve;
        });
        continue;
      }
      yield queue.shift()!;
    }
  });
  return (event: api.AgentStreamEvent) => {
    queue.push(event);
    const wake = waiter;
    waiter = null;
    wake?.();
  };
}

/** 新建会话并提交第一条提问（模型与渠道固定为 faux::faux-reasoner）；可指定真实 `BrowserRouter` 挂载。 */
export async function startNewConversation(
  prompt: string,
  options: { router?: "memory" | "browser" } = {},
) {
  if (options.router === "browser") mountBrowser("/agentic-chat");
  else mount("/agentic-chat");
  expect(
    await waitFor(
      () =>
        container
          .querySelector('[data-testid="model-selector-trigger"]')
          ?.getAttribute("data-value") === "faux::faux-reasoner",
      10000,
    ),
  ).toBe(true);
  await typeInto(container.querySelector("textarea")!, prompt);
  await submitMainForm();
}
