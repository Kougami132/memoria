// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { MemoriaAgentRuntime } from "../src/agent/runtime.ts";
import { AppDatabase } from "../src/db/database.ts";
import { createApp } from "../src/server/app.ts";
import * as api from "@/api";
import { AgenticChat } from "../web/src/pages/AgenticChat.tsx";

// 工单 04：跨轮保留阅读位置——轮内展开（思考全文/上下文/工具详情）与阅读中的轮次
// 在新轮次到来、流式追加与轮询刷新后继续可读，不被误归入更早入口。
// 唯一接缝：`globalThis.fetch` 直连内存 `createApp(runtime).request`（真实 HTTP + SSE）或
// 显式替换网络边界的 `streamAgentChat`/`getAgentMessages`；断言只看 Web 工作台可见文本与交互。

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const FINAL_REPLY_TEXT = "五轮排查完成，主机状态正常。";
const LONG_ROUND2_THOUGHT = [
  "第2轮思考A：核对磁盘使用率。",
  "第2轮思考B：核对内存占用。",
  "第2轮思考C：核对负载均值。",
  "第2轮思考D：核对运行时间。",
].join("\n");
const ROUND_THOUGHT = (round: number) => `第${round}轮思考：核对第 ${round} 项检查。`;

interface Gate {
  started: boolean;
  wait: Promise<void>;
  release: () => void;
}

function makeGate(): Gate {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { started: false, wait, release: () => release() };
}

const READ_COMMANDS = ["uptime", "cat /proc/loadavg", "df -h", "free -m", "cat /proc/uptime"];

function toolRound(round: number, hostId: string, thought: string = ROUND_THOUGHT(round)) {
  return fauxAssistantMessage(
    [
      fauxThinking(thought),
      fauxToolCall(
        "host_exec",
        { host_id: hostId, command: READ_COMMANDS[(round - 1) % READ_COMMANDS.length] },
        { id: `call_r${round}` },
      ),
    ],
    { stopReason: "toolUse" },
  );
}

function finalRound(round: number, text = FINAL_REPLY_TEXT) {
  return fauxAssistantMessage([fauxThinking(ROUND_THOUGHT(round)), fauxText(text)]);
}

let container: HTMLDivElement;
let root: Root | null = null;
let activeRuntime: MemoriaAgentRuntime | null = null;
let activeGates: Gate[] = [];
let restoreFetch: (() => void) | null = null;

interface SetupOptions {
  responses: (host: any) => any[];
  gatedExecutions?: number[];
  hostSecurityProfile?: string;
}

async function setup(options: SetupOptions) {
  const db = new AppDatabase(":memory:");
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "faux-reasoner", name: "Faux Reasoner", reasoning: true }],
  });
  const gates = new Map<number, Gate>();
  for (const index of options.gatedExecutions ?? []) gates.set(index, makeGate());
  let executions = 0;
  const runtime = await MemoriaAgentRuntime.create({
    db,
    customProviders: [faux.provider],
    hostRunner: async (host: any, command: string) => {
      const gate = gates.get(executions++);
      if (gate) {
        gate.started = true;
        await gate.wait;
      }
      return { exitCode: 0, stdout: `[${host.name}] OK: ${command}`, stderr: "" };
    },
  });
  db.setSetting("default_provider", "faux");
  db.setSetting("llm_model", "faux-reasoner");
  const app = createApp(runtime);
  const host = runtime.hostManager.createHost({
    name: "istore",
    host: "10.0.0.1",
    username: "root",
    auth_type: "password",
    credential: "secret",
    security_profile: (options.hostSecurityProfile as any) ?? "autonomous",
  });
  const origFetch = globalThis.fetch;
  globalThis.fetch = ((input: any, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const { signal: _signal, ...rest } = init ?? {};
    return app.request(url, rest);
  }) as any;
  restoreFetch = () => {
    globalThis.fetch = origFetch;
  };
  Element.prototype.scrollIntoView = vi.fn();
  faux.setResponses(options.responses(host));
  activeRuntime = runtime;
  activeGates = [...gates.values()];
  return { db, faux, runtime, app, host, gates };
}

function mount(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/agentic-chat/:sessionId" element={<AgenticChat />} />
            <Route path="/agentic-chat" element={<AgenticChat />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
}

function unmount() {
  act(() => root?.unmount());
  root = null;
  container?.remove();
}

afterEach(async () => {
  unmount();
  restoreFetch?.();
  restoreFetch = null;
  for (const gate of activeGates) gate.release();
  activeGates = [];
  const runtime = activeRuntime;
  activeRuntime = null;
  if (runtime) await runtime.close();
  vi.restoreAllMocks();
});

const flush = async (ms = 0) => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
};

async function waitFor(check: () => boolean, timeout = 8000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (check()) return true;
    await flush(15);
  }
  return check();
}

async function click(el: HTMLElement | null) {
  expect(el).toBeTruthy();
  await act(async () => {
    el!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

async function typeInto(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submitMainForm() {
  const form = container.querySelector("form")!;
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await flush();
}

const processCard = () =>
  container.querySelector('[data-testid="process-card"]') as HTMLElement | null;

const processCards = () =>
  [...container.querySelectorAll('[data-testid="process-card"]')] as HTMLElement[];

const processSegments = () =>
  [
    ...(processCard()?.querySelectorAll(
      '[data-testid="process-card-body"] > [data-testid="process-segment"]',
    ) ?? []),
  ] as HTMLElement[];

const roundHeaders = (rootEl: ParentNode | null) =>
  [...(rootEl?.querySelectorAll('[data-testid="process-round-header"]') ?? [])] as HTMLElement[];

const earlierToggle = (scope: ParentNode = container) =>
  scope.querySelector('[data-testid="process-earlier-toggle"]') as HTMLElement | null;

const earlierRows = (scope: ParentNode = container) =>
  [
    ...(scope.querySelectorAll(
      '[data-testid="process-earlier-list"] [data-testid="process-round-header"]',
    ) ?? []),
  ] as HTMLElement[];

const answerBubbles = () =>
  [...container.querySelectorAll('[data-testid="assistant-answer"]')] as HTMLElement[];

function mockSessions(messages: any[] | (() => Promise<any[]>)) {
  vi.spyOn(api, "listAgentSessions").mockResolvedValue([
    { id: "s1", title: "跨轮阅读", thinkingLevel: "medium", scope: undefined } as any,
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

interface PolledRound {
  id: string
  thought: string
  live?: boolean
  tool?: { input: Record<string, unknown>; output?: string }
}

/** 构造轮询返回的流式回答：每轮一个 generation span，工具 span 紧随其后。 */
function polledMessage(rounds: PolledRound[]) {
  const spans = rounds.flatMap((round, index) => {
    const n = index + 1
    const generation = {
      id: round.id,
      type: "generation",
      name: "faux-reasoner",
      agent_id: "orchestrator",
      agent_name: "Orchestrator",
      started_at: `2026-10-27T08:00:${String(n).padStart(2, "0")}.000Z`,
      ...(round.live ? {} : { ended_at: `2026-10-27T08:00:${String(n).padStart(2, "0")}.500Z` }),
      duration_ms: 500,
      usage: { prompt_tokens: 10 * n, completion_tokens: 5, total_tokens: 10 * n + 5 },
      data: {
        input: [{ role: "user", content: "检查主机状态" }],
        output: {
          thought: round.thought,
          ...(round.tool ? { tool_calls: [{ id: `call_${n}` }] } : {}),
        },
      },
    }
    const toolSpans = round.tool
      ? [
          {
            id: `tool_${n}`,
            type: "tool",
            name: "host_exec",
            agent_id: "host_agent",
            agent_name: "HostAgent",
            started_at: `2026-10-27T08:00:${String(n).padStart(2, "0")}.600Z`,
            ended_at: `2026-10-27T08:00:${String(n).padStart(2, "0")}.800Z`,
            duration_ms: 200,
            data: { input: round.tool.input, output: round.tool.output },
          },
        ]
      : []
    return [generation, ...toolSpans]
  })
  return {
    id: "inflight_1",
    session_id: "s1",
    role: "assistant",
    content: "处理中…",
    status: "streaming",
    created_at: "",
    sources: [],
    trace: { trace_id: "t_poll", workflow_name: "pi-durable-agent", metadata: {}, spans },
  }
}

const roundHeaderOf = (segment: HTMLElement | null | undefined) =>
  (segment?.querySelector('[data-testid="process-round-header"]') as HTMLElement | null) ?? null;

/** 顶层可见轮次自身的标题行（不含更早入口列表里的标题）。 */
const segmentHeaderTexts = () =>
  processSegments().map((segment) => roundHeaderOf(segment)?.textContent ?? "");

const thinkingBlocks = (scope: ParentNode = container) =>
  [...scope.querySelectorAll('[data-testid="process-thinking"]')] as HTMLElement[];

const thinkingBlockIn = (scope: ParentNode) =>
  scope.querySelector('[data-testid="process-thinking"]') as HTMLElement | null;

const thinkingToggleIn = (block: HTMLElement | null) =>
  (block?.querySelector('[data-testid="process-thinking-toggle"]') as HTMLElement | null) ?? null;

const thinkingFullIn = (block: HTMLElement | null) =>
  (block?.querySelector('[data-testid="process-thinking-full"]') as HTMLElement | null) ?? null;

const thinkingPreviewIn = (block: HTMLElement | null) =>
  (block?.querySelector('[data-testid="process-thinking-preview"]') as HTMLElement | null) ?? null;

/** 让滚动容器的 scrollTop 行为可控（jsdom 无布局）。 */
function mockScrollBox(el: HTMLElement, metrics: { scrollHeight: number; clientHeight: number }) {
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

async function startNewConversation(prompt: string) {
  mount("/agentic-chat");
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

describe("工单 04：跨轮保留阅读位置", () => {
  it("第 2 轮打开思考全文并推进至第 5 轮：该轮保持展开且不被误归入更早入口，收起后恢复紧凑布局", async () => {
    const h = await setup({
      responses: (host) => [
        toolRound(1, host.id),
        toolRound(2, host.id, LONG_ROUND2_THOUGHT),
        toolRound(3, host.id),
        toolRound(4, host.id),
        toolRound(5, host.id),
        finalRound(6),
      ],
      gatedExecutions: [1, 4],
    });

    await startNewConversation("@istore 逐轮核对主机状态");
    expect(await waitFor(() => h.gates.get(1)!.started, 12000)).toBe(true);
    expect(await waitFor(() => processSegments().length === 2, 8000)).toBe(true);

    // 第 2 轮是当前轮，默认展开；用户主动打开思考全文
    const round2Block = thinkingBlockIn(processSegments()[1]);
    expect(thinkingToggleIn(round2Block)?.textContent).toContain("查看全文");
    await click(thinkingToggleIn(round2Block));
    expect(thinkingFullIn(round2Block)?.textContent).toContain("第2轮思考B：核对内存占用。");

    // 放行并推进至第 5 轮（第 5 轮工具执行中）
    h.gates.get(1)!.release();
    expect(await waitFor(() => h.gates.get(4)!.started, 15000)).toBe(true);
    expect(await waitFor(() => processSegments().length === 4, 8000)).toBe(true);

    // 第 2 轮已移出最近两轮，但用户打开的思考全文继续可见，入口只计实际隐藏的第 1 轮
    expect(earlierToggle()!.textContent).toContain("查看更早的 1 轮");
    expect(segmentHeaderTexts()).toEqual([
      expect.stringContaining("第 2 轮"),
      expect.stringContaining("第 3 轮"),
      expect.stringContaining("第 4 轮"),
      expect.stringContaining("第 5 轮"),
    ]);
    const preservedRound2 = processSegments()[0];
    expect(thinkingFullIn(thinkingBlockIn(preservedRound2))?.textContent).toContain(
      "第2轮思考A：核对磁盘使用率。",
    );
    expect(thinkingFullIn(thinkingBlockIn(preservedRound2))?.textContent).toContain(
      "第2轮思考D：核对运行时间。",
    );
    // 自动展开过的第 3、4 轮已各收为一行
    expect(processSegments()[1].textContent).not.toContain(ROUND_THOUGHT(3));
    expect(processSegments()[2].textContent).not.toContain(ROUND_THOUGHT(4));
    expect(processSegments()[3].textContent).toContain(ROUND_THOUGHT(5));

    await click(earlierToggle());
    expect(earlierRows().map((el) => el.textContent)).toEqual([
      expect.stringContaining("第 1 轮"),
    ]);

    // 用户手动收起第 2 轮：恢复紧凑布局，入口计入第 1、2 轮，无重复遗漏
    await click(roundHeaderOf(preservedRound2));
    expect(earlierToggle()!.textContent).toContain("收起更早的 2 轮");
    expect(earlierRows().map((el) => el.textContent)).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
    ]);
    expect(segmentHeaderTexts()).toEqual([
      expect.stringContaining("第 3 轮"),
      expect.stringContaining("第 4 轮"),
      expect.stringContaining("第 5 轮"),
    ]);
    expect(processSegments()[0].textContent).not.toContain("第2轮思考B");

    // 整次回答完成时仍按约定自动收起总卡
    h.gates.get(4)!.release();
    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return bubbles.length === 1 && Boolean(bubbles[0].textContent?.includes(FINAL_REPLY_TEXT));
      }, 20000),
    ).toBe(true);
    expect(processCard()!.querySelector('[data-testid="process-card-body"]')).toBeNull();
  }, 30000);

  it("轮内打开的思考全文、上下文与工具详情在轮询刷新（span 身份切换）和新轮次后仍保留，轮次身份不被重置", async () => {
    let polls = 0;
    const userMessage = {
      id: "u1",
      session_id: "s1",
      role: "user",
      content: "检查主机状态",
      created_at: "",
      sources: [],
    };
    mockSessions(async () => {
      polls += 1;
      if (polls === 1) {
        // 初始：第 1~3 轮已完成，第 4 轮正在生成（在飞 span 使用 gen_live 身份）
        return [
          userMessage,
          polledMessage([
            { id: "gen_1", thought: ROUND_THOUGHT(1), tool: { input: { command: "uptime" }, output: "OK" } },
            { id: "gen_2", thought: ROUND_THOUGHT(2), tool: { input: { command: "df -h" }, output: "OK" } },
            { id: "gen_3", thought: ROUND_THOUGHT(3), tool: { input: { command: "free -m" }, output: "OK" } },
            { id: "gen_live_4", thought: LONG_ROUND2_THOUGHT, live: true },
          ]),
        ];
      }
      // 后续轮询：第 4 轮落地为持久化 span 身份并带出工具，第 5 轮成为当前在飞轮
      return [
        userMessage,
        polledMessage([
          { id: "gen_1", thought: ROUND_THOUGHT(1), tool: { input: { command: "uptime" }, output: "OK" } },
          { id: "gen_2", thought: ROUND_THOUGHT(2), tool: { input: { command: "df -h" }, output: "OK" } },
          { id: "gen_3", thought: ROUND_THOUGHT(3), tool: { input: { command: "free -m" }, output: "OK" } },
          {
            id: "gen_4",
            thought: LONG_ROUND2_THOUGHT,
            tool: { input: { command: "cat /proc/loadavg" }, output: "OK: loadavg" },
          },
          { id: "gen_live_5", thought: ROUND_THOUGHT(5), live: true },
        ]),
      ];
    });

    mount("/agentic-chat/s1");
    expect(await waitFor(() => processSegments().length === 3, 10000)).toBe(true);
    expect(earlierToggle()!.textContent).toContain("查看更早的 1 轮");
    expect(segmentHeaderTexts()).toEqual([
      expect.stringContaining("第 2 轮"),
      expect.stringContaining("第 3 轮"),
      expect.stringContaining("第 4 轮"),
    ]);

    // 第 4 轮是当前在飞轮（默认展开）：用户主动展开思考全文并打开上下文抽屉
    const liveRound4 = processSegments()[2];
    const liveBlock = thinkingBlockIn(liveRound4);
    await click(thinkingToggleIn(liveBlock));
    expect(thinkingFullIn(liveBlock)?.textContent).toContain("第2轮思考B：核对内存占用。");
    await click(liveRound4.querySelector('[data-testid="process-context-toggle"]') as HTMLElement);
    expect(
      liveRound4.querySelector('[data-testid="process-context-drawer"]')?.textContent,
    ).toContain("输入 (Prompt)");

    // 轮询刷新：第 4 轮的 span 身份换成持久化 id，并出现工具与第 5 轮
    expect(
      await waitFor(
        () =>
          processSegments().length === 3 &&
          (segmentHeaderTexts()[2] ?? "").includes("第 5 轮") &&
          polls >= 2,
        9000,
      ),
    ).toBe(true);
    expect(earlierToggle()!.textContent).toContain("查看更早的 2 轮");
    expect(segmentHeaderTexts()).toEqual([
      expect.stringContaining("第 3 轮"),
      expect.stringContaining("第 4 轮"),
      expect.stringContaining("第 5 轮"),
    ]);
    const round4AfterPoll = processSegments()[1];
    // 第 4 轮的思考全文与上下文抽屉没有被轮询重置换掉
    expect(thinkingFullIn(thinkingBlockIn(round4AfterPoll))?.textContent).toContain(
      "第2轮思考A：核对磁盘使用率。",
    );
    expect(
      round4AfterPoll.querySelector('[data-testid="process-context-drawer"]')?.textContent,
    ).toContain("输入 (Prompt)");

    // 继续打开第 4 轮的工具详情，再等待后续轮询刷新
    const toolCard = round4AfterPoll.querySelector('[data-testid="process-tool"]') as HTMLElement;
    await click(toolCard.querySelector('[data-testid="process-tool-header"]') as HTMLElement);
    expect(toolCard.textContent).toContain("cat /proc/loadavg");
    expect(toolCard.textContent).toContain("OK: loadavg");
    const pollsBefore = polls;
    expect(await waitFor(() => polls >= pollsBefore + 1, 6000)).toBe(true);
    const round4AfterMorePolls = processSegments()[1];
    expect(round4AfterMorePolls.textContent).toContain(LONG_ROUND2_THOUGHT);
    expect(thinkingFullIn(thinkingBlockIn(round4AfterMorePolls))).toBeTruthy();
    expect(
      round4AfterMorePolls.querySelector('[data-testid="process-tool"]')?.textContent,
    ).toContain("OK: loadavg");
    expect(
      round4AfterMorePolls.querySelector('[data-testid="process-context-drawer"]')?.textContent,
    ).toContain("输入 (Prompt)");

    // 用户主动收起第 4 轮：恢复紧凑布局（单行摘要，不再铺开全文）
    await click(roundHeaderOf(round4AfterMorePolls));
    expect(processSegments()[1].textContent).not.toContain("第2轮思考A");
    expect(thinkingFullIn(thinkingBlockIn(processSegments()[1]))).toBeNull();
  }, 30000);

  it("第 2 轮全文滚到中段时持续追加并推进至第 5 轮：原句留在阅读位置，回底恢复跟随，隐藏数量正确", async () => {
    const queue: any[] = [];
    let waiter: (() => void) | null = null;
    const push = (ev: any) => {
      queue.push(ev);
      const w = waiter;
      waiter = null;
      w?.();
    };

    mockSessions([]);
    vi.spyOn(api, "streamAgentChat").mockImplementation(async function* () {
      while (true) {
        if (queue.length === 0) {
          await new Promise<void>((r) => {
            waiter = r;
          });
          continue;
        }
        const next = queue.shift();
        if (next.type === "__end__") return;
        yield next;
      }
    });
    Element.prototype.scrollIntoView = vi.fn();

    mount("/agentic-chat/s1");
    await flush(30);
    await typeInto(container.querySelector("textarea")!, "检查主机状态");
    await submitMainForm();

    const ROUND2_LINES = Array.from(
      { length: 10 },
      (_, i) => `第2轮思考第${i + 1}行：核对主机状态。`,
    );
    const round2Thought = ROUND2_LINES.join("\n");
    const genSpan = (id: string, thought: string, live = false) => ({
      id,
      type: "generation",
      name: "faux-reasoner",
      agent_id: "orchestrator",
      agent_name: "Orchestrator",
      started_at: "2026-10-27T08:00:00.000Z",
      ...(live ? {} : { ended_at: "2026-10-27T08:00:00.500Z" }),
      duration_ms: 500,
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      data: {
        input: [{ role: "user", content: "检查主机状态" }],
        output: { thought },
      },
    });
    const toolSpan = (n: number) => ({
      id: `tool_r${n}`,
      type: "tool",
      name: "host_exec",
      agent_id: "host_agent",
      agent_name: "HostAgent",
      started_at: "2026-10-27T08:00:00.600Z",
      ended_at: "2026-10-27T08:00:00.800Z",
      duration_ms: 200,
      data: { input: { command: READ_COMMANDS[(n - 1) % READ_COMMANDS.length] }, output: `OK: r${n}` },
    });

    await act(async () => {
      push({ type: "init", session_id: "s1", user_message_id: "u_live" });
      push({ type: "trace_span", phase: "end", span: genSpan("gen_r1", ROUND_THOUGHT(1)) });
      push({ type: "trace_span", phase: "end", span: toolSpan(1) });
      push({ type: "trace_span", phase: "start", span: genSpan("gen_r2", round2Thought, true) });
    });
    expect(await waitFor(() => processSegments().length === 2, 6000)).toBe(true);

    // 第 2 轮是当前轮，默认展开：打开全文并标记阅读位置
    const round2 = processSegments()[1];
    const block = thinkingBlockIn(round2)!;
    expect(thinkingToggleIn(block)?.textContent).toContain("查看全文");
    await click(thinkingToggleIn(block));
    const full = thinkingFullIn(block)!;
    expect(full.textContent).toContain("第2轮思考第5行：核对主机状态。");
    const scroller = mockScrollBox(full, { scrollHeight: 600, clientHeight: 120 });
    scroller.setScrollTop(480);
    await scroller.dispatchScroll();

    // 在底部时持续追加：跟随新增内容滚动到底部
    const line11 = "第2轮思考第11行：核对主机状态。";
    const line12 = "第2轮思考第12行：核对主机状态。";
    const line13 = "第2轮思考第13行：核对主机状态。";
    const appendThought = async (line: string) => {
      await act(async () => {
        push({
          type: "trace_span",
          phase: "start",
          span: genSpan("gen_r2", `${round2Thought}\n${line}`, true),
        });
      });
      expect(await waitFor(() => Boolean(full.textContent?.includes(line)), 4000)).toBe(true);
    };
    await appendThought(line11);
    expect(600 - full.scrollTop - 120).toBeLessThanOrEqual(4);

    // 用户上滚到中段：记下阅读位置，再追加文本不得移动原句
    scroller.setScrollTop(120);
    await scroller.dispatchScroll();
    await appendThought(line12);
    expect(full.scrollTop).toBe(120);
    expect(full.textContent).toContain("第2轮思考第5行：核对主机状态。");

    // 回到底部后恢复跟随
    scroller.setScrollTop(480);
    await scroller.dispatchScroll();
    await appendThought(line13);
    expect(600 - full.scrollTop - 120).toBeLessThanOrEqual(4);

    // 再次滚回中段，然后推进到第 5 轮：阅读位置与全文节点保持不变
    scroller.setScrollTop(120);
    await scroller.dispatchScroll();
    const finalRound2Thought = `${round2Thought}\n${line11}\n${line12}\n${line13}`;
    await act(async () => {
      push({
        type: "trace_span",
        phase: "end",
        span: genSpan("gen_r2", finalRound2Thought),
      });
      push({ type: "trace_span", phase: "end", span: toolSpan(2) });
      push({ type: "trace_span", phase: "end", span: genSpan("gen_r3", ROUND_THOUGHT(3)) });
      push({ type: "trace_span", phase: "end", span: toolSpan(3) });
      push({ type: "trace_span", phase: "end", span: genSpan("gen_r4", ROUND_THOUGHT(4)) });
      push({ type: "trace_span", phase: "end", span: toolSpan(4) });
      push({ type: "trace_span", phase: "start", span: genSpan("gen_r5", ROUND_THOUGHT(5), true) });
    });
    expect(await waitFor(() => processSegments().length === 4, 6000)).toBe(true);
    expect(earlierToggle()!.textContent).toContain("查看更早的 1 轮");
    expect(segmentHeaderTexts()).toEqual([
      expect.stringContaining("第 2 轮"),
      expect.stringContaining("第 3 轮"),
      expect.stringContaining("第 4 轮"),
      expect.stringContaining("第 5 轮"),
    ]);
    const preservedFull = thinkingFullIn(thinkingBlockIn(processSegments()[0]));
    expect(preservedFull).toBe(full);
    expect(preservedFull!.scrollTop).toBe(120);
    expect(preservedFull!.textContent).toContain("第2轮思考第5行：核对主机状态。");
  }, 30000);

  it("上翻思考全文时新输出不把消息区拉到底，回到全文底部后恢复跟随", async () => {
    const queue: any[] = [];
    let waiter: (() => void) | null = null;
    const push = (ev: any) => {
      queue.push(ev);
      const w = waiter;
      waiter = null;
      w?.();
    };

    mockSessions([]);
    vi.spyOn(api, "streamAgentChat").mockImplementation(async function* () {
      while (true) {
        if (queue.length === 0) {
          await new Promise<void>((r) => {
            waiter = r;
          });
          continue;
        }
        const next = queue.shift();
        if (next.type === "__end__") return;
        yield next;
      }
    });
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;

    mount("/agentic-chat/s1");
    await flush(30);
    await typeInto(container.querySelector("textarea")!, "检查主机状态");
    await submitMainForm();

    const LIVE_LINES = Array.from({ length: 10 }, (_, i) => `滚动思考第${i + 1}行：核对状态。`);
    const liveThought = (extra: string) => [...LIVE_LINES, extra].join("\n");
    const liveGenSpan = (thought: string) => ({
      id: "gen_r1",
      type: "generation",
      name: "faux-reasoner",
      agent_id: "orchestrator",
      agent_name: "Orchestrator",
      started_at: "2026-10-27T08:00:00.000Z",
      data: { input: [], output: { thought } },
    });

    await act(async () => {
      push({ type: "init", session_id: "s1", user_message_id: "u_live" });
      push({ type: "trace_span", phase: "start", span: liveGenSpan(liveThought("初始。")) });
    });
    expect(await waitFor(() => Boolean(thinkingBlocks()[0]), 6000)).toBe(true);
    await click(thinkingToggleIn(thinkingBlocks()[0]));
    const full = thinkingFullIn(thinkingBlocks()[0])!;
    expect(full).toBeTruthy();

    // 消息区本来在底部
    const outer = container.querySelector(".overflow-y-auto.p-4") as HTMLElement;
    expect(outer).toBeTruthy();
    const outerBox = mockScrollBox(outer, { scrollHeight: 2000, clientHeight: 500 });
    outerBox.setScrollTop(1500);
    await outerBox.dispatchScroll(true);

    const inner = mockScrollBox(full, { scrollHeight: 600, clientHeight: 120 });
    inner.setScrollTop(480);
    await inner.dispatchScroll();

    // 全文在底部时，新输出照常跟随到消息区底部
    scrollSpy.mockClear();
    await act(async () => {
      push({ type: "trace_span", phase: "start", span: liveGenSpan(liveThought("第1次喆加。")) });
    });
    expect(await waitFor(() => Boolean(full.textContent?.includes("第1次喆加。")), 4000)).toBe(
      true,
    );
    expect(scrollSpy).toHaveBeenCalled();

    // 用户上翻全文到中段：后续新输出不得把消息区拉到底
    inner.setScrollTop(120);
    await inner.dispatchScroll();
    scrollSpy.mockClear();
    await act(async () => {
      push({ type: "trace_span", phase: "start", span: liveGenSpan(liveThought("第2次喆加。")) });
    });
    expect(await waitFor(() => Boolean(full.textContent?.includes("第2次喆加。")), 4000)).toBe(
      true,
    );
    expect(full.scrollTop).toBe(120);
    expect(scrollSpy).not.toHaveBeenCalled();

    // 回到全文底部：恢复跟随
    inner.setScrollTop(480);
    await inner.dispatchScroll();
    scrollSpy.mockClear();
    await act(async () => {
      push({ type: "trace_span", phase: "start", span: liveGenSpan(liveThought("第3次喆加。")) });
    });
    expect(await waitFor(() => Boolean(full.textContent?.includes("第3次喆加。")), 4000)).toBe(
      true,
    );
    expect(scrollSpy).toHaveBeenCalled();
  }, 30000);

  it("两次提问：排版顺序与模型配置保持原样，第二篇回答从第 1 轮独立编号", async () => {
    const FIRST_REPLY = "第一问结论：主机负载正常。";
    const SECOND_REPLY = "第二问结论：磁盘余量充足。";
    const h = await setup({
      responses: (host) => [
        toolRound(1, host.id),
        finalRound(2, FIRST_REPLY),
        toolRound(1, host.id),
        finalRound(2, SECOND_REPLY),
      ],
    });

    await startNewConversation("@istore 检查主机负载");
    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return bubbles.length === 1 && Boolean(bubbles[0].textContent?.includes(FIRST_REPLY));
      }, 20000),
    ).toBe(true);

    const modelValue = () =>
      container
        .querySelector('[data-testid="model-selector-trigger"]')
        ?.getAttribute("data-value") ?? "";
    const pressedThinking = () =>
      [...container.querySelectorAll('button[aria-pressed="true"]')].map(
        (b) => b.textContent ?? "",
      );
    const beforeModel = modelValue();
    const beforeThinking = pressedThinking();
    expect(beforeModel).toBe("faux::faux-reasoner");
    expect(beforeThinking.length).toBeGreaterThan(0);
    expect(processCards()).toHaveLength(1);
    expect(processCards()[0].querySelector('[data-testid="process-card-body"]')).toBeNull();

    // 第二次提问
    await typeInto(container.querySelector("textarea")!, "@istore 再确认磁盘余量");
    await submitMainForm();
    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return bubbles.length === 2 && Boolean(bubbles[1].textContent?.includes(SECOND_REPLY));
      }, 20000),
    ).toBe(true);

    // 两篇回答与两次提问按时间顺序排列，排版结构保持原样（各自独立的总卡与主气泡）
    const text = container.textContent ?? "";
    const order = ["检查主机负载", FIRST_REPLY, "再确认磁盘余量", SECOND_REPLY].map((s) =>
      text.indexOf(s),
    );
    expect(order.every((idx) => idx >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(answerBubbles()[0].textContent).toContain(FIRST_REPLY);
    expect(processCards()).toHaveLength(2);
    // 模型与思考深度配置保留
    expect(modelValue()).toBe(beforeModel);
    expect(pressedThinking()).toEqual(beforeThinking);
    // 第一篇回答保持完成后的自动收起状态
    expect(processCards()[0].querySelector('[data-testid="process-card-body"]')).toBeNull();
    expect(processCards()[0].textContent).toContain("2 轮推理");

    // 第二篇回答从第 1 轮独立编号，不延续第一问的轮次
    await click(processCards()[1].querySelector('[data-testid="process-card-toggle"]') as HTMLElement);
    const secondCard = processCards()[1];
    expect(earlierToggle(secondCard)).toBeNull();
    expect(roundHeaders(secondCard).map((el) => el.textContent ?? "")).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
    ]);
    expect(secondCard.textContent).not.toContain("第 3 轮");
  }, 30000);
});
