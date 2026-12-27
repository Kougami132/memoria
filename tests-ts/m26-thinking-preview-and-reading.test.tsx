// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
} from "@earendil-works/pi-ai/providers/faux";
import { MemoriaAgentRuntime } from "../src/agent/runtime.ts";
import { AppDatabase } from "../src/db/database.ts";
import { createApp } from "../src/server/app.ts";
import * as api from "@/api";
import {
  cleanupHarness,
  click,
  container,
  flush,
  mockSessions,
  mockScrollBox,
  mount,
  processCards,
  thinkingBlocks,
  thinkingFullIn as fullIn,
  thinkingPreviewIn as previewIn,
  thinkingToggleIn as toggleIn,
  trackHarnessResources,
  typeInto,
  waitFor,
} from "./helpers/agentic-chat-harness.tsx";

// 工单 02：推理轮次思考预览（末尾 3 行）与原处展开可滚动全文（约 12 行高）。
// 验收接缝：Web 对话工作台可见文本与交互。实际渲染行数与换行由真实浏览器核验，
// 这里覆盖展开/收起、流式追加的跟随/暂停/恢复与旧记录回退展示。

const LINES = Array.from({ length: 8 }, (_, i) => `思考第${i + 1}行：逐步核对主机状态。`);
const LONG_THOUGHT = LINES.join("\n");
const FINAL_REPLY_TEXT = "主机状态正常。";

async function openAllProcessCards() {
  for (const card of processCards()) {
    if (!card.querySelector('[data-testid="process-card-body"]')) {
      await click(card.querySelector('[data-testid="process-card-toggle"]') as HTMLElement);
    }
  }
}

/** 已结束回答重开总卡后每轮默认收起；按用户路径点击标题展开该轮详情。 */
async function openAllRounds() {
  for (const header of [...container.querySelectorAll('[data-testid="process-round-header"]')]) {
    if (header.getAttribute("aria-expanded") === "false") await click(header as HTMLElement);
  }
}

afterEach(async () => {
  await cleanupHarness();
});

function generationMessage(thought: string, id = "msg_a") {
  return {
    id,
    session_id: "s1",
    role: "assistant",
    content: FINAL_REPLY_TEXT,
    status: "completed",
    created_at: "",
    sources: [],
    trace: {
      trace_id: "t1",
      workflow_name: "pi-durable-agent",
      metadata: {},
      spans: [
        {
          id: "gen_1",
          type: "generation",
          name: "faux-reasoner",
          agent_id: "orchestrator",
          agent_name: "Orchestrator",
          started_at: "2026-10-27T08:00:00.000Z",
          ended_at: "2026-10-27T08:00:01.000Z",
          duration_ms: 1000,
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          data: { input: [{ role: "user", content: "检查主机状态" }], output: { thought, content: FINAL_REPLY_TEXT } },
        },
      ],
    },
  };
}

async function startFullStack(thought: string) {
  const db = new AppDatabase(":memory:");
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "faux-reasoner", name: "Faux Reasoner", reasoning: true }],
  });
  faux.setResponses([fauxAssistantMessage([fauxThinking(thought), fauxText(FINAL_REPLY_TEXT)])]);
  const runtime = await MemoriaAgentRuntime.create({ db, customProviders: [faux.provider] });
  db.setSetting("default_provider", "faux");
  db.setSetting("llm_model", "faux-reasoner");
  const app = createApp(runtime);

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
  });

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
  await typeInto(container.querySelector("textarea")!, "检查主机状态");
  await act(async () => {
    container
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(
    await waitFor(() => Boolean(container.textContent?.includes(FINAL_REPLY_TEXT)), 15000),
  ).toBe(true);
}

describe("工单 02：思考预览与全文滚动", () => {
  it("全栈长思考：默认预览可原地展开全文并收起，原始思考文本完整保留", async () => {
    await startFullStack(LONG_THOUGHT);

    await openAllProcessCards();
    await openAllRounds();
    const block = thinkingBlocks()[0];
    expect(block).toBeTruthy();
    // 默认是预览态，完整原文已保留在预览内容中
    expect(previewIn(block)).toBeTruthy();
    expect(fullIn(block)).toBeNull();
    expect(previewIn(block)!.textContent).toBe(LONG_THOUGHT);
    expect(toggleIn(block)?.textContent).toContain("查看全文");

    // 原处展开全文：可读到开头与末尾
    await click(toggleIn(block));
    expect(previewIn(block)).toBeNull();
    const full = fullIn(block)!;
    expect(full).toBeTruthy();
    expect(full.textContent).toBe(LONG_THOUGHT);
    expect(toggleIn(block)?.textContent).toContain("收起全文");

    // 收起后恢复预览
    await click(toggleIn(block));
    expect(fullIn(block)).toBeNull();
    expect(previewIn(block)!.textContent).toBe(LONG_THOUGHT);
    expect(toggleIn(block)?.textContent).toContain("查看全文");
  });

  it("短思考按实际高度展示无展开入口；无思考轮次不渲染空思考块", async () => {
    mockSessions([
      { id: "u1", session_id: "s1", role: "user", content: "你好", created_at: "", sources: [] },
      generationMessage("短思考：只剩一行。", "msg_short"),
      {
        ...generationMessage("", "msg_none"),
        trace: {
          trace_id: "t2",
          workflow_name: "pi-durable-agent",
          metadata: {},
          spans: [
            {
              id: "gen_2",
              type: "generation",
              name: "faux-reasoner",
              agent_id: "orchestrator",
              agent_name: "Orchestrator",
              started_at: "2026-10-27T08:00:00.000Z",
              ended_at: "2026-10-27T08:00:01.000Z",
              duration_ms: 1000,
              usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
              data: { input: [{ role: "user", content: "你好" }], output: { content: FINAL_REPLY_TEXT } },
            },
          ],
        },
      },
    ]);
    mount("/agentic-chat/s1");
    expect(await waitFor(() => processCards().length === 2, 8000)).toBe(true);
    await openAllProcessCards();
    await openAllRounds();

    const blocks = thinkingBlocks();
    expect(blocks).toHaveLength(1);
    expect(previewIn(blocks[0])!.textContent).toBe("短思考：只剩一行。");
    expect(toggleIn(blocks[0])).toBeNull();
    expect(fullIn(blocks[0])).toBeNull();
  });

  it("无显式换行的长思考在窄屏折行超出 3 行时同样出现全文入口", async () => {
    const singleLine = "这是一段没有任何显式换行的持续更新思考内容，用来验证窄屏自动折行也计入预览高度。".repeat(4);
    mockSessions([
      { id: "u1", session_id: "s1", role: "user", content: "检查", created_at: "", sources: [] },
      generationMessage(singleLine, "msg_wrap"),
    ]);
    mount("/agentic-chat/s1");
    expect(await waitFor(() => processCards().length === 1, 8000)).toBe(true);
    await openAllProcessCards();
    await openAllRounds();

    const block = thinkingBlocks()[0];
    const preview = previewIn(block)!;
    const inner = preview.firstElementChild as HTMLElement;
    expect(toggleIn(block)).toBeNull();

    // 窄屏自动折行把单行文本撑到 3 行预览高度以上（jsdom 无布局，注入实测矩形）
    Object.defineProperty(preview, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ top: 0, bottom: 58.5, left: 0, right: 200, width: 200, height: 58.5, x: 0, y: 0 }),
    });
    Object.defineProperty(inner, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ top: -58.5, bottom: 58.5, left: 0, right: 200, width: 200, height: 117, x: 0, y: -58.5 }),
    });
    await act(async () => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(toggleIn(block)?.textContent).toContain("查看全文");
    await click(toggleIn(block));
    expect(fullIn(block)!.textContent).toBe(singleLine);
  });

  it("旧记录仅有 summary.reasoning 时回退展示原始思考文本，多行仍可展开全文并收起", async () => {
    mockSessions([
      { id: "u1", session_id: "s1", role: "user", content: "查一下配置", created_at: "", sources: [] },
      {
        id: "msg_old",
        session_id: "s1",
        role: "assistant",
        content: FINAL_REPLY_TEXT,
        status: "completed",
        created_at: "",
        sources: [],
        trace: {
          trace_id: "t_old",
          workflow_name: "legacy",
          metadata: {},
          spans: [],
          summary: { reasoning: LONG_THOUGHT, span_count: 0, tool_count: 0, model_count: 1, error_count: 0 },
        },
      },
    ]);
    mount("/agentic-chat/s1");
    expect(await waitFor(() => processCards().length === 1, 8000)).toBe(true);
    await openAllProcessCards();

    const block = thinkingBlocks()[0];
    expect(block).toBeTruthy();
    expect(previewIn(block)!.textContent).toBe(LONG_THOUGHT);
    await click(toggleIn(block));
    expect(fullIn(block)!.textContent).toBe(LONG_THOUGHT);
    await click(toggleIn(block));
    expect(previewIn(block)!.textContent).toBe(LONG_THOUGHT);
  });

  it("父级展开子智能体轨迹时，子级思考同样预览、可展开全文并独立收起", async () => {
    const childThought = Array.from({ length: 6 }, (_, i) => `子思考第${i + 1}行：核对检索结果。`).join("\n");
    mockSessions([
      { id: "u1", session_id: "s1", role: "user", content: "查文档", created_at: "", sources: [] },
      {
        id: "msg_sub",
        session_id: "s1",
        role: "assistant",
        content: FINAL_REPLY_TEXT,
        status: "completed",
        created_at: "",
        sources: [],
        trace: {
          trace_id: "t_sub",
          workflow_name: "pi-durable-agent",
          metadata: {},
          spans: [
            {
              id: "gen_parent",
              type: "generation",
              name: "faux-reasoner",
              agent_id: "orchestrator",
              agent_name: "Orchestrator",
              started_at: "2026-10-27T08:00:00.000Z",
              ended_at: "2026-10-27T08:00:01.000Z",
              duration_ms: 1000,
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
              data: {
                input: [{ role: "user", content: "查文档" }],
                output: { thought: "父级思考一行", content: FINAL_REPLY_TEXT },
              },
            },
            {
              id: "call_delegate",
              type: "tool",
              name: "delegate_subagent",
              agent_id: "orchestrator",
              agent_name: "Orchestrator",
              started_at: "2026-10-27T08:00:01.000Z",
              ended_at: "2026-10-27T08:00:02.000Z",
              duration_ms: 1000,
              data: {
                input: { task: "查文档" },
                output: "子级结论",
                details: {
                  spans: [
                    {
                      id: "gen_child",
                      type: "generation",
                      name: "faux-reasoner",
                      agent_id: "orchestrator",
                      agent_name: "Orchestrator",
                      started_at: "2026-10-27T08:00:01.000Z",
                      ended_at: "2026-10-27T08:00:01.500Z",
                      usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
                      data: { output: { thought: childThought, content: "子级结论" } },
                    },
                  ],
                },
              },
            },
          ],
        },
      },
    ]);
    mount("/agentic-chat/s1");
    expect(await waitFor(() => processCards().length === 1, 8000)).toBe(true);
    await openAllProcessCards();
    await openAllRounds();

    const toolCard = container.querySelector('[data-testid="process-tool"]') as HTMLElement;
    expect(toolCard).toBeTruthy();
    await click(toolCard.querySelector('[data-testid="process-tool-header"]') as HTMLElement);
    // 已完成的子智能体轨迹同样默认每轮收起为一行标题，点开后才显露思考块
    await openAllRounds();

    const nestedBlock = thinkingBlocks(toolCard)[0];
    expect(nestedBlock).toBeTruthy();
    expect(previewIn(nestedBlock)!.textContent).toBe(childThought);
    await click(toggleIn(nestedBlock));
    expect(fullIn(nestedBlock)!.textContent).toBe(childThought);
    // 父级思考块保持各自状态
    const parentBlock = thinkingBlocks().find((b) => !toolCard.contains(b))!;
    expect(previewIn(parentBlock)!.textContent).toBe("父级思考一行");
    await click(toggleIn(nestedBlock));
    expect(previewIn(nestedBlock)!.textContent).toBe(childThought);
  });

  it("流式追加时全文底部跟随新增内容；上滚暂停保留阅读位置，回底恢复跟随", async () => {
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
    vi.spyOn(api, "respondHostApproval").mockResolvedValue({} as any);
    Element.prototype.scrollIntoView = vi.fn();

    mount("/agentic-chat/s1");
    await flush(30);
    await typeInto(container.querySelector("textarea")!, "检查主机状态");
    await act(async () => {
      container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();

    await act(async () => {
      push({ type: "init", session_id: "s1", user_message_id: "u_live" });
      push({ type: "thought_delta", delta: LONG_THOUGHT });
    });
    expect(
      await waitFor(() => Boolean(thinkingBlocks()[0]), 5000),
    ).toBe(true);
    const block = thinkingBlocks()[0];
    expect(toggleIn(block)?.textContent).toContain("查看全文");
    await click(toggleIn(block));

    const full = fullIn(block)!;
    expect(full).toBeTruthy();
    const scroller = mockScrollBox(full, { scrollHeight: 600, clientHeight: 120 });
    // 初始展开跟随到底部
    scroller.setScrollTop(480);
    await scroller.dispatchScroll(true);

    // 底部时新增内容：跟随新增内容滚动到底部
    await act(async () => {
      push({ type: "thought_delta", delta: "\n思考第9行：新增进度。" });
    });
    expect(await waitFor(() => Boolean(full.textContent?.includes("思考第9行")), 4000)).toBe(true);
    expect(600 - full.scrollTop - 120).toBeLessThanOrEqual(4);

    // 用户上滚阅读：记下当前阅读位置
    scroller.setScrollTop(120);
    await scroller.dispatchScroll(true);
    await act(async () => {
      push({ type: "thought_delta", delta: "\n思考第10行：继续新增。" });
    });
    expect(await waitFor(() => Boolean(full.textContent?.includes("思考第10行")), 4000)).toBe(true);
    // 所读位置保持不变，不被新内容拉走
    expect(full.scrollTop).toBe(120);
    expect(full.textContent).toContain("思考第3行");

    // 回到底部后恢复跟随
    scroller.setScrollTop(480);
    await scroller.dispatchScroll(true);
    await act(async () => {
      push({ type: "thought_delta", delta: "\n思考第11行：恢复跟随。" });
    });
    expect(await waitFor(() => Boolean(full.textContent?.includes("思考第11行")), 4000)).toBe(true);
    expect(600 - full.scrollTop - 120).toBeLessThanOrEqual(4);
  });
});
