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

// 工单 01：Web「思考与执行过程」中每个推理轮次的编号与执行状态。
// 唯一接缝：`globalThis.fetch` 直连内存 `createApp(runtime).request`（真实 HTTP + SSE），
// 底层只替换外部模型网络边界（fauxProvider）与 SSH 传输边界（hostRunner）；
// 断言只看 Web 工作台可见文本与交互。

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const FINAL_REPLY_TEXT = "主机已连续运行三十八天，负载一切正常。";
const ROUND1_THOUGHT = "第一轮：先确认运行时间和日志。";
const ROUND2_THOUGHT = "第二轮：再看一下负载情况。";
const ROUND3_THOUGHT = "第三轮：信息齐了，可以给出结论。";
const INTERMEDIATE_TEXT = "我先在受控主机上确认一下运行状态。";

let container: HTMLDivElement;
let root: Root | null = null;
let activeRuntime: MemoriaAgentRuntime | null = null;
let activeReleases: Array<() => void> = [];
let restoreFetch: (() => void) | null = null;

async function setup(
  options: { gates?: number; hostSecurityProfile?: string; tokensPerSecond?: number } = {},
) {
  const db = new AppDatabase(":memory:");
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "faux-reasoner", name: "Faux Reasoner", reasoning: true }],
    ...(options.tokensPerSecond
      ? { tokensPerSecond: options.tokensPerSecond, tokenSize: { min: 2, max: 4 } }
      : {}),
  });
  const gates = Array.from({ length: options.gates ?? 0 }, () => {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { started: false, wait, release: () => release() };
  });
  let executions = 0;
  const runtime = await MemoriaAgentRuntime.create({
    db,
    customProviders: [faux.provider],
    hostRunner: async (host: any, command: string) => {
      const gate = gates[executions++];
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
  activeRuntime = runtime;
  activeReleases = gates.map((gate) => gate.release);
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
  for (const release of activeReleases) release();
  activeReleases = [];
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

const processSegments = () =>
  [
    ...(processCard()?.querySelectorAll(
      '[data-testid="process-card-body"] > [data-testid="process-segment"]',
    ) ?? []),
  ] as HTMLElement[];

const roundHeader = (segment: HTMLElement | null | undefined) =>
  (segment?.querySelector('[data-testid="process-round-header"]') as HTMLElement | null) ?? null;

const roundHeaders = (rootEl: HTMLElement | null) =>
  [...(rootEl?.querySelectorAll('[data-testid="process-round-header"]') ?? [])] as HTMLElement[];

const answerBubbles = () =>
  [...container.querySelectorAll('[data-testid="assistant-answer"]')] as HTMLElement[];

const buttonByText = (text: string) =>
  ([...container.querySelectorAll("button")].find((b) =>
    b.textContent?.includes(text),
  ) ?? null) as HTMLElement | null;

const approvalCard = () =>
  container.querySelector('[data-testid="approval-card"]') as HTMLElement | null;

async function openProcessCard() {
  const card = processCard()!;
  if (!card.querySelector('[data-testid="process-card-body"]')) {
    await click(card.querySelector('[data-testid="process-card-toggle"]') as HTMLElement);
  }
}

/** 按用户路径展开某轮详情：只有当前轮默认展开，其余轮次需点开自己的标题行。 */
async function expandRound(segment: HTMLElement | null | undefined) {
  const header = roundHeader(segment);
  if (header?.getAttribute("aria-expanded") === "false") await click(header);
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

describe("工单 01：推理轮次的编号与执行状态", () => {
  it("纯单轮直答：过程卡内标出第 1 轮与已完成，不虚构额外轮次", async () => {
    const h = await setup();
    h.faux.setResponses([fauxAssistantMessage([fauxText(FINAL_REPLY_TEXT)])]);

    await startNewConversation("主机运行多久了");

    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return bubbles.length === 1 && Boolean(bubbles[0].textContent?.includes(FINAL_REPLY_TEXT));
      }, 20000),
    ).toBe(true);

    await openProcessCard();
    const segments = processSegments();
    expect(segments).toHaveLength(1);
    const header = roundHeader(segments[0]);
    expect(header).toBeTruthy();
    expect(header!.textContent).toContain("第 1 轮");
    expect(header!.textContent).toContain("已完成");
    expect(roundHeaders(processCard())).toHaveLength(1);
  });

  it("多轮工具循环：同一请求的并行工具保持同一编号，工具未结束不提前标已完成，下一请求才递增", async () => {
    const h = await setup({ gates: 3 });
    h.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxThinking(ROUND1_THOUGHT),
          fauxText(INTERMEDIATE_TEXT),
          fauxToolCall("host_exec", { host_id: h.host.id, command: "uptime" }, { id: "call_r1a" }),
          fauxToolCall(
            "host_read_log",
            { host_id: h.host.id, path: "/var/log/syslog", lines: 20 },
            { id: "call_r1b" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxThinking(ROUND2_THOUGHT),
          fauxToolCall("host_exec", { host_id: h.host.id, command: "cat /proc/loadavg" }, { id: "call_r2" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxThinking(ROUND3_THOUGHT), fauxText(FINAL_REPLY_TEXT)]),
    ]);

    await startNewConversation("@istore 检查主机状态");

    // 第 1 轮两个并行工具都在执行：整轮仍只有「第 1 轮」，状态为工具执行中而不是已完成
    expect(await waitFor(() => h.gates[0].started && h.gates[1].started, 12000)).toBe(true);
    expect(
      await waitFor(() => {
        const segments = processSegments();
        if (segments.length !== 1) return false;
        const header = roundHeader(segments[0]);
        return Boolean(
          header?.textContent?.includes("第 1 轮") &&
            header.textContent.includes("工具执行中") &&
            header.textContent.includes("远程执行受控命令") &&
            header.textContent.includes("读取主机日志文件末尾"),
        );
      }, 8000),
    ).toBe(true);
    expect(roundHeader(processSegments()[0])!.textContent).not.toContain("已完成");
    expect(processSegments()[0].textContent).not.toContain("第 2 轮");
    expect(processSegments()[0].textContent).toContain(INTERMEDIATE_TEXT);

    // 第 1 轮工具结束，第 2 轮请求发起并执行工具：第 1 轮结算为已完成，第 2 轮单独编号
    h.gates[0].release();
    h.gates[1].release();
    expect(await waitFor(() => h.gates[2].started, 12000)).toBe(true);
    expect(
      await waitFor(() => {
        const segments = processSegments();
        if (segments.length !== 2) return false;
        const first = roundHeader(segments[0])?.textContent ?? "";
        const second = roundHeader(segments[1])?.textContent ?? "";
        return (
          first.includes("第 1 轮") &&
          first.includes("已完成") &&
          second.includes("第 2 轮") &&
          second.includes("工具执行中")
        );
      }, 8000),
    ).toBe(true);
    expect(roundHeader(processSegments()[1])!.textContent).toContain("远程执行受控命令");
    // 当前轮有独立标记，已完成的前序轮不带当前标记
    expect(roundHeader(processSegments()[1])!.getAttribute("aria-current")).toBe("step");
    expect(roundHeader(processSegments()[0])!.getAttribute("aria-current")).toBeNull();

    // 第 2 轮工具结束并产出最终回复：三轮各一条标题，互不重复不跳号
    h.gates[2].release();
    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return bubbles.length === 1 && Boolean(bubbles[0].textContent?.includes(FINAL_REPLY_TEXT));
      }, 20000),
    ).toBe(true);

    await openProcessCard();
    const segments = processSegments();
    expect(segments).toHaveLength(3);
    expect(roundHeaders(processCard()).map((el) => el.textContent)).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
      expect.stringContaining("第 3 轮"),
    ]);
    for (const segment of segments) {
      expect(roundHeader(segment)!.textContent).toContain("已完成");
    }
    expect(roundHeader(segments[0])!.textContent).toContain("远程执行受控命令、读取主机日志文件末尾");
    expect(roundHeader(segments[2])!.textContent).not.toContain("执行");
  });

  it("流式生成阶段：当前轮先显示生成中，工具开始执行后切为工具执行中", async () => {
    const h = await setup({ gates: 1, tokensPerSecond: 12 });
    h.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxThinking("第一轮：先仔细确认受控主机的运行时间与负载水位，再决定下一步。"),
          fauxText("我先在受控主机上确认一下运行状态，然后核对日志里的最近事件。"),
          fauxToolCall("host_exec", { host_id: h.host.id, command: "uptime" }, { id: "call_gen_1" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxThinking(ROUND3_THOUGHT), fauxText(FINAL_REPLY_TEXT)]),
    ]);

    await startNewConversation("@istore 检查主机状态");

    expect(
      await waitFor(() => {
        const header = roundHeader(processSegments()[0]);
        return Boolean(
          header?.textContent?.includes("第 1 轮") && header.textContent.includes("生成中"),
        );
      }, 12000),
    ).toBe(true);
    expect(roundHeader(processSegments()[0])!.textContent).not.toContain("已完成");

    expect(await waitFor(() => h.gates[0].started, 15000)).toBe(true);
    expect(
      await waitFor(() =>
        Boolean(roundHeader(processSegments()[0])?.textContent?.includes("工具执行中")),
      ),
    ).toBe(true);

    h.gates[0].release();
    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return bubbles.length === 1 && Boolean(bubbles[0].textContent?.includes(FINAL_REPLY_TEXT));
      }, 20000),
    ).toBe(true);
  });

  it("待审批：该轮标为待审批且审批卡仍在总卡外可操作，批准后转为工具执行中直至完成", async () => {
    const h = await setup({ gates: 1, hostSecurityProfile: "guarded" });
    h.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxThinking(ROUND1_THOUGHT),
          fauxText(INTERMEDIATE_TEXT),
          fauxToolCall(
            "host_exec",
            { host_id: h.host.id, command: "systemctl restart nginx" },
            { id: "call_appr_1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxThinking(ROUND3_THOUGHT), fauxText(FINAL_REPLY_TEXT)]),
    ]);

    await startNewConversation("@istore 重启 nginx");

    expect(await waitFor(() => Boolean(approvalCard()), 15000)).toBe(true);
    expect(
      await waitFor(() => {
        const header = roundHeader(processSegments()[0]);
        return Boolean(
          header?.textContent?.includes("第 1 轮") &&
            header.textContent.includes("待审批") &&
            header.textContent.includes("远程执行受控命令"),
        );
      }, 8000),
    ).toBe(true);
    const card = processCard()!;
    expect(card.contains(approvalCard())).toBe(false);
    expect(roundHeader(processSegments()[0])!.textContent).not.toContain("已完成");
    expect(roundHeader(processSegments()[0])!.getAttribute("aria-current")).toBe("step");

    await click(buttonByText("允许本次"));
    expect(await waitFor(() => h.gates[0].started, 12000)).toBe(true);
    expect(
      await waitFor(() =>
        Boolean(roundHeader(processSegments()[0])?.textContent?.includes("工具执行中")),
      ),
    ).toBe(true);
    expect(roundHeader(processSegments()[0])!.textContent).not.toContain("待审批");

    h.gates[0].release();
    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return bubbles.length === 1 && Boolean(bubbles[0].textContent?.includes(FINAL_REPLY_TEXT));
      }, 20000),
    ).toBe(true);
    await openProcessCard();
    expect(roundHeaders(processCard()).map((el) => el.textContent)).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
    ]);
    for (const segment of processSegments()) {
      expect(roundHeader(segment)!.textContent).toContain("已完成");
      expect(roundHeader(segment)!.getAttribute("aria-current")).toBeNull();
    }
  });

  it("工具报错：出错轮标为出错且可从标题识别异常，后续轮与最终回复不受影响", async () => {
    const h = await setup();
    const FINAL_AFTER_ERROR = "该命令被安全策略拦截，无法执行。";
    h.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxThinking(ROUND1_THOUGHT),
          fauxToolCall("host_exec", { host_id: h.host.id, command: "rm -rf /" }, { id: "call_err_1" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxThinking(ROUND3_THOUGHT), fauxText(FINAL_AFTER_ERROR)]),
    ]);

    await startNewConversation("@istore 清理磁盘");

    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return bubbles.length === 1 && Boolean(bubbles[0].textContent?.includes(FINAL_AFTER_ERROR));
      }, 20000),
    ).toBe(true);

    await openProcessCard();
    const segments = processSegments();
    expect(segments).toHaveLength(2);
    expect(roundHeader(segments[0])!.textContent).toContain("第 1 轮");
    expect(roundHeader(segments[0])!.textContent).toContain("出错");
    expect(roundHeader(segments[0])!.textContent).toContain("远程执行受控命令");
    expect(roundHeader(segments[0])!.textContent).not.toContain("已完成");
    expect(roundHeader(segments[1])!.textContent).toContain("第 2 轮");
    expect(roundHeader(segments[1])!.textContent).toContain("已完成");
    expect(answerBubbles()[0].textContent).toContain(FINAL_AFTER_ERROR);
  });

  it("中断：历史回看中被中止的末轮标为中断且不冒充已完成，工具详情仍可展开", async () => {
    const h = await setup({ gates: 1 });
    h.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxThinking(ROUND1_THOUGHT),
          fauxToolCall("host_exec", { host_id: h.host.id, command: "uptime" }, { id: "call_int_1" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxThinking(ROUND3_THOUGHT), fauxText(FINAL_REPLY_TEXT)]),
    ]);

    await startNewConversation("@istore 检查主机状态");
    expect(await waitFor(() => h.gates[0].started, 12000)).toBe(true);
    const sessionId = h.db.listConversations()[0].id;
    unmount();

    // 会话被中止（非页面回滚路径，落盘为 interrupted）
    const abortPromise = h.app.request(`/api/conversations/${sessionId}/abort`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    h.gates[0].release();
    const abortRes = await abortPromise;
    expect(abortRes.status).toBe(200);
    const waitMessages = async () =>
      (await (await h.app.request(`/api/conversations/${sessionId}/messages`)).json()) as any[];

    let interrupted = false;
    const start = Date.now();
    while (Date.now() - start < 8000) {
      const msgs = await waitMessages();
      const last = msgs.filter((m) => m.role === "assistant").pop();
      if (last?.status === "interrupted") {
        interrupted = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(interrupted).toBe(true);

    // 重新打开历史会话：末轮标为中断，不显示为已完成也不冒充最终回复
    mount(`/agentic-chat/${sessionId}`);
    expect(await waitFor(() => Boolean(processCard()), 12000)).toBe(true);
    await openProcessCard();
    const segments = processSegments();
    expect(segments).toHaveLength(1);
    const header = roundHeader(segments[0])!;
    expect(header.textContent).toContain("第 1 轮");
    expect(header.textContent).toContain("中断");
    expect(header.textContent).not.toContain("已完成");
    expect(answerBubbles().every((el) => !el.textContent?.includes(FINAL_REPLY_TEXT))).toBe(true);

    const toolCard = segments[0].querySelector('[data-testid="process-tool"]') as HTMLElement;
    await click(toolCard.querySelector('[data-testid="process-tool-header"]') as HTMLElement);
    expect(toolCard.textContent).toContain("输入参数");
    expect(toolCard.textContent).toContain("uptime");
    expect(toolCard.textContent).toContain("Tool host_exec was aborted");
  });

  it("子智能体：父级与子级各自从第 1 轮编号，子级轮次不改变父级编号或总数", async () => {
    const h = await setup();
    const kb = h.db.createKB({ name: "架构文档库", description: "系统架构" });
    await h.runtime.pipeline.ingest({
      kbId: kb.id,
      filename: "redis-ha.md",
      contentBuffer: Buffer.from("Redis 哨兵模式故障转移超时时间默认为 30 秒。"),
      source: "upload",
    });
    const CHILD_FINAL = "子智能体结论：默认超时为 30 秒。";
    const PARENT_FINAL = "父智能体最终回复：Redis 哨兵默认故障转移超时为 30 秒。";
    h.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxThinking("委派子智能体检索 Redis 哨兵配置"),
          fauxToolCall(
            "delegate_subagent",
            { task: "检索 Redis 哨兵故障转移超时时间" },
            { id: "call_sub_1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxThinking("子智能体思考：先查知识库"),
          fauxText("子智能体中途说明：正在检索知识库。"),
          fauxToolCall("kb_search", { query: "Redis 哨兵 故障转移 超时" }, { id: "sub_call_kb" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxThinking("子智能体收尾思考"), fauxText(CHILD_FINAL)]),
      fauxAssistantMessage([fauxThinking("父智能体收尾思考"), fauxText(PARENT_FINAL)]),
    ]);

    await startNewConversation("@架构文档库 Redis 哨兵故障转移超时是多久？");

    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return bubbles.length === 1 && Boolean(bubbles[0].textContent?.includes(PARENT_FINAL));
      }, 25000),
    ).toBe(true);

    await openProcessCard();
    // 父级两轮：第 1 轮委派（含子智能体轨迹）、第 2 轮收尾
    const parentSegments = processSegments();
    expect(parentSegments).toHaveLength(2);
    expect(roundHeaders(processCard()).map((el) => el.textContent)).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
    ]);
    expect(roundHeader(parentSegments[0])!.textContent).toContain("委派子智能体深入处理");
    expect(roundHeader(parentSegments[1])!.textContent).toContain("已完成");

    // 第 1 轮默认只留一行摘要，点开后才能进入委派出的子智能体轨迹
    await expandRound(parentSegments[0]);
    const delegateTool = [...parentSegments[0].querySelectorAll('[data-testid="process-tool"]')].find(
      (el) => el.textContent?.includes("委派子智能体深入处理"),
    ) as HTMLElement;
    await click(delegateTool.querySelector('[data-testid="process-tool-header"]') as HTMLElement);
    const childSegments = [...delegateTool.querySelectorAll('[data-testid="process-segment"]')] as HTMLElement[];
    expect(childSegments).toHaveLength(2);
    // 子级从第 1 轮独立编号，与父级同名不同源，互不影响
    expect(roundHeader(childSegments[0])!.textContent).toContain("第 1 轮");
    expect(roundHeader(childSegments[0])!.textContent).toContain("检索知识库内容");
    expect(roundHeader(childSegments[1])!.textContent).toContain("第 2 轮");
    // 子级同样只默认展开当前轮，第 1 轮点开后可见中途说明
    await expandRound(childSegments[0]);
    expect(childSegments[0].textContent).toContain("子智能体中途说明：正在检索知识库。");
    expect(childSegments[1].textContent).toContain(CHILD_FINAL);
    // 展开子智能体后父级仍是两轮
    const topSegments = processSegments();
    expect(topSegments).toHaveLength(2);
    expect(topSegments.map((seg) => roundHeader(seg)!.textContent)).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
    ]);
  });

  it("历史回看：重开会话仍按轮编号与状态展示，模型信息、上下文、中途说明和工具详情均可访问", async () => {
    const h = await setup({ gates: 1 });
    const PROMPT = "@istore 检查主机状态（历史回看）";
    h.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxThinking(ROUND1_THOUGHT),
          fauxText(INTERMEDIATE_TEXT),
          fauxToolCall("host_exec", { host_id: h.host.id, command: "uptime" }, { id: "call_hist_1" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxThinking(ROUND3_THOUGHT), fauxText(FINAL_REPLY_TEXT)]),
    ]);

    await startNewConversation(PROMPT);
    expect(await waitFor(() => h.gates[0].started, 12000)).toBe(true);
    h.gates[0].release();
    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return bubbles.length === 1 && Boolean(bubbles[0].textContent?.includes(FINAL_REPLY_TEXT));
      }, 20000),
    ).toBe(true);

    const sessionId = h.db.listConversations()[0].id;
    unmount();
    mount(`/agentic-chat/${sessionId}`);
    expect(await waitFor(() => Boolean(processCard()), 12000)).toBe(true);
    // 历史回答默认收起，打开后逐轮核对
    expect(processCard()!.querySelector('[data-testid="process-card-body"]')).toBeNull();
    await openProcessCard();
    const segments = processSegments();
    expect(segments).toHaveLength(2);
    expect(segments.map((seg) => roundHeader(seg)!.textContent)).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
    ]);
    for (const segment of segments) {
      expect(roundHeader(segment)!.textContent).toContain("已完成");
    }
    // 第 1 轮默认只留一行摘要，按用户路径点开后再核对完整信息
    await expandRound(segments[0]);
    for (const segment of segments) {
      expect(segment.textContent).toContain("faux-reasoner");
    }
    expect(segments[0].textContent).toContain(INTERMEDIATE_TEXT);
    expect(segments[0].textContent).toContain("远程执行受控命令");
    expect(segments[1].textContent).toContain(ROUND3_THOUGHT);

    await click(segments[0].querySelector('[data-testid="process-context-toggle"]') as HTMLElement);
    const drawer = segments[0].querySelector('[data-testid="process-context-drawer"]') as HTMLElement;
    expect(drawer.textContent).toContain("输入 (Prompt)");
    expect(drawer.textContent).toContain("历史回看");

    const toolCard = segments[0].querySelector('[data-testid="process-tool"]') as HTMLElement;
    await click(toolCard.querySelector('[data-testid="process-tool-header"]') as HTMLElement);
    expect(toolCard.textContent).toContain("OK: uptime");
  });

  it("旧记录：无 generation 分段的兜底思考与仅 tool 的旧轨迹不虚构推理轮次或空白占位", async () => {
    vi.spyOn(api, "listAgentSessions").mockResolvedValue([
      { id: "legacy", title: "旧会话", thinkingLevel: "high", scope: undefined } as any,
    ]);
    vi.spyOn(api, "listAvailableModels").mockResolvedValue([]);
    vi.spyOn(api, "listKBs").mockResolvedValue([]);
    vi.spyOn(api, "listHosts").mockResolvedValue([]);
    vi.spyOn(api, "getSettings").mockResolvedValue({ llm_model: "faux", default_provider: "faux" } as any);
    vi.spyOn(api, "getAgentMessages").mockResolvedValue([
      {
        id: "legacy_user",
        session_id: "legacy",
        role: "user",
        content: "旧会话问题",
        created_at: "",
        sources: [],
      },
      {
        id: "legacy_assistant_plain",
        session_id: "legacy",
        role: "assistant",
        content: "旧记录直答回复",
        status: "completed",
        created_at: "",
        sources: [],
      },
      {
        id: "legacy_assistant_tool",
        session_id: "legacy",
        role: "assistant",
        content: "旧记录答复正文",
        status: "completed",
        created_at: "",
        sources: [],
        trace: {
          trace_id: "trace_legacy",
          metadata: {},
          spans: [
            {
              id: "legacy_tool_1",
              type: "tool",
              name: "host_exec",
              agent_id: "host_agent",
              agent_name: "HostAgent",
              started_at: "2026-01-01T00:00:00.000Z",
              ended_at: "2026-01-01T00:00:01.000Z",
              data: { input: { command: "uptime" }, output: "OK: uptime" },
            },
          ],
          summary: {
            reasoning: "旧记录里保存的思考内容",
            span_count: 1,
            tool_count: 1,
            model_count: 1,
            error_count: 0,
          },
        },
      },
    ] as any);

    mount("/agentic-chat/legacy");
    expect(await waitFor(() => Boolean(processCard()), 12000)).toBe(true);
    expect(container.querySelectorAll('[data-testid="process-card"]')).toHaveLength(1);
    await openProcessCard();
    const segments = processSegments();
    expect(segments).toHaveLength(1);
    expect(roundHeaders(processCard())).toHaveLength(0);
    expect(segments[0].textContent).not.toContain("第 1 轮");
    expect(segments[0].textContent).toContain("旧记录里保存的思考内容");
    expect(segments[0].textContent).toContain("远程执行受控命令");
    expect(container.textContent).toContain("旧记录直答回复");
  });
});
