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
  mockSessions,
  mount,
  openProcessCard,
  processCard,
  processSegments,
  roundHeaderOf,
  roundHeaders,
  segmentHeaderTexts,
  startNewConversation,
  trackHarnessResources,
  unmount,
  waitFor,
} from "./helpers/agentic-chat-harness.tsx";

// 工单 01：逐行展示全部推理轮次并保留运行中的阅读位置。
// 每个有编号的推理轮次各占一行标题（无较早轮次分组），当前轮默认展开，
// 其余轮次一行且可单独点开；用户的手动开合与阅读位置跨增量/轮询/新轮次保持。
// 唯一接缝：`globalThis.fetch` 直连内存 `createApp(runtime).request`（真实 HTTP + SSE），
// 底层只替换外部模型网络边界（fauxProvider）与 SSH 传输边界（hostRunner）；
// 断言只看 Web 工作台可见文本与交互。

const FINAL_REPLY_TEXT = "二十轮排查完成，主机状态正常。";
const INTERMEDIATE_TEXT = "我先在受控主机上确认一下运行状态。";
const ROUND_THOUGHT = (round: number) => `第${round}轮思考：核对第 ${round} 项检查。`;
const ROUND20_THOUGHT = Array.from(
  { length: 5 },
  (_, i) => `第20轮思考第${i + 1}行：核对第 20 项检查。`,
).join("\n");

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
  Element.prototype.scrollIntoView = vi.fn();
  faux.setResponses(options.responses(host));
  trackHarnessResources({
    runtime,
    restoreFetch: () => {
      globalThis.fetch = origFetch;
    },
    releases: [...gates.values()].map((gate) => gate.release),
  });
  return { db, faux, runtime, app, host, kb, gates };
}

afterEach(async () => {
  await cleanupHarness();
});

/** 主级标题文本：按可见轮次顺序。 */

const headerTexts = (scope: ParentNode | null) =>
  roundHeaders(scope).map((el) => el.textContent ?? "");

const processLayers = (segment: HTMLElement) =>
  [
    ...segment.querySelectorAll(
      '[data-testid="process-thinking"], [data-testid="process-mid-text"], [data-testid="process-tool"]',
    ),
  ]
    .filter((el) => el.closest('[data-testid="process-segment"]') === segment)
    .map((el) => el.getAttribute("data-testid"));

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

describe("工单 01：逐行展示全部推理轮次并保留运行中的开合", () => {
  it("在途从第 1 轮推进到第 4 轮：各轮标题按序直接可见、分隔线保留，仅当前轮默认展开", async () => {
    const h = await setup({
      responses: (host) => [
        toolRound(1, host.id, INTERMEDIATE_TEXT),
        toolRound(2, host.id),
        toolRound(3, host.id),
        toolRound(4, host.id),
        finalRound(5),
      ],
      gatedExecutions: [0, 3],
    });

    await startNewConversation("@istore 全面排查主机");

    // 第 1 轮工具执行中：只有一个轮次标题
    expect(await waitFor(() => h.gates.get(0)!.started, 15000)).toBe(true);
    expect(await waitFor(() => processSegments().length === 1, 8000)).toBe(true);
    expect(headerTexts(processCard())).toEqual([expect.stringContaining("第 1 轮")]);
    expect(roundHeaders(processCard())[0].getAttribute("aria-current")).toBe("step");
    expect(processSegments()[0].textContent).toContain(ROUND_THOUGHT(1));
    expect(processSegments()[0].textContent).toContain(INTERMEDIATE_TEXT);

    // 推进到第 4 轮：四个标题按序直接可见，标题间保留分隔线
    h.gates.get(0)!.release();
    expect(await waitFor(() => h.gates.get(3)!.started, 15000)).toBe(true);
    expect(await waitFor(() => processSegments().length === 4, 8000)).toBe(true);
    expect(headerTexts(processCard())).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
      expect.stringContaining("第 3 轮"),
      expect.stringContaining("第 4 轮"),
    ]);
    expect(
      [...processCard()!.querySelectorAll('[data-testid="process-segment-divider"]')],
    ).toHaveLength(3);
    expect(processCard()!.textContent).not.toContain("更早");

    // 只有当前轮（第 4 轮）默认展开，前 3 轮各一行且不铺开详情
    const segmentsAtFour = processSegments();
    for (const round of [1, 2, 3]) {
      expect(segmentsAtFour[round - 1].textContent).toContain(`第 ${round} 轮`);
      expect(segmentsAtFour[round - 1].textContent).not.toContain(ROUND_THOUGHT(round));
      expect(segmentsAtFour[round - 1].querySelector('[data-testid="process-tool"]')).toBeNull();
    }
    expect(segmentsAtFour[3].textContent).toContain(ROUND_THOUGHT(4));
    expect(segmentsAtFour[3].querySelector('[data-testid="process-tool"]')).toBeTruthy();
    expect(roundHeaders(processCard())[3].getAttribute("aria-current")).toBe("step");
    expect(roundHeaders(processCard())[0].getAttribute("aria-current")).toBeNull();
    // 收起的历史轮标题本身可读：状态与动作一目了然
    expect(roundHeaders(processCard())[0].textContent).toContain("已完成");
    expect(roundHeaders(processCard())[0].textContent).toContain("远程执行受控命令");

    h.gates.get(3)!.release();
  }, 30000);

  it("第 20 轮生成中：前 19 轮各一行、第 20 轮预览最新 3 行，可直接点开第 1 轮、同时展开多轮与收起当前轮", async () => {
    const h = await setup({
      responses: (host) => [
        ...Array.from({ length: 19 }, (_, i) => toolRound(i + 1, host.id)),
        fauxAssistantMessage(
          [
            fauxThinking(ROUND20_THOUGHT),
            fauxToolCall(
              "host_exec",
              { host_id: host.id, command: "cat /proc/uptime" },
              { id: "call_r20" },
            ),
          ],
          { stopReason: "toolUse" },
        ),
        finalRound(21),
      ],
      gatedExecutions: [19],
    });

    await startNewConversation("@istore 逐轮核对二十项检查");
    expect(await waitFor(() => h.gates.get(19)!.started, 20000)).toBe(true);
    expect(await waitFor(() => processSegments().length === 20, 8000)).toBe(true);

    const headers = roundHeaders(processCard());
    expect(headers).toHaveLength(20);
    expect(headers.map((el) => el.textContent)).toEqual(
      Array.from({ length: 20 }, (_, i) => expect.stringContaining(`第 ${i + 1} 轮`)),
    );
    expect(
      [...processCard()!.querySelectorAll('[data-testid="process-segment-divider"]')],
    ).toHaveLength(19);
    expect(processCard()!.textContent).not.toContain("更早");

    // 前 19 轮各一行（详情收起），第 20 轮默认展开并预览最新 3 行思考
    const segmentsAtTwenty = processSegments();
    for (let index = 0; index < 19; index++) {
      expect(segmentsAtTwenty[index].querySelector('[data-testid="process-thinking"]')).toBeNull();
      expect(segmentsAtTwenty[index].textContent).not.toContain(`第${index + 1}轮思考`);
    }
    const current = segmentsAtTwenty[19];
    const preview = current.querySelector('[data-testid="process-thinking-preview"]') as HTMLElement;
    expect(preview.textContent).toContain(ROUND20_THOUGHT);
    expect(preview.style.maxHeight).toBeTruthy();
    expect(
      current.querySelector('[data-testid="process-thinking-toggle"]')?.textContent,
    ).toContain("查看全文");
    expect(headers[19].getAttribute("aria-current")).toBe("step");
    expect(headers[0].getAttribute("aria-current")).toBeNull();

    // 直接点击第 1 轮即可看详情，同时第 20 轮保持展开（允许多轮同时展开）
    await click(headers[0]);
    expect(processSegments()[0].textContent).toContain(ROUND_THOUGHT(1));
    expect(processSegments()[0].querySelector('[data-testid="process-tool"]')).toBeTruthy();
    expect(processSegments()[19].textContent).toContain(ROUND20_THOUGHT);
    expect(roundHeaders(processCard())).toHaveLength(20);

    // 单独收起当前轮：只收起详情，标题留在原位，其他已展开轮次不受影响
    await click(roundHeaders(processCard())[19]);
    expect(roundHeaders(processCard())).toHaveLength(20);
    expect(roundHeaders(processCard())[19].textContent).toContain("第 20 轮");
    expect(roundHeaders(processCard())[19].getAttribute("aria-expanded")).toBe("false");
    expect(processSegments()[19].textContent).not.toContain(ROUND20_THOUGHT);
    expect(processSegments()[0].textContent).toContain(ROUND_THOUGHT(1));

    h.gates.get(19)!.release();
    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return bubbles.length === 1 && Boolean(bubbles[0].textContent?.includes(FINAL_REPLY_TEXT));
      }, 20000),
    ).toBe(true);
  }, 45000);

  it("第 20 轮完成：总卡自动收起保留统计，重开后 20 个标题仍按序直接可见", async () => {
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
    expect(roundHeaders(processCard()).map((el) => el.textContent)).toEqual(
      Array.from({ length: 20 }, (_, i) => expect.stringContaining(`第 ${i + 1} 轮`)),
    );
    expect(processSegments()).toHaveLength(20);
    expect(
      [...processCard()!.querySelectorAll('[data-testid="process-segment-divider"]')],
    ).toHaveLength(19);
    expect(processCard()!.textContent).not.toContain("更早");
    // 任意一轮都能单独打开
    await click(roundHeaders(processCard())[0]);
    expect(processSegments()[0].textContent).toContain(ROUND_THOUGHT(1));
    expect(processSegments()[0].textContent).toContain("远程执行受控命令");
  }, 40000);

  it("手动展开第 2 轮后推进至第 5 轮：第 2 轮保持展开，收起后仍留 5 行标题", async () => {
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

    // 第 3 轮工具执行中：第 2 轮是自动收起的单行标题，用户主动点开
    const round2AtThree = processSegments()[1];
    expect(round2AtThree.textContent).not.toContain(ROUND_THOUGHT(2));
    await click(roundHeaderOf(round2AtThree));
    expect(processSegments()[1].textContent).toContain(ROUND_THOUGHT(2));
    expect(processSegments()[1].querySelector('[data-testid="process-tool"]')).toBeTruthy();

    // 推进到第 5 轮：五个标题直接可见，用户展开过的第 2 轮保持展开，新一轮按默认规则展开
    h.gates.get(2)!.release();
    expect(await waitFor(() => h.gates.get(4)!.started, 15000)).toBe(true);
    expect(await waitFor(() => processSegments().length === 5, 8000)).toBe(true);
    expect(segmentHeaderTexts()).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
      expect.stringContaining("第 3 轮"),
      expect.stringContaining("第 4 轮"),
      expect.stringContaining("第 5 轮"),
    ]);
    const segmentsAtFive = processSegments();
    expect(segmentsAtFive[0].textContent).not.toContain(ROUND_THOUGHT(1));
    expect(segmentsAtFive[1].textContent).toContain(ROUND_THOUGHT(2));
    expect(segmentsAtFive[2].textContent).not.toContain(ROUND_THOUGHT(3));
    expect(segmentsAtFive[3].textContent).not.toContain(ROUND_THOUGHT(4));
    expect(segmentsAtFive[4].textContent).toContain(ROUND_THOUGHT(5));

    // 手动收起第 2 轮：只收起该轮详情，5 个标题仍在原位
    await click(roundHeaderOf(processSegments()[1]));
    expect(processSegments()[1].textContent).not.toContain(ROUND_THOUGHT(2));
    expect(processSegments()[1].textContent).toContain("第 2 轮");
    expect(headerTexts(processCard())).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
      expect.stringContaining("第 3 轮"),
      expect.stringContaining("第 4 轮"),
      expect.stringContaining("第 5 轮"),
    ]);
    expect(processSegments().length).toBe(5);
    expect(processSegments()[4].textContent).toContain(ROUND_THOUGHT(5));

    h.gates.get(4)!.release();
  });

  it("历史回看：六个标题按时间顺序直接可见，任意一轮可独立展开查看原有信息、上下文与工具详情", async () => {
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

    expect(segmentHeaderTexts()).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
      expect.stringContaining("第 3 轮"),
      expect.stringContaining("第 4 轮"),
      expect.stringContaining("第 5 轮"),
      expect.stringContaining("第 6 轮"),
    ]);
    expect(processSegments()).toHaveLength(6);
    expect(
      [...processCard()!.querySelectorAll('[data-testid="process-segment-divider"]')],
    ).toHaveLength(5);
    expect(processCard()!.textContent).not.toContain("更早");
    // 非当前轮各一行：不铺开各自详情
    expect(processSegments()[0].textContent).not.toContain(ROUND_THOUGHT(1));
    expect(processSegments()[2].textContent).not.toContain(ROUND_THOUGHT(3));

    // 直接点击第 2 轮标题：原有内容按原顺序呈现，其余标题位置与开合不变
    await click(roundHeaderOf(processSegments()[1]));
    expect(processSegments()).toHaveLength(6);
    expect(processSegments()[0].textContent).not.toContain(ROUND_THOUGHT(1));
    expect(processSegments()[3].textContent).not.toContain(ROUND_THOUGHT(4));
    const round2 = processSegments()[1];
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

    // 再点一次收起第 2 轮：只收起该轮详情，6 个标题仍在原位
    await click(roundHeaderOf(processSegments()[1]));
    expect(processSegments()).toHaveLength(6);
    expect(processSegments()[1].textContent).not.toContain(ROUND_THOUGHT(2));
    expect(processSegments()[1].textContent).toContain("第 2 轮");
  });

  it("轮询刷新尊重手动展开与收起：同一轮不被强行展开，手动打开的其他轮次不被关闭", async () => {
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
    expect(await waitFor(() => processSegments().length === 5, 10000)).toBe(true);
    expect(segmentHeaderTexts()).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
      expect.stringContaining("第 3 轮"),
      expect.stringContaining("第 4 轮"),
      expect.stringContaining("第 5 轮"),
    ]);

    // 同时手动展开第 2、3 轮，再手动收起当前第 5 轮
    await click(roundHeaderOf(processSegments()[1]));
    await click(roundHeaderOf(processSegments()[2]));
    expect(processSegments()[1].textContent).toContain(ROUND_THOUGHT(2));
    expect(processSegments()[2].textContent).toContain(ROUND_THOUGHT(3));
    await click(roundHeaderOf(processSegments()[4]));
    expect(processSegments()[4].textContent).not.toContain(ROUND_THOUGHT(5));
    expect(roundHeaderOf(processSegments()[4])!.textContent).toContain("第 5 轮");

    // 等待两轮轮询刷新：多轮同时展开、当前轮仍保持收起，标题仍为 5 行
    const pollsAfterChoices = polls;
    expect(await waitFor(() => polls >= pollsAfterChoices + 2, 9000)).toBe(true);
    expect(processSegments().length).toBe(5);
    expect(processSegments()[1].textContent).toContain(ROUND_THOUGHT(2));
    expect(processSegments()[2].textContent).toContain(ROUND_THOUGHT(3));
    expect(processSegments()[4].textContent).not.toContain(ROUND_THOUGHT(5));
    expect(processSegments()[4].textContent).toContain("第 5 轮");

    // 手动收起第 2 轮并等待轮询刷新：仍保持收起，其他轮次不受影响
    await click(roundHeaderOf(processSegments()[1]));
    expect(processSegments()[1].textContent).not.toContain(ROUND_THOUGHT(2));
    expect(processSegments()[2].textContent).toContain(ROUND_THOUGHT(3));
    const pollsAfterCollapse = polls;
    expect(await waitFor(() => polls >= pollsAfterCollapse + 2, 9000)).toBe(true);
    expect(processSegments()[1].textContent).not.toContain(ROUND_THOUGHT(2));
    expect(processSegments()[2].textContent).toContain(ROUND_THOUGHT(3));
    expect(roundHeaderOf(processSegments()[1])!.textContent).toContain("第 2 轮");
  });

  it("运行中重载：逐行恢复全部轮次标题，仅当前轮展开，放行完成后自动收起", async () => {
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
    expect(await waitFor(() => processSegments().length === 4, 12000)).toBe(true);
    expect(segmentHeaderTexts()).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
      expect.stringContaining("第 3 轮"),
      expect.stringContaining("第 4 轮"),
    ]);
    expect(processCard()!.textContent).not.toContain("更早");
    expect(processSegments()[0].textContent).not.toContain(ROUND_THOUGHT(1));
    expect(processSegments()[1].textContent).not.toContain(ROUND_THOUGHT(2));
    expect(processSegments()[2].textContent).not.toContain(ROUND_THOUGHT(3));
    expect(processSegments()[3].textContent).toContain(ROUND_THOUGHT(4));
    expect(processSegments()[3].querySelector('[data-testid="process-tool"]')).toBeTruthy();

    h.gates.get(3)!.release();
    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return bubbles.length === 1 && Boolean(bubbles[0].textContent?.includes(FINAL_REPLY_TEXT));
      }, 20000),
    ).toBe(true);
    expect(processCard()!.querySelector('[data-testid="process-card-body"]')).toBeNull();
  });

  it("子智能体：五轮各自从第 1 轮编号并逐行直接可见，父子开合互不影响", async () => {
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
    // 父级两轮：第 1 轮只留一行需点开才能进入委派
    expect(segmentHeaderTexts()).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
    ]);
    expect(processCard()!.textContent).not.toContain("更早");
    expect(roundHeaderOf(processSegments()[0])!.textContent).toContain("委派子智能体深入处理");

    // 点开父级第 1 轮才能进入子智能体轨迹
    await click(roundHeaderOf(processSegments()[0]));
    const delegateTool = [
      ...processSegments()[0].querySelectorAll('[data-testid="process-tool"]'),
    ].find((el) => el.textContent?.includes("委派子智能体深入处理")) as HTMLElement;
    await click(delegateTool.querySelector('[data-testid="process-tool-header"]') as HTMLElement);

    const childSegments = () =>
      [...delegateTool.querySelectorAll('[data-testid="process-segment"]')] as HTMLElement[];
    // 子级五轮各自从第 1 轮编号，逐行直接可见且全部默认收起（含末轮），无分组入口
    expect(childSegments()).toHaveLength(5);
    expect(childSegments().map((el) => roundHeaderOf(el)?.textContent)).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
      expect.stringContaining("第 3 轮"),
      expect.stringContaining("第 4 轮"),
      expect.stringContaining("第 5 轮"),
    ]);
    expect(delegateTool.textContent).not.toContain("更早");
    // 已完成的子智能体轨迹每轮只留一行标题：不铺开各自详情，末轮也不例外
    for (let index = 0; index < 5; index++) {
      expect(roundHeaderOf(childSegments()[index])!.getAttribute("aria-expanded")).toBe("false");
      expect(childSegments()[index].textContent).not.toContain(`子智能体第${index + 1}轮思考`);
      expect(childSegments()[index].querySelector('[data-testid="process-tool"]')).toBeNull();
    }

    // 独立开合子级第 2 轮：只影响子级该轮，不影响父级轮次与编号
    await click(roundHeaderOf(childSegments()[1]));
    expect(childSegments()[1].textContent).toContain("子智能体第2轮思考：核对检索结果。");
    expect(childSegments()[1].querySelector('[data-testid="process-tool"]')).toBeTruthy();
    expect(childSegments()[0].textContent).not.toContain("子智能体第1轮思考");
    expect(childSegments()[4].textContent).not.toContain("子智能体第5轮思考");
    await click(roundHeaderOf(childSegments()[1]));
    expect(childSegments()[1].textContent).not.toContain("子智能体第2轮思考");
    expect(childSegments()).toHaveLength(5);

    // 父级仍为两轮，标题、开合状态与编号不受子级开合影响
    expect(processSegments()).toHaveLength(2);
    expect(segmentHeaderTexts()).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
    ]);
    expect(roundHeaders(processCard())[0].getAttribute("aria-expanded")).toBe("true");
    expect(roundHeaders(processCard())[1].getAttribute("aria-expanded")).toBe("false");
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
    // 完成后重开：三轮均默认收起并保留已完成状态，审批不再阻塞
    await openProcessCard();
    expect(processSegments()).toHaveLength(3);
    expect(
      roundHeaders(processCard()).every((el) => el.getAttribute("aria-expanded") === "false"),
    ).toBe(true);
    for (const segment of processSegments()) {
      expect(roundHeaderOf(segment)!.textContent).toContain("已完成");
    }
  });

  it("工具报错：异常轮可直接从标题定位出错，展开后核对错误详情", async () => {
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
    // 六个标题直接可见：第 1 轮标题上就能看到出错与动作
    expect(segmentHeaderTexts()).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
      expect.stringContaining("第 3 轮"),
      expect.stringContaining("第 4 轮"),
      expect.stringContaining("第 5 轮"),
      expect.stringContaining("第 6 轮"),
    ]);
    expect(processSegments()).toHaveLength(6);
    expect(processCard()!.textContent).not.toContain("更早");
    expect(roundHeaderOf(processSegments()[0])!.textContent).toContain("出错");
    expect(roundHeaderOf(processSegments()[0])!.textContent).toContain("远程执行受控命令");
    expect(roundHeaderOf(processSegments()[1])!.textContent).toContain("已完成");
    // 已结束历史回看：六个轮次标题全部默认收起（含末轮），异常行可直接点开
    expect(
      roundHeaders(processCard()).every((el) => el.getAttribute("aria-expanded") === "false"),
    ).toBe(true);

    // 点开异常轮即可定位错误详情，其他轮标题留在原位
    await click(roundHeaderOf(processSegments()[0]));
    const round1 = processSegments()[0];
    expect(processSegments()).toHaveLength(6);
    expect(round1.textContent).toContain(ROUND_THOUGHT(1));
    expect(round1.textContent).toContain("失败");
    const toolCard = round1.querySelector('[data-testid="process-tool"]') as HTMLElement;
    await click(toolCard.querySelector('[data-testid="process-tool-header"]') as HTMLElement);
    expect(toolCard.textContent).toContain("blocked by host policy");
  });
});

describe("工单 02：已结束回答重开时所有轮次默认收起", () => {
  it("20 轮回答完成后重开总卡：20 个标题全部收起，点开末轮才见详情，合上再开与整页重载仍全部收起", async () => {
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

    const allCollapsed = () => {
      const headers = roundHeaders(processCard());
      return (
        headers.length === 20 &&
        headers.every((el) => el.getAttribute("aria-expanded") === "false")
      );
    };
    // 整次回答结束：总卡自动收起并保留统计
    expect(processCard()!.querySelector('[data-testid="process-card-body"]')).toBeNull();
    expect(processCard()!.textContent).toContain("20 轮推理");
    expect(processCard()!.textContent).toContain("19 次工具调用");
    expect(processCard()!.textContent).toContain("tokens");

    // 重开总卡：20 个标题按序全部收起，末轮不例外
    await openProcessCard();
    expect(segmentHeaderTexts()).toEqual(
      Array.from({ length: 20 }, (_, i) => expect.stringContaining(`第 ${i + 1} 轮`)),
    );
    expect(allCollapsed()).toBe(true);
    expect(roundHeaderOf(processSegments()[19])!.textContent).toContain("已完成");
    for (let i = 0; i < 20; i++) {
      expect(processSegments()[i].textContent).not.toContain(ROUND_THOUGHT(i + 1));
    }
    expect(processCard()!.querySelector('[data-testid="process-thinking"]')).toBeNull();

    // 点击末轮标题才看到其详情，其余轮次保持收起
    await click(roundHeaders(processCard())[19]);
    expect(roundHeaders(processCard())[19].getAttribute("aria-expanded")).toBe("true");
    expect(processSegments()[19].textContent).toContain(ROUND_THOUGHT(20));
    expect(processSegments()[19].querySelector('[data-testid="process-thinking"]')).toBeTruthy();
    expect(processSegments()[0].textContent).not.toContain(ROUND_THOUGHT(1));

    // 再次合上并重开总卡：全部轮次重新默认收起
    await click(processCard()!.querySelector('[data-testid="process-card-toggle"]') as HTMLElement);
    expect(processCard()!.querySelector('[data-testid="process-card-body"]')).toBeNull();
    await openProcessCard();
    expect(allCollapsed()).toBe(true);

    // 整页重载（重新从历史消息恢复）：总卡默认收起，重开后 20 个标题仍全部收起
    const sessionId = h.db.listConversations()[0].id;
    unmount();
    mount(`/agentic-chat/${sessionId}`);
    expect(await waitFor(() => Boolean(processCard()), 12000)).toBe(true);
    expect(processCard()!.querySelector('[data-testid="process-card-body"]')).toBeNull();
    await openProcessCard();
    expect(segmentHeaderTexts()).toEqual(
      Array.from({ length: 20 }, (_, i) => expect.stringContaining(`第 ${i + 1} 轮`)),
    );
    expect(allCollapsed()).toBe(true);
  }, 60000);

  it("单轮直答完成后重开：唯一轮次默认收起，点开才见思考，合上再开与整页重载仍收起", async () => {
    const DIRECT_REPLY = "单轮直答：主机状态正常。";
    const h = await setup({
      responses: () => [
        fauxAssistantMessage([fauxThinking(ROUND_THOUGHT(1)), fauxText(DIRECT_REPLY)]),
      ],
    });

    await startNewConversation("主机状态如何");
    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return bubbles.length === 1 && Boolean(bubbles[0].textContent?.includes(DIRECT_REPLY));
      }, 20000),
    ).toBe(true);

    // 整次回答结束：总卡自动收起并保留统计
    expect(processCard()!.querySelector('[data-testid="process-card-body"]')).toBeNull();
    expect(processCard()!.textContent).toContain("1 轮推理");

    // 重开总卡：唯一一轮也默认收起为一行标题
    await openProcessCard();
    expect(segmentHeaderTexts()).toEqual([expect.stringContaining("第 1 轮")]);
    const header = roundHeaders(processCard())[0];
    expect(header.textContent).toContain("已完成");
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(processSegments()[0].textContent).not.toContain(ROUND_THOUGHT(1));
    expect(processCard()!.querySelector('[data-testid="process-thinking"]')).toBeNull();

    // 点击标题后才展开该轮思考，最终回复不在详情内重渲染
    await click(header);
    expect(roundHeaders(processCard())[0].getAttribute("aria-expanded")).toBe("true");
    expect(processSegments()[0].textContent).toContain(ROUND_THOUGHT(1));
    expect(processSegments()[0].textContent).not.toContain(DIRECT_REPLY);

    // 再次合上并重开总卡：唯一一轮重新默认收起
    await click(processCard()!.querySelector('[data-testid="process-card-toggle"]') as HTMLElement);
    expect(processCard()!.querySelector('[data-testid="process-card-body"]')).toBeNull();
    await openProcessCard();
    expect(roundHeaders(processCard())[0].getAttribute("aria-expanded")).toBe("false");

    // 整页重载：总卡默认收起，重开后唯一轮次仍默认收起
    const sessionId = h.db.listConversations()[0].id;
    unmount();
    mount(`/agentic-chat/${sessionId}`);
    expect(await waitFor(() => Boolean(processCard()), 12000)).toBe(true);
    expect(processCard()!.querySelector('[data-testid="process-card-body"]')).toBeNull();
    await openProcessCard();
    expect(segmentHeaderTexts()).toEqual([expect.stringContaining("第 1 轮")]);
    expect(roundHeaders(processCard())[0].getAttribute("aria-expanded")).toBe("false");
  }, 45000);

  it("父级仍在运行时已完成子智能体 5 轮：轨迹 5 个标题全收起且独立编号开合，父级后续失败不改写子级状态", async () => {
    const CHILD_FINAL = "子智能体结论：默认超时为 30 秒。";
    const h = await setup({
      kbName: "架构文档库",
      gatedExecutions: [0],
      responses: (host) => [
        fauxAssistantMessage(
          [
            fauxThinking(ROUND_THOUGHT(1)),
            fauxToolCall(
              "delegate_subagent",
              { task: "检索 Redis 哨兵故障转移超时" },
              { id: "call_sub_parent_1" },
            ),
          ],
          { stopReason: "toolUse" },
        ),
        ...Array.from({ length: 4 }, (_, i) =>
          fauxAssistantMessage(
            [
              fauxThinking(`子智能体第${i + 1}轮思考：核对检索结果。`),
              fauxToolCall(
                "kb_search",
                { query: `Redis 哨兵超时 ${i + 1}` },
                { id: `sub_call_${i}` },
              ),
            ],
            { stopReason: "toolUse" },
          ),
        ),
        fauxAssistantMessage([
          fauxThinking("子智能体第5轮思考：给出结论。"),
          fauxText(CHILD_FINAL),
        ]),
        fauxAssistantMessage(
          [
            fauxThinking(ROUND_THOUGHT(2)),
            fauxToolCall(
              "host_exec",
              { host_id: host.id, command: "uptime" },
              { id: "call_parent_r2" },
            ),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([], {
          stopReason: "error",
          errorMessage: "insufficient_quota: 上游模型额度不足",
        }),
      ],
    });
    expect(h.kb).toBeTruthy();
    await h.runtime.pipeline.ingest({
      kbId: h.kb!.id,
      filename: "redis-ha.md",
      contentBuffer: Buffer.from("Redis 哨兵模式故障转移超时时间默认为 30 秒。"),
      source: "upload",
    });

    await startNewConversation("@istore @架构文档库 Redis 哨兵故障转移超时是多久？");

    // 父级第 2 轮工具被闸门暂停：父级仍在运行，而子智能体已在第 1 轮委派中完成 5 轮
    expect(await waitFor(() => h.gates.get(0)!.started, 20000)).toBe(true);
    expect(await waitFor(() => processSegments().length === 2, 8000)).toBe(true);
    expect(segmentHeaderTexts()).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
    ]);
    expect(roundHeaders(processCard())[1].textContent).toContain("工具执行中");
    expect(roundHeaders(processCard())[1].getAttribute("aria-current")).toBe("step");
    // 运行中默认只展开当前第 2 轮，已完成的第 1 轮收起
    expect(roundHeaders(processCard())[0].getAttribute("aria-expanded")).toBe("false");
    expect(roundHeaders(processCard())[1].getAttribute("aria-expanded")).toBe("true");

    // 点开父级第 1 轮与委派工具卡，进入已完成的子智能体轨迹
    await click(roundHeaders(processCard())[0]);
    const delegateTool = () =>
      [...processCard()!.querySelectorAll('[data-testid="process-tool"]')].find((el) =>
        el.textContent?.includes("委派子智能体深入处理"),
      ) as HTMLElement;
    await click(delegateTool().querySelector('[data-testid="process-tool-header"]') as HTMLElement);
    const childSegments = () =>
      [...delegateTool().querySelectorAll('[data-testid="process-segment"]')] as HTMLElement[];

    // 子级 5 个编号标题各占一行、全部收起（含末轮），即使父级仍在运行也不自动展开末轮
    expect(childSegments()).toHaveLength(5);
    expect(childSegments().map((el) => roundHeaderOf(el)?.textContent)).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
      expect.stringContaining("第 3 轮"),
      expect.stringContaining("第 4 轮"),
      expect.stringContaining("第 5 轮"),
    ]);
    for (let i = 0; i < 5; i++) {
      const header = roundHeaderOf(childSegments()[i])!;
      expect(header.getAttribute("aria-expanded")).toBe("false");
      expect(header.getAttribute("aria-current")).toBeNull();
      expect(header.textContent).toContain("已完成");
      expect(header.textContent).not.toMatch(/生成中|工具执行中|出错|中断/);
      expect(childSegments()[i].textContent).not.toContain(`子智能体第${i + 1}轮思考`);
    }
    expect(childSegments()[4].textContent).not.toContain(CHILD_FINAL);

    // 点开子级第 2 轮：只展开该轮详情，父级两轮的开合与编号不受影响
    await click(roundHeaderOf(childSegments()[1])!);
    expect(roundHeaderOf(childSegments()[1])!.getAttribute("aria-expanded")).toBe("true");
    expect(childSegments()[1].textContent).toContain("子智能体第2轮思考：核对检索结果。");
    expect(childSegments()[0].textContent).not.toContain("子智能体第1轮思考");
    expect(childSegments()[4].textContent).not.toContain("子智能体第5轮思考");
    expect(roundHeaderOf(processSegments()[0])!.getAttribute("aria-expanded")).toBe("true");
    expect(roundHeaderOf(processSegments()[1])!.getAttribute("aria-expanded")).toBe("true");

    // 放行父级第 2 轮工具后父级模型调用失败：总卡自动收起，已完成子级不被改写成出错
    h.gates.get(0)!.release();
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
    expect(processCard()!.querySelector('[data-testid="process-card-body"]')).toBeNull();
    await openProcessCard();
    expect(processSegments()).toHaveLength(2);
    expect(roundHeaderOf(processSegments()[1])!.textContent).toContain("出错");
    expect(roundHeaderOf(processSegments()[0])!.getAttribute("aria-expanded")).toBe("false");

    await click(roundHeaderOf(processSegments()[0])!);
    await click(delegateTool().querySelector('[data-testid="process-tool-header"]') as HTMLElement);
    expect(childSegments()).toHaveLength(5);
    for (let i = 0; i < 5; i++) {
      const header = roundHeaderOf(childSegments()[i])!;
      expect(header.getAttribute("aria-expanded")).toBe("false");
      expect(header.textContent).toContain("已完成");
      expect(header.textContent).not.toContain("出错");
      expect(header.textContent).not.toContain("中断");
    }
    await click(roundHeaderOf(childSegments()[1])!);
    expect(childSegments()[1].textContent).toContain("子智能体第2轮思考：核对检索结果。");
  }, 45000);

  it("长工具名：已结束重开后收起标题保留完整动作名与出错状态，点开可核对完整动作与参数", async () => {
    const LONG_TOOL =
      "host_run_extremely_long_diagnostic_procedure_for_narrow_header_truncation_check";
    mockSessions([
      {
        id: "u1",
        session_id: "s1",
        role: "user",
        content: "清理磁盘",
        created_at: "",
        sources: [],
      },
      historyMessage([
        {
          thought: ROUND_THOUGHT(1),
          tool: { name: "host_exec", input: { host_id: "h1", command: "uptime" }, output: "OK" },
        },
        {
          thought: ROUND_THOUGHT(2),
          tool: {
            name: LONG_TOOL,
            input: { target: "istore", detail: "full-action-params" },
            error: "Tool is not available",
          },
        },
        {
          thought: ROUND_THOUGHT(3),
          tool: { name: "host_exec", input: { host_id: "h1", command: "df -h" }, output: "OK" },
        },
      ]),
    ]);
    mount("/agentic-chat/s1");
    expect(await waitFor(() => Boolean(processCard()), 10000)).toBe(true);
    await openProcessCard();

    const headers = roundHeaders(processCard());
    expect(headers.map((el) => el.textContent)).toEqual([
      expect.stringContaining("第 1 轮"),
      expect.stringContaining("第 2 轮"),
      expect.stringContaining("第 3 轮"),
    ]);
    expect(headers.every((el) => el.getAttribute("aria-expanded") === "false")).toBe(true);
    expect(headers[1].textContent).toContain("出错");
    expect(headers[1].textContent).toContain(LONG_TOOL);
    // 标题动作名保留全名供窄屏省略时悬停核对
    expect(headers[1].querySelector(`[title="${LONG_TOOL}"]`)).toBeTruthy();

    // 点开异常轮与工具详情，核对完整动作名、输入参数与错误
    await click(headers[1]);
    const round2 = processSegments()[1];
    expect(round2.textContent).toContain(LONG_TOOL);
    const toolCard = round2.querySelector('[data-testid="process-tool"]') as HTMLElement;
    await click(toolCard.querySelector('[data-testid="process-tool-header"]') as HTMLElement);
    expect(toolCard.textContent).toContain("失败");
    expect(toolCard.textContent).toContain("full-action-params");
    expect(toolCard.textContent).toContain("Tool is not available");
  });
});
