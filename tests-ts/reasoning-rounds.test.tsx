// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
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
import {
  answerBubbles,
  approvalCard,
  buttonByText,
  cleanupHarness,
  click,
  container,
  expandRound,
  mount,
  openProcessCard,
  processCard,
  processCards,
  processSegments,
  roundHeaderOf as roundHeader,
  roundHeaders,
  startNewConversation,
  trackHarnessResources,
  unmount,
  waitFor,
} from "./helpers/agentic-chat-harness.tsx";

// 工单 01：Web「思考与执行过程」中每个推理轮次的编号与执行状态。
// 唯一接缝：`globalThis.fetch` 直连内存 `createApp(runtime).request`（真实 HTTP + SSE），
// 底层只替换外部模型网络边界（fauxProvider）与 SSH 传输边界（hostRunner）；
// 断言只看 Web 工作台可见文本与交互。

const FINAL_REPLY_TEXT = "主机已连续运行三十八天，负载一切正常。";
const ROUND1_THOUGHT = "第一轮：先确认运行时间和日志。";
const ROUND2_THOUGHT = "第二轮：再看一下负载情况。";
const ROUND3_THOUGHT = "第三轮：信息齐了，可以给出结论。";
const INTERMEDIATE_TEXT = "我先在受控主机上确认一下运行状态。";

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
  Element.prototype.scrollIntoView = vi.fn();
  trackHarnessResources({
    runtime,
    restoreFetch: () => {
      globalThis.fetch = origFetch;
    },
    releases: gates.map((gate) => gate.release),
  });
  return { db, faux, runtime, app, host, gates };
}

afterEach(async () => {
  await cleanupHarness();
});

/**
 * 按用户路径打开某个过程总卡里的委派子智能体：必要时展开总卡与父级第 1 轮，再点开委派工具卡。
 * 子级分段用取值函数现查：流式与轮询投影可能替换节点，不持有过期引用。
 */
async function openDelegatedChild(card: HTMLElement = processCard()!) {
  if (!card.querySelector('[data-testid="process-card-body"]')) {
    await click(card.querySelector('[data-testid="process-card-toggle"]') as HTMLElement);
  }
  const topSegments = () =>
    [...card.querySelectorAll('[data-testid="process-card-body"] > [data-testid="process-segment"]')].map(
      (el) => el as HTMLElement,
    );
  const delegateTool = () =>
    [...card.querySelectorAll('[data-testid="process-tool"]')].find((el) =>
      el.textContent?.includes("委派子智能体深入处理"),
    ) as HTMLElement;
  await expandRound(topSegments()[0]);
  await click(delegateTool().querySelector('[data-testid="process-tool-header"]') as HTMLElement);
  return {
    parentSegments: topSegments(),
    childSegments: () =>
      [...delegateTool().querySelectorAll('[data-testid="process-segment"]')] as HTMLElement[],
  };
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

    // 已结束的历史回答全部轮次默认收起，点开唯一轮次才见工具详情
    await expandRound(segments[0]);
    const toolCard = segments[0].querySelector('[data-testid="process-tool"]') as HTMLElement;
    await click(toolCard.querySelector('[data-testid="process-tool-header"]') as HTMLElement);
    expect(toolCard.textContent).toContain("输入参数");
    expect(toolCard.textContent).toContain("uptime");
    expect(toolCard.textContent).toContain("Tool host_exec was aborted");
  });

  it("失败：模型调用失败的回答末轮标为出错，错误提醒保留且不冒充最终回复", async () => {
    const h = await setup();
    h.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxThinking(ROUND1_THOUGHT),
          fauxText(INTERMEDIATE_TEXT),
          fauxToolCall("host_exec", { host_id: h.host.id, command: "uptime" }, { id: "call_fail_1" }),
        ],
        { stopReason: "toolUse" },
      ),
      // 非重试类错误，避免等待退避
      fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage: "insufficient_quota: 上游模型额度不足",
      }),
    ]);

    await startNewConversation("@istore 检查主机状态");

    const errorBanner = () =>
      container.querySelector('[data-testid="assistant-error"]') as HTMLElement | null;
    expect(
      await waitFor(() => Boolean(errorBanner()?.textContent?.includes("上游模型额度不足")), 20000),
    ).toBe(true);
    // 中途说明不被冒充为最终回复
    expect(answerBubbles()).toHaveLength(0);
    // 错误提醒仍在过程总卡外部
    expect(processCard()!.contains(errorBanner())).toBe(false);

    await openProcessCard();
    const segments = processSegments();
    expect(segments).toHaveLength(1);
    const header = roundHeader(segments[0])!;
    expect(header.textContent).toContain("第 1 轮");
    expect(header.textContent).toContain("出错");
    expect(header.textContent).not.toContain("已完成");
    expect(roundHeaders(processCard())).toHaveLength(1);
    // 失败回答已落定：唯一轮次默认收起，点开后才见首轮内容和中途说明
    await expandRound(segments[0]);
    expect(segments[0].textContent).toContain(INTERMEDIATE_TEXT);
  });

  it("子智能体中断：被中断回答的子级末轮同样标为中断，与主智能体沿用同一套状态规则", async () => {
    const childSpans = [
      {
        id: "gen_c1",
        type: "generation",
        name: "faux-reasoner",
        agent_id: "orchestrator",
        agent_name: "Orchestrator",
        started_at: "2026-10-27T08:00:01.000Z",
        ended_at: "2026-10-27T08:00:01.500Z",
        duration_ms: 500,
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        data: {
          input: [{ role: "user", content: "检索 Redis 哨兵配置" }],
          output: { thought: "子智能体第1轮思考", tool_calls: [{ id: "sub_call_1" }] },
        },
      },
      {
        id: "sub_call_1",
        type: "tool",
        name: "kb_search",
        agent_id: "knowledge_agent",
        agent_name: "KnowledgeAgent",
        started_at: "2026-10-27T08:00:01.600Z",
        ended_at: "2026-10-27T08:00:01.800Z",
        duration_ms: 200,
        data: { input: { query: "Redis 哨兵" }, output: "命中 1 个切片" },
      },
      {
        id: "gen_c2",
        type: "generation",
        name: "faux-reasoner",
        agent_id: "orchestrator",
        agent_name: "Orchestrator",
        started_at: "2026-10-27T08:00:02.000Z",
        ended_at: "2026-10-27T08:00:02.500Z",
        duration_ms: 500,
        usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
        data: {
          input: [{ role: "user", content: "检索 Redis 哨兵配置" }],
          output: { thought: "子智能体第2轮思考" },
        },
      },
    ];
    const subagentMessage = (id: string, status: string) => ({
      id,
      session_id: "s1",
      role: "assistant",
      content: "",
      status,
      created_at: "",
      sources: [],
      trace: {
        trace_id: `t_${id}`,
        workflow_name: "pi-durable-agent",
        metadata: {},
        spans: [
          {
            id: "gen_p1",
            type: "generation",
            name: "faux-reasoner",
            agent_id: "orchestrator",
            agent_name: "Orchestrator",
            started_at: "2026-10-27T08:00:00.000Z",
            ended_at: "2026-10-27T08:00:00.500Z",
            duration_ms: 500,
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            data: {
              input: [{ role: "user", content: "检查主机状态" }],
              output: {
                thought: "父级委派思考",
                tool_calls: [{ id: "call_sub" }],
              },
            },
          },
          {
            id: "call_sub",
            type: "tool",
            name: "delegate_subagent",
            agent_id: "orchestrator",
            agent_name: "Orchestrator",
            started_at: "2026-10-27T08:00:00.600Z",
            data: {
              input: { task: "检索 Redis 哨兵配置" },
              output: "子智能体完成",
              details: { spans: childSpans },
            },
          },
        ],
      },
    });

    vi.spyOn(api, "listAgentSessions").mockResolvedValue([
      { id: "s1", title: "子智能体中断", thinkingLevel: "medium", scope: undefined } as any,
    ]);
    vi.spyOn(api, "listAvailableModels").mockResolvedValue([]);
    vi.spyOn(api, "listKBs").mockResolvedValue([]);
    vi.spyOn(api, "listHosts").mockResolvedValue([]);
    vi.spyOn(api, "getSettings").mockResolvedValue({
      llm_model: "faux-reasoner",
      default_provider: "faux",
    } as any);
    vi.spyOn(api, "getAgentMessages").mockResolvedValue([
      subagentMessage("msg_done", "completed"),
      subagentMessage("msg_interrupted", "interrupted"),
    ] as any);

    mount("/agentic-chat/s1");
    expect(await waitFor(() => processCards().length === 2, 12000)).toBe(true);
    const [completedCard, interruptedCard] = processCards();

    const completed = await openDelegatedChild(completedCard);
    expect(completed.childSegments()).toHaveLength(2);
    expect(roundHeader(completed.childSegments()[0])!.textContent).toContain("已完成");
    expect(roundHeader(completed.childSegments()[1])!.textContent).toContain("已完成");

    const interrupted = await openDelegatedChild(interruptedCard);
    expect(interrupted.parentSegments).toHaveLength(1);
    expect(roundHeader(interrupted.parentSegments[0])!.textContent).toContain("中断");
    expect(interrupted.childSegments()).toHaveLength(2);
    expect(roundHeader(interrupted.childSegments()[0])!.textContent).toContain("已完成");
    const childLast = roundHeader(interrupted.childSegments()[1])!.textContent ?? "";
    expect(childLast).toContain("第 2 轮");
    expect(childLast).toContain("中断");
    expect(childLast).not.toContain("已完成");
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
    // 已完成的子级同样默认每轮各留一行标题，点开后可见中途说明与结论
    await expandRound(childSegments[0]);
    await expandRound(childSegments[1]);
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
    // 已结束的历史回答每轮默认只留一行标题，按用户路径逐轮点开后再核对完整信息
    await expandRound(segments[0]);
    await expandRound(segments[1]);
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

// 复核修复：第 1 轮的 `delegate_subagent` 已经明确成功结束（有结束时间与结论）时，
// 子级轨迹是既成事实，不再继承父级后续的在途/失败/中断状态；未完成或自身出错的委派仍沿用现有证据。
describe("子智能体：已成功结束的委派不继承父级后续状态", () => {
  const CHILD_FINAL = "子智能体结论：默认超时为 30 秒。";
  const PARENT_FINAL = "父智能体最终回复：Redis 哨兵默认故障转移超时为 30 秒。";
  const PARENT_ROUND2_THOUGHT = `父智能体第2轮思考：${"核对 Redis 哨兵故障转移超时的配置来源与默认值。".repeat(12)}`;

  const delegateRound = () =>
    fauxAssistantMessage(
      [
        fauxThinking("父级第1轮思考：先委派子智能体检索配置。"),
        fauxToolCall(
          "delegate_subagent",
          { task: "检索 Redis 哨兵故障转移超时时间" },
          { id: "call_sub" },
        ),
      ],
      { stopReason: "toolUse" },
    );

  const childSearchRound = () =>
    fauxAssistantMessage(
      [
        fauxThinking("子智能体第1轮思考：查知识库。"),
        fauxToolCall("kb_search", { query: "Redis 哨兵 超时" }, { id: "sub_call_kb" }),
      ],
      { stopReason: "toolUse" },
    );

  const childFinalRound = () =>
    fauxAssistantMessage([fauxThinking("子智能体第2轮思考：给结论。"), fauxText(CHILD_FINAL)]);

  const childHeaderTexts = (segments: HTMLElement[]) =>
    segments.map((segment) => roundHeader(segment)?.textContent ?? "");

  it("父级第 2 轮仍在生成：已结束委派的子级各轮保持已完成，不被标成当前轮或进行中", async () => {
    const h = await setup({ tokensPerSecond: 12 });
    const kb = h.db.createKB({ name: "架构文档库", description: "系统架构" });
    await h.runtime.pipeline.ingest({
      kbId: kb.id,
      filename: "redis-ha.md",
      contentBuffer: Buffer.from("Redis 哨兵模式故障转移超时时间默认为 30 秒。"),
      source: "upload",
    });
    h.faux.setResponses([
      delegateRound(),
      childSearchRound(),
      childFinalRound(),
      fauxAssistantMessage([fauxThinking(PARENT_ROUND2_THOUGHT), fauxText(PARENT_FINAL)]),
    ]);

    await startNewConversation("@架构文档库 Redis 哨兵故障转移超时是多久？");

    // 父级第 2 轮正在流式生成：当前轮在父级
    expect(
      await waitFor(() => {
        const segments = processSegments();
        if (segments.length !== 2) return false;
        return Boolean(roundHeader(segments[1])?.textContent?.includes("生成中"));
      }, 20000),
    ).toBe(true);
    expect(roundHeader(processSegments()[1])!.getAttribute("aria-current")).toBe("step");

    const { childSegments } = await openDelegatedChild();
    expect(childSegments()).toHaveLength(2);
    for (const header of childHeaderTexts(childSegments())) {
      expect(header).toContain("已完成");
      expect(header).not.toContain("生成中");
      expect(header).not.toContain("工具执行中");
      expect(header).not.toContain("中断");
      expect(header).not.toContain("出错");
    }
    // 已完成的子级每轮各占一行标题且全部收起，父级仍在生成也不自动展开子级末轮
    for (const segment of childSegments()) {
      expect(roundHeader(segment)!.getAttribute("aria-expanded")).toBe("false");
      expect(segment.textContent).not.toContain("子智能体第");
      expect(segment.textContent).not.toContain(CHILD_FINAL);
    }
    // 父级在途不是子级末轮成为「当前轮」的理由
    expect(roundHeader(childSegments()[1])!.getAttribute("aria-current")).toBeNull();

    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return bubbles.length === 1 && Boolean(bubbles[0].textContent?.includes(PARENT_FINAL));
      }, 30000),
    ).toBe(true);
  }, 45000);

  it("父级最终失败：已完成子级的末轮保持已完成，子级自身报错轮与父级末轮仍按现有证据显示", async () => {
    const h = await setup();
    h.faux.setResponses([
      delegateRound(),
      // 子级第 1 轮调用被策略拦截的命令：子级自身证据里就有出错轮
      fauxAssistantMessage(
        [
          fauxThinking("子智能体第1轮思考：清理磁盘。"),
          fauxToolCall("host_exec", { host_id: h.host.id, command: "rm -rf /" }, { id: "sub_call_1" }),
        ],
        { stopReason: "toolUse" },
      ),
      childFinalRound(),
      // 父级第 2 轮模型调用失败（非重试类错误，避免等待退避）
      fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage: "insufficient_quota: 上游模型额度不足",
      }),
    ]);

    await startNewConversation("@istore 检查主机状态");

    expect(
      await waitFor(
        () =>
          Boolean(
            container
              .querySelector('[data-testid="assistant-error"]')
              ?.textContent?.includes("上游模型额度不足"),
          ),
        20000,
      ),
    ).toBe(true);

    const { childSegments } = await openDelegatedChild();
    expect(processSegments()).toHaveLength(1);
    expect(roundHeader(processSegments()[0])!.textContent).toContain("出错");
    expect(childSegments()).toHaveLength(2);
    // 子级自身证据（被拦截的工具）仍标为出错
    expect(roundHeader(childSegments()[0])!.textContent).toContain("出错");
    // 子级已完成收尾轮保持已完成，不被父级的失败改成出错
    const childLast = roundHeader(childSegments()[1])!.textContent ?? "";
    expect(childLast).toContain("第 2 轮");
    expect(childLast).toContain("已完成");
    expect(childLast).not.toContain("出错");
  }, 40000);

  it("父级最终中断：已完成子级的末轮保持已完成，父级自己的末轮仍标为中断", async () => {
    const h = await setup({ gates: 1 });
    const kb = h.db.createKB({ name: "架构文档库", description: "系统架构" });
    await h.runtime.pipeline.ingest({
      kbId: kb.id,
      filename: "redis-ha.md",
      contentBuffer: Buffer.from("Redis 哨兵模式故障转移超时时间默认为 30 秒。"),
      source: "upload",
    });
    h.faux.setResponses([
      delegateRound(),
      childSearchRound(),
      childFinalRound(),
      fauxAssistantMessage(
        [
          fauxThinking("父智能体第2轮思考：再确认主机状态。"),
          fauxToolCall("host_exec", { host_id: h.host.id, command: "uptime" }, { id: "call_r2" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxThinking("父智能体收尾思考"), fauxText(PARENT_FINAL)]),
    ]);

    await startNewConversation("@istore @架构文档库 检查 Redis 哨兵默认超时与主机状态");
    expect(await waitFor(() => h.gates[0].started, 15000)).toBe(true);
    const sessionId = h.db.listConversations()[0].id;
    unmount();

    // 会话被中止（非页面回滚路径，落盘为 interrupted）
    const abortPromise = h.app.request(`/api/conversations/${sessionId}/abort`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    h.gates[0].release();
    expect((await abortPromise).status).toBe(200);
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

    mount(`/agentic-chat/${sessionId}`);
    expect(await waitFor(() => Boolean(processCard()), 12000)).toBe(true);
    const { childSegments } = await openDelegatedChild();
    expect(processSegments()).toHaveLength(2);
    expect(roundHeader(processSegments()[0])!.textContent).toContain("已完成");
    expect(roundHeader(processSegments()[1])!.textContent).toContain("中断");
    expect(childSegments()).toHaveLength(2);
    for (const header of childHeaderTexts(childSegments())) {
      expect(header).toContain("已完成");
      expect(header).not.toContain("中断");
    }
  }, 40000);

  it("委派自身未完成（工具 span 报错）：子级仍沿用父级终态，不一刀切屏蔽父级状态", async () => {
    const h = await setup();
    const kb = h.db.createKB({ name: "架构文档库", description: "系统架构" });
    await h.runtime.pipeline.ingest({
      kbId: kb.id,
      filename: "redis-ha.md",
      contentBuffer: Buffer.from("Redis 哨兵模式故障转移超时时间默认为 30 秒。"),
      source: "upload",
    });
    h.faux.setResponses([
      delegateRound(),
      childSearchRound(),
      // 子级模型调用失败 → 委派未完成（工具 span 带 error），子级轨迹仍已落盘
      fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage: "insufficient_quota: 上游模型额度不足",
      }),
      // 父级第 2 轮同样失败 → 回答终态 failed
      fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage: "insufficient_quota: 上游模型额度不足",
      }),
    ]);

    await startNewConversation("@架构文档库 检查 Redis 哨兵默认超时");

    expect(
      await waitFor(
        () =>
          Boolean(
            container
              .querySelector('[data-testid="assistant-error"]')
              ?.textContent?.includes("上游模型额度不足"),
          ),
        20000,
      ),
    ).toBe(true);

    const { childSegments } = await openDelegatedChild();
    expect(processSegments()).toHaveLength(1);
    expect(roundHeader(processSegments()[0])!.textContent).toContain("出错");
    expect(childSegments().length).toBeGreaterThan(0);
    // 委派未成功结束：子级末轮仍按父级终态显示为出错（现有证据规则）
    const childLast = roundHeader(childSegments()[childSegments().length - 1])!.textContent ?? "";
    expect(childLast).toContain("出错");
    expect(childLast).not.toContain("已完成");
  }, 40000);
});
