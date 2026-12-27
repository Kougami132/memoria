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

// 工单 03：默认只展开当前轮，前两轮各一行摘要，更早的轮次按组回看。
// 唯一接缝：`globalThis.fetch` 直连内存 `createApp(runtime).request`（真实 HTTP + SSE），
// 底层只替换外部模型网络边界（fauxProvider）与 SSH 传输边界（hostRunner）；
// 断言只看 Web 工作台可见文本与交互。

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const FINAL_REPLY_TEXT = "二十轮排查完成，主机状态正常。";
const INTERMEDIATE_TEXT = "我先在受控主机上确认一下运行状态。";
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

function toolRound(round: number, hostId: string, text?: string) {
  return fauxAssistantMessage(
    [
      fauxThinking(ROUND_THOUGHT(round)),
      ...(text ? [fauxText(text)] : []),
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
  tokensPerSecond?: number;
  kbName?: string;
}

async function setup(options: SetupOptions) {
  const db = new AppDatabase(":memory:");
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "faux-reasoner", name: "Faux Reasoner", reasoning: true }],
    ...(options.tokensPerSecond
      ? { tokensPerSecond: options.tokensPerSecond, tokenSize: { min: 2, max: 4 } }
      : {}),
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
  const kb = options.kbName ? db.createKB({ name: options.kbName, description: "排障文档" }) : null;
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
  return { db, faux, runtime, app, host, kb, gates };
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

/** 只取过程总卡内的顶层分段（不含子智能体工具卡内部的嵌套分段）。 */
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

/** 主级（顶层）更早入口：不含子智能体工具卡内部的嵌套轨道。 */
const topLevelEarlier = () =>
  (processCard()?.querySelector(
    '[data-testid="process-card-body"] > [data-testid="process-earlier"]',
  ) ?? null) as HTMLElement | null;

const earlierRows = (scope: ParentNode = container) =>
  [
    ...(scope.querySelectorAll(
      '[data-testid="process-earlier-list"] [data-testid="process-round-header"]',
    ) ?? []),
  ] as HTMLElement[];

const answerBubbles = () =>
  [...container.querySelectorAll('[data-testid="assistant-answer"]')] as HTMLElement[];

const approvalCard = () =>
  container.querySelector('[data-testid="approval-card"]') as HTMLElement | null;

const buttonByText = (text: string) =>
  ([...container.querySelectorAll("button")].find((b) => b.textContent?.includes(text)) ??
    null) as HTMLElement | null;

async function openProcessCard() {
  const card = processCard()!;
  if (!card.querySelector('[data-testid="process-card-body"]')) {
    await click(card.querySelector('[data-testid="process-card-toggle"]') as HTMLElement);
  }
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

const headerTexts = (scope: ParentNode | null) =>
  roundHeaders(scope).map((el) => el.textContent ?? "");

const roundHeaderOf = (segment: HTMLElement | null | undefined) =>
  (segment?.querySelector('[data-testid="process-round-header"]') as HTMLElement | null) ?? null;

/** 顶层可见轮次自身的标题行（不含更早入口列表里的标题）。 */
const segmentHeaderTexts = () =>
  processSegments().map((segment) => roundHeaderOf(segment)?.textContent ?? "");

const processLayers = (segment: HTMLElement) =>
  [
    ...segment.querySelectorAll(
      '[data-testid="process-thinking"], [data-testid="process-mid-text"], [data-testid="process-tool"]',
    ),
  ]
    .filter((el) => el.closest('[data-testid="process-segment"]') === segment)
    .map((el) => el.getAttribute("data-testid"));

function mockSessions(
  messages: any[] | (() => Promise<any[]>),
) {
  vi.spyOn(api, "listAgentSessions").mockResolvedValue([
    { id: "s1", title: "推理轮次回看", thinkingLevel: "medium", scope: undefined } as any,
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

interface HistoryRound {
  thought: string;
  text?: string;
  tool?: { name: string; input: Record<string, unknown>; output?: string; error?: string };
}

/** 构造一条已落盘（或边跑边存）的回答消息，每轮一个 generation span 及其后的工具 span。 */
function historyMessage(
  rounds: HistoryRound[],
  options: { id?: string; status?: string; content?: string } = {},
) {
  const spans = rounds.flatMap((round, index) => {
    const n = index + 1;
    const generation = {
      id: `gen_${n}`,
      type: "generation",
      name: "faux-reasoner",
      agent_id: "orchestrator",
      agent_name: "Orchestrator",
      started_at: `2026-10-27T08:00:${String(n).padStart(2, "0")}.000Z`,
      ended_at: `2026-10-27T08:00:${String(n).padStart(2, "0")}.500Z`,
      duration_ms: 500,
      usage: { prompt_tokens: 10 * n, completion_tokens: 5, total_tokens: 10 * n + 5 },
      data: {
        input: [{ role: "user", content: "检查主机状态" }],
        output: {
          thought: round.thought,
          ...(round.text ? { content: round.text } : {}),
          ...(round.tool ? { tool_calls: [{ id: `call_${n}` }] } : {}),
        },
      },
    };
    const toolSpans = round.tool
      ? [
          {
            id: `tool_${n}`,
            type: "tool",
            name: round.tool.name,
            agent_id: "host_agent",
            agent_name: "HostAgent",
            started_at: `2026-10-27T08:00:${String(n).padStart(2, "0")}.600Z`,
            ended_at: round.tool.error
              ? undefined
              : `2026-10-27T08:00:${String(n).padStart(2, "0")}.800Z`,
            duration_ms: 200,
            ...(round.tool.error ? { error: round.tool.error } : {}),
            data: { input: round.tool.input, output: round.tool.output },
          },
        ]
      : [];
    return [generation, ...toolSpans];
  });
  return {
    id: options.id ?? "msg_hist",
    session_id: "s1",
    role: "assistant",
    content: options.content ?? FINAL_REPLY_TEXT,
    status: options.status ?? "completed",
    created_at: "",
    sources: [],
    trace: {
      trace_id: "t_hist",
      workflow_name: "pi-durable-agent",
      metadata: {},
      spans,
    },
  };
}

describe("工单 03：默认展开当前轮并按组回看较早轮次", () => {
  it("在途默认布局：只有当前轮展开，前两轮各一行摘要，前 3 轮无更早入口，第 4 轮首次出现入口", async () => {
    const h = await setup({
      responses: (host) => [
        toolRound(1, host.id, INTERMEDIATE_TEXT),
        toolRound(2, host.id),
        toolRound(3, host.id),
        toolRound(4, host.id),
        finalRound(5),
      ],
      gatedExecutions: [2, 3],
    });

    await startNewConversation("@istore 全面排查主机");

    expect(await waitFor(() => h.gates.get(2)!.started, 12000)).toBe(true);
    expect(await waitFor(() => processSegments().length === 3, 8000)).toBe(true);

    const segmentsAtThree = processSegments();
    expect(headerTexts(processCard())).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
      expect.stringContaining("第 3 轮"),
    ]);
    // 当前轮（第 3 轮）默认展开：思考与工具详情都在卡片内
    expect(segmentsAtThree[2].textContent).toContain(ROUND_THOUGHT(3));
    expect(segmentsAtThree[2].querySelector('[data-testid="process-tool"]')).toBeTruthy();
    // 前两轮各一行摘要：不铺开各自详情
    for (const round of [1, 2]) {
      expect(segmentsAtThree[round - 1].textContent).toContain(`第 ${round} 轮`);
      expect(segmentsAtThree[round - 1].textContent).not.toContain(ROUND_THOUGHT(round));
      expect(segmentsAtThree[round - 1].querySelector('[data-testid="process-tool"]')).toBeNull();
    }
    // 前 3 轮没有更早入口
    expect(earlierToggle()).toBeNull();

    // 第 4 轮开始：更早入口首次出现，只计实际隐藏的第 1 轮
    h.gates.get(2)!.release();
    expect(await waitFor(() => h.gates.get(3)!.started, 12000)).toBe(true);
    expect(
      await waitFor(() => processSegments().length === 3 && Boolean(earlierToggle()), 8000),
    ).toBe(true);
    expect(earlierToggle()!.textContent).toContain("查看更早的 1 轮");
    expect(headerTexts(processCard())).toEqual([
      expect.stringContaining("第 2 轮"),
      expect.stringContaining("第 3 轮"),
      expect.stringContaining("第 4 轮"),
    ]);
    const segmentsAtFour = processSegments();
    expect(segmentsAtFour[0].textContent).not.toContain(ROUND_THOUGHT(2));
    expect(segmentsAtFour[1].textContent).not.toContain(ROUND_THOUGHT(3));
    expect(segmentsAtFour[2].textContent).toContain(ROUND_THOUGHT(4));
    expect(roundHeaders(processCard())[2].getAttribute("aria-current")).toBe("step");

    // 展开更早入口：只列出按原始编号排列的标题，第 1 轮可从摘要识别状态与动作
    await click(earlierToggle());
    expect(earlierRows()).toHaveLength(1);
    expect(earlierRows()[0].textContent).toContain("第 1 轮");
    expect(earlierRows()[0].textContent).toContain("已完成");
    expect(earlierRows()[0].textContent).toContain("远程执行受控命令");
  });

  it("第 20 轮：隐藏 17 轮、保留第 18 和 19 轮摘要并展开第 20 轮；整次回答结束自动收起并保留统计", async () => {
    const h = await setup({
      responses: (host) => [
        ...Array.from({ length: 19 }, (_, i) => toolRound(i + 1, host.id)),
        finalRound(20),
      ],
    });

    await startNewConversation("@istore 逐轮核对二十项检查");
    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return bubbles.length === 1 && Boolean(bubbles[0].textContent?.includes(FINAL_REPLY_TEXT));
      }, 20000),
    ).toBe(true);

    // 整次回答结束：总卡自动收起，轮次与工具统计保留在顶栏
    expect(processCard()!.querySelector('[data-testid="process-card-body"]')).toBeNull();
    expect(processCard()!.textContent).toContain("20 轮推理");
    expect(processCard()!.textContent).toContain("19 次工具调用");
    expect(processCard()!.textContent).toContain("tokens");

    await openProcessCard();
    expect(earlierToggle()!.textContent).toContain("查看更早的 17 轮");
    expect(headerTexts(processCard())).toEqual([
      expect.stringContaining("第 18 轮"),
      expect.stringContaining("第 19 轮"),
      expect.stringContaining("第 20 轮"),
    ]);
    const segments = processSegments();
    expect(segments).toHaveLength(3);
    expect(segments[0].textContent).not.toContain(ROUND_THOUGHT(18));
    expect(segments[1].textContent).not.toContain(ROUND_THOUGHT(19));
    expect(segments[2].textContent).toContain(ROUND_THOUGHT(20));

    // 展开更早入口：17 条标题按原始编号与时间顺序排列，可定位到第 1 轮
    await click(earlierToggle());
    expect(earlierRows()).toHaveLength(17);
    expect(earlierRows().map((el) => el.textContent)).toEqual(
      Array.from({ length: 17 }, (_, i) => expect.stringContaining(`第 ${i + 1} 轮`)),
    );
    expect(earlierRows()[0].textContent).toContain("已完成");
    expect(earlierRows()[0].textContent).toContain("远程执行受控命令");
  });

  it("手动展开第 2 轮后推进至第 5 轮：入口只计第 1 轮，收起后计入第 1、2 轮且无重复跳号遗漏", async () => {
    const h = await setup({
      responses: (host) => [
        toolRound(1, host.id),
        toolRound(2, host.id),
        toolRound(3, host.id),
        toolRound(4, host.id),
        toolRound(5, host.id),
        finalRound(6),
      ],
      gatedExecutions: [2, 4],
    });

    await startNewConversation("@istore 逐轮核对五项检查");
    expect(await waitFor(() => h.gates.get(2)!.started, 12000)).toBe(true);
    expect(await waitFor(() => processSegments().length === 3, 8000)).toBe(true);

    // 第 3 轮工具执行中：第 2 轮仍是摘要行，用户主动点开
    const round2AtThree = processSegments()[1];
    expect(round2AtThree.textContent).not.toContain(ROUND_THOUGHT(2));
    await click(roundHeaderOf(round2AtThree));
    expect(processSegments()[1].textContent).toContain(ROUND_THOUGHT(2));
    expect(processSegments()[1].querySelector('[data-testid="process-tool"]')).toBeTruthy();

    // 推进到第 5 轮：用户展开过的第 2 轮保持展开，入口只隐藏实际隐藏的第 1 轮
    h.gates.get(2)!.release();
    expect(await waitFor(() => h.gates.get(4)!.started, 15000)).toBe(true);
    expect(await waitFor(() => processSegments().length === 4, 8000)).toBe(true);
    expect(earlierToggle()!.textContent).toContain("查看更早的 1 轮");
    expect(segmentHeaderTexts()).toEqual([
      expect.stringContaining("第 2 轮"),
      expect.stringContaining("第 3 轮"),
      expect.stringContaining("第 4 轮"),
      expect.stringContaining("第 5 轮"),
    ]);
    const segmentsAtFive = processSegments();
    expect(segmentsAtFive[0].textContent).toContain(ROUND_THOUGHT(2));
    expect(segmentsAtFive[1].textContent).not.toContain(ROUND_THOUGHT(3));
    expect(segmentsAtFive[2].textContent).not.toContain(ROUND_THOUGHT(4));
    expect(segmentsAtFive[3].textContent).toContain(ROUND_THOUGHT(5));

    await click(earlierToggle());
    expect(earlierToggle()!.textContent).toContain("收起更早的 1 轮");
    expect(earlierRows().map((el) => el.textContent)).toEqual([
      expect.stringContaining("第 1 轮"),
    ]);

    // 手动收起第 2 轮：回到紧凑布局，入口计入第 1、2 轮，全部轮次无重复、跳号或遗漏
    await click(roundHeaderOf(processSegments()[0]));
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
    expect(headerTexts(processCard())).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
      expect.stringContaining("第 3 轮"),
      expect.stringContaining("第 4 轮"),
      expect.stringContaining("第 5 轮"),
    ]);
    expect(processSegments()[0].textContent).not.toContain(ROUND_THOUGHT(3));
    expect(processSegments()[2].textContent).toContain(ROUND_THOUGHT(5));

    h.gates.get(4)!.release();
  });

  it("更早入口：按用户路径展开任意一轮即可查看原有信息、上下文与工具详情，顺序与格式不变", async () => {
    mockSessions([
      {
        id: "u1",
        session_id: "s1",
        role: "user",
        content: "检查主机状态",
        created_at: "",
        sources: [],
      },
      historyMessage(
        Array.from({ length: 6 }, (_, i) => ({
          thought: ROUND_THOUGHT(i + 1),
          text: i === 1 ? INTERMEDIATE_TEXT : undefined,
          tool: {
            name: "host_exec",
            input: { host_id: "h1", command: `check-${i + 1}` },
            output: `OK: check-${i + 1}`,
          },
        })),
      ),
    ]);
    mount("/agentic-chat/s1");
    expect(await waitFor(() => Boolean(processCard()), 10000)).toBe(true);
    await openProcessCard();

    expect(earlierToggle()!.textContent).toContain("查看更早的 3 轮");
    expect(segmentHeaderTexts()).toEqual([
      expect.stringContaining("第 4 轮"),
      expect.stringContaining("第 5 轮"),
      expect.stringContaining("第 6 轮"),
    ]);

    await click(earlierToggle());
    expect(earlierRows().map((el) => el.textContent)).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
      expect.stringContaining("第 3 轮"),
    ]);

    // 独立展开第 2 轮：该轮离开入口列表，原有内容按原顺序呈现
    await click(earlierRows()[1]);
    expect(earlierToggle()!.textContent).toContain("收起更早的 2 轮");
    expect(earlierRows().map((el) => el.textContent)).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 3 轮"),
    ]);
    expect(segmentHeaderTexts()).toEqual([
      expect.stringContaining("第 2 轮"),
      expect.stringContaining("第 4 轮"),
      expect.stringContaining("第 5 轮"),
      expect.stringContaining("第 6 轮"),
    ]);
    const round2 = processSegments()[0];
    expect(processLayers(round2)).toEqual(["process-thinking", "process-mid-text", "process-tool"]);
    expect(round2.textContent).toContain("faux-reasoner");
    expect(round2.textContent).toContain("25 tokens");
    expect(round2.textContent).toContain("0.5s");
    expect(round2.textContent).toContain(ROUND_THOUGHT(2));
    expect(round2.textContent).toContain(INTERMEDIATE_TEXT);

    await click(round2.querySelector('[data-testid="process-context-toggle"]') as HTMLElement);
    const drawer = round2.querySelector('[data-testid="process-context-drawer"]') as HTMLElement;
    expect(drawer.textContent).toContain("输入 (Prompt)");
    expect(drawer.textContent).toContain("检查主机状态");

    const toolCard = round2.querySelector('[data-testid="process-tool"]') as HTMLElement;
    await click(toolCard.querySelector('[data-testid="process-tool-header"]') as HTMLElement);
    expect(toolCard.textContent).toContain("check-2");
    expect(toolCard.textContent).toContain("OK: check-2");
  });

  it("轮询刷新尊重手动展开与收起：增量更新不覆盖用户对某一轮的选择", async () => {
    let polls = 0;
    const rounds = Array.from({ length: 5 }, (_, i) => ({
      thought: ROUND_THOUGHT(i + 1),
      tool: { name: "host_exec", input: { host_id: "h1", command: "uptime" }, output: "OK: uptime" },
    }));
    mockSessions(async () => {
      polls += 1;
      return [
        {
          id: "u1",
          session_id: "s1",
          role: "user",
          content: "检查主机状态",
          created_at: "",
          sources: [],
        },
        historyMessage(rounds, {
          id: "inflight_1",
          status: "streaming",
          content: `最新非空文本${"…".repeat(polls)}`,
        }),
      ];
    });
    mount("/agentic-chat/s1");
    expect(await waitFor(() => processSegments().length === 3, 10000)).toBe(true);
    expect(earlierToggle()!.textContent).toContain("查看更早的 2 轮");

    // 手动展开第 3 轮并等待至少两轮轮询刷新：展开状态不被覆盖
    await click(roundHeaderOf(processSegments()[0]));
    expect(processSegments()[0].textContent).toContain(ROUND_THOUGHT(3));
    const pollsAfterExpand = polls;
    expect(await waitFor(() => polls >= pollsAfterExpand + 2, 9000)).toBe(true);
    expect(processSegments()[0].textContent).toContain(ROUND_THOUGHT(3));
    expect(earlierToggle()!.textContent).toContain("查看更早的 2 轮");

    // 手动收起第 3 轮并等待轮询刷新：仍保持收起
    await click(roundHeaderOf(processSegments()[0]));
    expect(processSegments()[0].textContent).not.toContain(ROUND_THOUGHT(3));
    expect(roundHeaderOf(processSegments()[0])!.textContent).toContain("第 3 轮");
    const pollsAfterCollapse = polls;
    expect(await waitFor(() => polls >= pollsAfterCollapse + 2, 9000)).toBe(true);
    expect(processSegments()[0].textContent).not.toContain(ROUND_THOUGHT(3));
    expect(earlierToggle()!.textContent).toContain("查看更早的 2 轮");
  });

  it("运行中重载：依据回答的运行状态恢复当前轮与最近两轮，放行完成后自动收起", async () => {
    const h = await setup({
      responses: (host) => [
        toolRound(1, host.id),
        toolRound(2, host.id),
        toolRound(3, host.id),
        toolRound(4, host.id),
        finalRound(5),
      ],
      gatedExecutions: [3],
    });

    await startNewConversation("@istore 检查主机状态并核对日志");
    expect(await waitFor(() => h.gates.get(3)!.started, 15000)).toBe(true);
    const sessionId = h.db.listConversations()[0].id;
    unmount();

    // 模拟浏览器刷新：只靠 /messages 恢复在途回答
    mount(`/agentic-chat/${sessionId}`);
    expect(
      await waitFor(() => processSegments().length === 3 && Boolean(earlierToggle()), 12000),
    ).toBe(true);
    expect(earlierToggle()!.textContent).toContain("查看更早的 1 轮");
    expect(segmentHeaderTexts()).toEqual([
      expect.stringContaining("第 2 轮"),
      expect.stringContaining("第 3 轮"),
      expect.stringContaining("第 4 轮"),
    ]);
    expect(processSegments()[0].textContent).not.toContain(ROUND_THOUGHT(2));
    expect(processSegments()[1].textContent).not.toContain(ROUND_THOUGHT(3));
    expect(processSegments()[2].textContent).toContain(ROUND_THOUGHT(4));
    expect(processSegments()[2].querySelector('[data-testid="process-tool"]')).toBeTruthy();

    h.gates.get(3)!.release();
    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return bubbles.length === 1 && Boolean(bubbles[0].textContent?.includes(FINAL_REPLY_TEXT));
      }, 20000),
    ).toBe(true);
    expect(processCard()!.querySelector('[data-testid="process-card-body"]')).toBeNull();
  });

  it("子智能体：分组、展开与编号独立于父级，主级轮次不受子级展开影响", async () => {
    const CHILD_FINAL = "子智能体结论：默认超时为 30 秒。";
    const PARENT_FINAL = "父智能体最终回复：Redis 哨兵默认故障转移超时为 30 秒。";
    const h = await setup({
      kbName: "架构文档库",
      responses: (host) => [
        fauxAssistantMessage(
          [
            fauxThinking(ROUND_THOUGHT(1)),
            fauxToolCall(
              "delegate_subagent",
              { task: "检索 Redis 哨兵故障转移超时时间" },
              { id: "call_sub" },
            ),
          ],
          { stopReason: "toolUse" },
        ),
        ...Array.from({ length: 4 }, (_, i) =>
          fauxAssistantMessage(
            [
              fauxThinking(`子智能体第${i + 1}轮思考：核对检索结果。`),
              fauxToolCall("kb_search", { query: `Redis 哨兵超时 ${i + 1}` }, { id: `sub_call_${i}` }),
            ],
            { stopReason: "toolUse" },
          ),
        ),
        fauxAssistantMessage([fauxThinking("子智能体第5轮思考"), fauxText(CHILD_FINAL)]),
        finalRound(2, PARENT_FINAL),
      ],
    });
    expect(h.kb).toBeTruthy();
    await h.runtime.pipeline.ingest({
      kbId: h.kb!.id,
      filename: "redis-ha.md",
      contentBuffer: Buffer.from("Redis 哨兵模式故障转移超时时间默认为 30 秒。"),
      source: "upload",
    });

    await startNewConversation("@架构文档库 Redis 哨兵故障转移超时是多久？");
    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return bubbles.length === 1 && Boolean(bubbles[0].textContent?.includes(PARENT_FINAL));
      }, 25000),
    ).toBe(true);

    await openProcessCard();
    // 父级两轮：无更早入口，第 1 轮摘要、第 2 轮展开
    expect(topLevelEarlier()).toBeNull();
    expect(segmentHeaderTexts()).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
    ]);
    expect(roundHeaderOf(processSegments()[0])!.textContent).toContain("委派子智能体深入处理");
    expect(processSegments()[0].textContent).not.toContain(ROUND_THOUGHT(1));

    // 点开父级第 1 轮才能进入子智能体轨迹
    await click(roundHeaderOf(processSegments()[0]));
    const delegateTool = [
      ...processSegments()[0].querySelectorAll('[data-testid="process-tool"]'),
    ].find((el) => el.textContent?.includes("委派子智能体深入处理")) as HTMLElement;
    await click(delegateTool.querySelector('[data-testid="process-tool-header"]') as HTMLElement);

    const childSegments = () =>
      [...delegateTool.querySelectorAll('[data-testid="process-segment"]')] as HTMLElement[];
    // 子级五轮各自从第 1 轮编号，并自带独立分组：隐藏 2 轮，第 4、5 轮摘要，当前第 5 轮展开
    expect(childSegments()).toHaveLength(3);
    expect(earlierToggle(delegateTool)!.textContent).toContain("查看更早的 2 轮");
    expect(childSegments().map((el) => roundHeaderOf(el)?.textContent)).toEqual([
      expect.stringContaining("第 3 轮"),
      expect.stringContaining("第 4 轮"),
      expect.stringContaining("第 5 轮"),
    ]);
    expect(childSegments()[0].textContent).not.toContain("子智能体第3轮思考");
    expect(childSegments()[2].textContent).toContain("子智能体第5轮思考");
    expect(childSegments()[2].textContent).toContain(CHILD_FINAL);

    // 展开子级更早入口并任选一轮：仅影响子级分组与计数
    await click(earlierToggle(delegateTool));
    expect(earlierRows(delegateTool).map((el) => el.textContent)).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
    ]);
    await click(earlierRows(delegateTool)[1]);
    expect(earlierToggle(delegateTool)!.textContent).toContain("收起更早的 1 轮");
    expect(earlierRows(delegateTool).map((el) => el.textContent)).toEqual([
      expect.stringContaining("第 1 轮"),
    ]);
    expect(childSegments()[0].textContent).toContain("子智能体第2轮思考：核对检索结果。");
    expect(childSegments()[0].querySelector('[data-testid="process-tool"]')).toBeTruthy();

    // 父级仍为两轮且无更早入口
    expect(processSegments()).toHaveLength(2);
    expect(topLevelEarlier()).toBeNull();
    expect(segmentHeaderTexts()).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
    ]);
  });

  it("待审批：当前轮手动收起后摘要仍标出待审批，审批卡仍在总卡外可操作并完成任务", async () => {
    const h = await setup({
      hostSecurityProfile: "guarded",
      gatedExecutions: [1],
      responses: (host) => [
        toolRound(1, host.id),
        fauxAssistantMessage(
          [
            fauxThinking(ROUND_THOUGHT(2)),
            fauxToolCall(
              "host_exec",
              { host_id: host.id, command: "systemctl restart nginx" },
              { id: "call_approval" },
            ),
          ],
          { stopReason: "toolUse" },
        ),
        finalRound(3),
      ],
    });

    await startNewConversation("@istore 重启 nginx");
    expect(await waitFor(() => Boolean(approvalCard()), 15000)).toBe(true);
    expect(await waitFor(() => processSegments().length === 2, 8000)).toBe(true);
    expect(roundHeaderOf(processSegments()[1])!.textContent).toContain("待审批");
    expect(roundHeaderOf(processSegments()[0])!.textContent).toContain("已完成");

    // 手动收起当前轮：可见摘要仍能识别待审批与动作，审批卡仍在总卡外
    await click(roundHeaderOf(processSegments()[1]));
    const collapsed = roundHeaderOf(processSegments()[1])!;
    expect(collapsed.textContent).toContain("待审批");
    expect(collapsed.textContent).toContain("远程执行受控命令");
    expect(processSegments()[1].textContent).not.toContain(ROUND_THOUGHT(2));
    expect(processCard()!.contains(approvalCard())).toBe(false);
    expect(processCard()!.textContent).toContain("第 1 轮");

    await click(buttonByText("允许本次"));
    expect(await waitFor(() => h.gates.get(1)!.started, 12000)).toBe(true);
    expect(roundHeaderOf(processSegments()[1])!.textContent).toContain("工具执行中");

    h.gates.get(1)!.release();
    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return bubbles.length === 1 && Boolean(bubbles[0].textContent?.includes(FINAL_REPLY_TEXT));
      }, 20000),
    ).toBe(true);
    expect(processCard()!.querySelector('[data-testid="process-card-body"]')).toBeNull();
  });

  it("工具报错：归组后的异常轮仍能从可见摘要识别出错，并可展开定位错误详情", async () => {
    mockSessions([
      {
        id: "u1",
        session_id: "s1",
        role: "user",
        content: "清理磁盘",
        created_at: "",
        sources: [],
      },
      historyMessage(
        Array.from({ length: 6 }, (_, i) => ({
          thought: ROUND_THOUGHT(i + 1),
          text: i === 0 ? INTERMEDIATE_TEXT : undefined,
          tool: {
            name: "host_exec",
            input: { host_id: "h1", command: `check-${i + 1}` },
            output: `OK: check-${i + 1}`,
            error: i === 0 ? "Tool host_exec was blocked by host policy" : undefined,
          },
        })),
      ),
    ]);
    mount("/agentic-chat/s1");
    expect(await waitFor(() => Boolean(processCard()), 10000)).toBe(true);
    await openProcessCard();
    expect(earlierToggle()!.textContent).toContain("查看更早的 3 轮");

    await click(earlierToggle());
    expect(earlierRows()[0].textContent).toContain("第 1 轮");
    expect(earlierRows()[0].textContent).toContain("出错");
    expect(earlierRows()[0].textContent).toContain("远程执行受控命令");

    await click(earlierRows()[0]);
    const round1 = processSegments()[0];
    expect(round1.textContent).toContain(ROUND_THOUGHT(1));
    expect(round1.textContent).toContain("失败");
    const toolCard = round1.querySelector('[data-testid="process-tool"]') as HTMLElement;
    await click(toolCard.querySelector('[data-testid="process-tool-header"]') as HTMLElement);
    expect(toolCard.textContent).toContain("blocked by host policy");
  });
});
