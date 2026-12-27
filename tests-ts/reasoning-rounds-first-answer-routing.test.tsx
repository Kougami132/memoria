// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import * as api from "@/api";
import {
  answerBubbles,
  cleanupHarness,
  click,
  container,
  flush,
  messageLog,
  mockSessions,
  mockScrollBox,
  mountBrowser,
  processCard,
  processCards,
  processSegments,
  roundHeaderOf,
  submitMainForm,
  thinkingBlockIn,
  thinkingFullIn,
  thinkingToggleIn,
  typeInto,
  waitFor,
} from "./helpers/agentic-chat-harness.tsx";

// 工单 04 补验：新会话首次提交时地址会由 `/agentic-chat` 自动切到 `/agentic-chat/<sessionId>`。
// react-router v7 把路由提交放进 `startTransition`，与紧急的流式状态更新竞争；这里用真实
// `BrowserRouter`（真实 history 与路由提交时序）加可控流核实：切换发生在占位阶段（此时尚无
// 可操作内容），切换提交后同一回答内手动展开的思考全文、上翻后的阅读位置、手动收起的选择在
// 后续增量与轮询刷新中都不丢失，回答完成时总卡仍自动收起，且不出现第二张总卡或重复气泡。
// 唯一接缝：替换网络边界的 `streamAgentChat`/`getAgentMessages`；断言只看可见文本与交互。

const ROUND_THOUGHT_LINES = Array.from({ length: 10 }, (_, i) => `第1轮思考第${i + 1}行：核对主机状态。`);
const MARKER_LINE = "第1轮思考第5行：核对主机状态。";
const APPENDED_LINE = "第1轮思考第11行：核对磁盘余量。";
const FINAL_REPLY = "排查完成，主机状态正常。";

function liveGenSpan(thought: string) {
  return {
    id: "gen_r1",
    type: "generation",
    name: "faux-reasoner",
    agent_id: "orchestrator",
    agent_name: "Orchestrator",
    started_at: "2026-10-27T08:00:00.000Z",
    data: { input: [], output: { thought } },
  };
}

const userMessage = {
  id: "user_live",
  session_id: "s1",
  role: "user",
  content: "检查主机状态",
  created_at: "",
  sources: [],
};

/** 轮询返回的在同一回答内飞消息（span 身份与流式不同：`gen_live_*`），用于确认轮询投影不夺走视图。 */
function polledInFlight(thought: string) {
  return {
    id: "inflight_1",
    session_id: "s1",
    role: "assistant",
    content: "",
    status: "streaming",
    created_at: "",
    sources: [],
    trace: {
      trace_id: "t_poll",
      workflow_name: "pi-durable-agent",
      metadata: {},
      spans: [
        {
          id: "gen_live_1_1",
          type: "generation",
          name: "faux-reasoner",
          agent_id: "orchestrator",
          agent_name: "Orchestrator",
          started_at: "2026-10-27T08:00:00.000Z",
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          data: { input: [{ role: "user", content: "检查主机状态" }], output: { thought } },
        },
      ],
    },
  };
}

function completedMessage(thought: string) {
  return {
    id: "msg_done",
    session_id: "s1",
    role: "assistant",
    content: FINAL_REPLY,
    status: "approved",
    created_at: "",
    sources: [],
    trace: {
      trace_id: "t_poll",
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
          ended_at: "2026-10-27T08:00:00.500Z",
          duration_ms: 500,
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          data: { input: [{ role: "user", content: "检查主机状态" }], output: { thought } },
        },
      ],
    },
  };
}

interface Queue {
  push(event: any): void;
}

/** 可控流：把 `streamAgentChat` 换成由用例逐事件推进的等价异步流。 */
function controlStream(): Queue {
  const queue: any[] = [];
  let waiter: (() => void) | null = null;
  vi.spyOn(api, "streamAgentChat").mockImplementation(async function* () {
    while (true) {
      if (queue.length === 0) {
        await new Promise<void>((resolve) => {
          waiter = resolve;
        });
        continue;
      }
      const next = queue.shift();
      if (next.type === "__end__") return;
      yield next;
    }
  });
  return {
    push(event: any) {
      queue.push(event);
      const wake = waiter;
      waiter = null;
      wake?.();
    },
  };
}

async function submitFirstQuestion(prompt: string) {
  mountBrowser("/agentic-chat");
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

/** 新会话首次提交：地址切到会话地址，首个流式增量到达并渲染出第 1 轮思考。 */
async function firstAnswerStreaming(stream: Queue, thought: string) {
  expect(window.location.pathname).toBe("/agentic-chat");
  await act(async () => {
    stream.push({ type: "init", session_id: "s1", user_message_id: "user_live" });
  });
  expect(await waitFor(() => window.location.pathname === "/agentic-chat/s1", 4000)).toBe(true);
  await act(async () => {
    stream.push({ type: "trace_span", phase: "start", span: liveGenSpan(thought) });
  });
  expect(
    await waitFor(() => Boolean(thinkingToggleIn(thinkingBlockIn(processSegments()[0]))), 6000),
  ).toBe(true);
}

afterEach(async () => {
  await cleanupHarness();
});

describe("工单 04 补验：真实 BrowserRouter 下首次回答自动切换地址", () => {
  it("切换地址后同一回答内手动展开全文、上翻阅读位置、手动收起在流式增量、轮询刷新与同会话导航后都保留", async () => {
    const stream = controlStream();
    let polls = 0;
    let streamedThought = ROUND_THOUGHT_LINES.join("\n");
    mockSessions(async () => {
      polls += 1;
      return [userMessage, polledInFlight(streamedThought)];
    });

    await submitFirstQuestion("检查主机状态");
    await firstAnswerStreaming(stream, streamedThought);

    // 用户在第 1 轮（当前轮）打开思考全文并向上翻阅到中段
    const round1 = processSegments()[0];
    const block = thinkingBlockIn(round1)!;
    await click(thinkingToggleIn(block));
    const full = thinkingFullIn(block)!;
    expect(full.textContent).toContain(MARKER_LINE);
    const scroller = mockScrollBox(full, { scrollHeight: 600, clientHeight: 120 });
    scroller.setScrollTop(240);
    await scroller.dispatchScroll();

    // 流式继续追加：仍是同一全文节点、同一阅读位置，未被切回预览
    streamedThought = `${streamedThought}\n${APPENDED_LINE}`;
    await act(async () => {
      stream.push({ type: "trace_span", phase: "start", span: liveGenSpan(streamedThought) });
    });
    expect(await waitFor(() => Boolean(full.textContent?.includes(APPENDED_LINE)), 4000)).toBe(true);
    expect(thinkingFullIn(thinkingBlockIn(processSegments()[0]))).toBe(full);
    expect(full.scrollTop).toBe(240);
    expect(full.textContent).toContain(MARKER_LINE);

    // 轮询刷新（在飞消息的 span 身份换成 gen_live_*）：展开态与阅读位置仍保留，且不出现第二张总卡
    const pollsBefore = polls;
    expect(await waitFor(() => polls >= pollsBefore + 2, 8000)).toBe(true);
    await flush(30);
    expect(processCards()).toHaveLength(1);
    expect(answerBubbles()).toHaveLength(0);
    expect(thinkingFullIn(thinkingBlockIn(processSegments()[0]))).toBe(full);
    expect(full.scrollTop).toBe(240);
    expect(full.textContent).toContain(MARKER_LINE);
    expect(full.textContent).toContain(APPENDED_LINE);

    // 点击侧边栏里当前会话（同地址的又一次路由提交）：展开态与阅读位置保持
    const sidebarItem = container.querySelector('[role="log"]')
      ? [...container.querySelectorAll("span")].find((el) => el.textContent === "推理轮次")
      : null;
    expect(sidebarItem).toBeTruthy();
    await click(sidebarItem!.parentElement as HTMLElement);
    await flush(30);
    expect(window.location.pathname).toBe("/agentic-chat/s1");
    expect(processCards()).toHaveLength(1);
    expect(thinkingFullIn(thinkingBlockIn(processSegments()[0]))).toBe(full);
    expect(full.scrollTop).toBe(240);

    // 用户手动收起该轮：恢复紧凑布局，后续增量与轮询仍尊重手动收起的选择
    await click(roundHeaderOf(processSegments()[0]));
    expect(thinkingBlockIn(processSegments()[0])).toBeNull();
    expect(processSegments()[0].textContent).not.toContain(MARKER_LINE);
    const pollsBeforeCollapse = polls;
    await act(async () => {
      stream.push({
        type: "trace_span",
        phase: "start",
        span: liveGenSpan(`${streamedThought}\n第1轮思考第12行：核对内存占用。`),
      });
    });
    expect(await waitFor(() => polls >= pollsBeforeCollapse + 2, 8000)).toBe(true);
    await flush(30);
    expect(thinkingBlockIn(processSegments()[0])).toBeNull();
    expect(processSegments()[0].textContent).not.toContain(MARKER_LINE);
    expect(processSegments()[0].textContent).toContain("第 1 轮");
    expect(messageLog()).toBeTruthy();

    // 手动再展开该轮：此前追加的最新思考仍在全文里
    await click(roundHeaderOf(processSegments()[0]));
    const reopenedBlock = thinkingBlockIn(processSegments()[0])!;
    expect(reopenedBlock.textContent).toContain("第1轮思考第12行：核对内存占用。");
    expect(reopenedBlock.textContent).toContain(MARKER_LINE);
  }, 30000);

  it("自动切换地址与后续流式、轮询期间只有一张总卡与一个回答气泡，回答完成时总卡自动收起", async () => {
    const stream = controlStream();
    let completed = false;
    let polls = 0;
    mockSessions(async () => {
      polls += 1;
      const thought = `${ROUND_THOUGHT_LINES.join("\n")}\n${APPENDED_LINE}`;
      return completed
        ? [userMessage, completedMessage(thought)]
        : [userMessage, polledInFlight(thought)];
    });

    await submitFirstQuestion("检查主机状态");
    await firstAnswerStreaming(stream, ROUND_THOUGHT_LINES.join("\n"));

    // 切换地址完成后的在飞阶段：一张总卡、无最终回复气泡、无重复气泡
    expect(processCards()).toHaveLength(1);
    expect(answerBubbles()).toHaveLength(0);
    expect(processSegments()).toHaveLength(1);

    // 轮询结束后仍是同一张总卡（轮询投影不重复渲染同一条在飞消息）
    const pollsBefore = polls;
    expect(await waitFor(() => polls >= pollsBefore + 2, 8000)).toBe(true);
    await flush(30);
    expect(processCards()).toHaveLength(1);
    expect(answerBubbles()).toHaveLength(0);
    expect(processSegments()).toHaveLength(1);

    // 回答完成：地址不跳、总卡自动收起为摘要、最终回复只出现一次
    completed = true;
    await act(async () => {
      stream.push({ type: "done", session_id: "s1" });
    });
    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return bubbles.length === 1 && Boolean(bubbles[0].textContent?.includes(FINAL_REPLY));
      }, 8000),
    ).toBe(true);
    await flush(30);
    expect(window.location.pathname).toBe("/agentic-chat/s1");
    expect(processCards()).toHaveLength(1);
    expect(processCard()!.querySelector('[data-testid="process-card-body"]')).toBeNull();
    expect(processCard()!.textContent).toContain("1 轮推理");
    expect(answerBubbles()).toHaveLength(1);
  }, 30000);
});
