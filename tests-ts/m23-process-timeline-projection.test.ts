import { describe, expect, it } from "vitest";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { MemoriaAgentRuntime } from "../src/agent/runtime.ts";
import { AppDatabase } from "../src/db/database.ts";
import { QQBotService } from "../src/qqbot/service.ts";
import { createApp } from "../src/server/app.ts";
import { streamAgentChat } from "../web/src/api.ts";

// 工单 01：运行时分段消息投影、流式 latestStreamText 归约与下游通道隔离。
// 断言全部落在最高层 HTTP/SSE 网关契约与 QQ 出站桩上：
// - 流式期间底部主气泡（answer）始终等于「截至当前有非空 text 的最新请求」；
// - 落定后顶层 content 严格等于最后一次无工具调用请求的 text；
// - 带工具调用请求的 text 只归档在对应 generation span 的 data.output.content；
// - 失败/中断不把中途文本冒充为最终回复；
// - QQ 私聊只投递最终回复。

const INTERMEDIATE_TEXT = "我先在受控主机上确认一下运行状态。";
const FINAL_REPLY_TEXT = "主机已连续运行三十八天，负载一切正常。";
const ROUND1_THOUGHT = "第一轮：需要先看运行时间。";
const ROUND2_THOUGHT = "第二轮：再确认一下负载情况。";
const ROUND3_THOUGHT = "第三轮：信息齐了，可以给出结论。";
const NEXT_INTERMEDIATE_TEXT = "我先看一下磁盘占用情况。";

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return false;
}

async function setup(options?: {
  tokensPerSecond?: number;
  hostRunner?: (
    host: any,
    command: string,
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
}) {
  const db = new AppDatabase(":memory:");
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "faux-reasoner", name: "Faux Reasoner", reasoning: true }],
    ...(options?.tokensPerSecond
      ? { tokensPerSecond: options.tokensPerSecond, tokenSize: { min: 2, max: 4 } }
      : {}),
  });
  const runtime = await MemoriaAgentRuntime.create({
    db,
    customProviders: [faux.provider],
    hostRunner:
      options?.hostRunner ??
      (async (host: any, cmd: string) => ({
        exitCode: 0,
        stdout: `[${host.name}] OK: ${cmd}`,
        stderr: "",
      })),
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
    security_profile: "autonomous",
  });

  const getMessages = async (sessionId: string) => {
    const res = await app.request(`/api/conversations/${sessionId}/messages`);
    return (await res.json()) as any[];
  };

  const submit = async (content: string) => {
    const res = await app.request("/api/conversations/new/submit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content,
        modelProvider: "faux",
        modelId: "faux-reasoner",
        scope: {
          kbIds: [],
          hostIds: [host.id],
          webSearch: false,
          subagentEnabled: true,
        },
      }),
    });
    return ((await res.json()) as any).conversation.id as string;
  };

  // 以 Web 端真实消费方式（streamAgentChat 真实 SSE 适配器）归约流式事件。
  const streamUi = async (content: string) => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: any, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      return app.request(url, init);
    }) as any;
    let answer = "";
    let thought = "";
    const answerHistory: string[] = [];
    const answerAtToolEvents: Array<{ type: string; tool: string; answer: string }> = [];
    const generationStarts: any[] = [];
    let sessionId = "";
    try {
      for await (const ev of streamAgentChat(content, undefined, undefined, {
        modelProvider: "faux",
        modelId: "faux-reasoner",
        scope: {
          kbIds: [],
          hostIds: [host.id],
          webSearch: false,
          subagentEnabled: true,
        },
      })) {
        if (ev.type === "init") sessionId = ev.session_id || "";
        else if (ev.type === "answer_delta") {
          answer = ev.replace ? ev.delta || "" : answer + (ev.delta || "");
          answerHistory.push(answer);
        } else if (ev.type === "thought_delta") {
          thought = ev.replace ? ev.delta || "" : thought + (ev.delta || "");
        } else if (ev.type === "tool_start" || ev.type === "tool_end") {
          answerAtToolEvents.push({ type: ev.type, tool: ev.tool_name || "", answer });
        } else if (ev.type === "trace_span" && ev.span?.type === "generation") {
          generationStarts.push({ phase: ev.phase, span: ev.span });
        }
      }
    } finally {
      globalThis.fetch = origFetch;
    }
    return { sessionId, answer, thought, answerHistory, answerAtToolEvents, generationStarts };
  };

  return { db, faux, runtime, app, host, submit, getMessages, streamUi };
}

/** 三轮工具循环：第 1 轮思考 + 中途过渡文本 + 工具；第 2 轮仅思考 + 工具；第 3 轮思考 + 最终回复。 */
function threeRoundResponses(hostId: string) {
  return [
    fauxAssistantMessage(
      [
        fauxThinking(ROUND1_THOUGHT),
        fauxText(INTERMEDIATE_TEXT),
        fauxToolCall("host_exec", { host_id: hostId, command: "uptime" }, { id: "call_r1" }),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage(
      [fauxThinking(ROUND2_THOUGHT), fauxToolCall("host_exec", { host_id: hostId, command: "cat /proc/loadavg" }, { id: "call_r2" })],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage([fauxThinking(ROUND3_THOUGHT), fauxText(FINAL_REPLY_TEXT)]),
  ];
}

describe("工单 01：分段消息投影与流式 latestStreamText 归约", () => {
  it("多轮工具循环：流式 answer 始终跟随最新非空请求文本，落定后顶层 content 严格等于最终回复", async () => {
    const { faux, runtime, host, submit, getMessages, streamUi } = await setup({ tokensPerSecond: 120 });
    try {
      faux.setResponses(threeRoundResponses(host.id));
      const ui = await streamUi("检查主机状态");

      // 1) 流式归约：切换语义——INTERMEDIATE_TEXT 之后所有值都是最终回复的逐字前缀，绝不出现中途文本与最终回复拼接。
      const transitions = [...new Set(ui.answerHistory)].filter((v) => v.length > 0);
      expect(transitions.length).toBeGreaterThan(0);
      expect(transitions[0].length).toBeGreaterThan(0);
      expect(INTERMEDIATE_TEXT.startsWith(transitions[0])).toBe(true);
      let switchedToFinal = false;
      for (const value of transitions) {
        if (!switchedToFinal && INTERMEDIATE_TEXT.startsWith(value)) continue;
        switchedToFinal = true;
        expect(FINAL_REPLY_TEXT.startsWith(value)).toBe(true);
      }
      expect(switchedToFinal).toBe(true);
      expect(ui.answer).toBe(FINAL_REPLY_TEXT);

      // 2) 工具 1 与工具 2 执行期间（含第 2 轮无文本请求），主气泡始终保持 INTERMEDIATE_TEXT 不清空。
      expect(ui.answerAtToolEvents.map((e) => `${e.type}:${e.tool}`)).toEqual([
        "tool_start:host_exec",
        "tool_end:host_exec",
        "tool_start:host_exec",
        "tool_end:host_exec",
      ]);
      for (const snapshot of ui.answerAtToolEvents) {
        expect(snapshot.answer).toBe(INTERMEDIATE_TEXT);
      }

      // 3) 在飞 generation span 一旦观测到 toolCall，立即在 data.output.tool_calls 标记。
      const liveGenWithToolCalls = ui.generationStarts.filter(
        (e) =>
          e.phase === "start" &&
          Array.isArray((e.span.data?.output as any)?.tool_calls) &&
          (e.span.data.output as any).tool_calls.length > 0,
      );
      expect(liveGenWithToolCalls.length).toBeGreaterThan(0);
      expect((liveGenWithToolCalls[0].span.data.output as any).tool_calls[0].name).toBe("host_exec");

      // 4) 落定消息：顶层 content 严格等于最终回复，中途过渡文本 只归档在首轮 generation span。
      const messages = await getMessages(ui.sessionId);
      const assistant = messages.find((m) => m.role === "assistant");
      expect(assistant.status).toBe("completed");
      expect(assistant.content).toBe(FINAL_REPLY_TEXT);

      const spans = assistant.trace.spans;
      expect(spans.map((s: any) => s.type)).toEqual([
        "generation",
        "tool",
        "generation",
        "tool",
        "generation",
      ]);
      expect(spans[0].data.output.content).toBe(INTERMEDIATE_TEXT);
      expect(spans[0].data.output.tool_calls[0].name).toBe("host_exec");
      expect(spans[2].data.output.content).toBeUndefined();
      expect(spans[4].data.output.content).toBe(FINAL_REPLY_TEXT);
      expect(assistant.trace.summary.reasoning).toContain(ROUND1_THOUGHT);
      expect(assistant.trace.summary.reasoning).toContain(ROUND2_THOUGHT);
      expect(assistant.trace.summary.reasoning).toContain(ROUND3_THOUGHT);
    } finally {
      await runtime.close();
    }
  });

  it("在途轮询 /messages：第 2 轮工具执行期间仍能拿到前序中途过渡文本与主气泡最新文本", async () => {
    let secondStarted!: () => void;
    const secondStartedPromise = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let executions = 0;

    const { faux, runtime, host, submit, getMessages } = await setup({
      hostRunner: async (h: any, cmd: string) => {
        executions += 1;
        if (executions === 2) {
          secondStarted();
          await secondGate;
        }
        return { exitCode: 0, stdout: `[${h.name}] OK: ${cmd}`, stderr: "" };
      },
    });
    try {
      faux.setResponses(threeRoundResponses(host.id));
      const sessionId = await submit("检查主机状态");

      expect(await waitFor(() => executions === 2, 8000)).toBe(true);
      await secondStartedPromise;

      const inflight = (await getMessages(sessionId)).find((m) => m.role === "assistant");
      expect(inflight.status).toBe("streaming");
      // 在途主气泡回显截至当前最新一条非空请求的 text（第 2 轮无文本 → 保持 INTERMEDIATE_TEXT）。
      expect(inflight.content).toBe(INTERMEDIATE_TEXT);
      const genSpans = inflight.trace.spans.filter((s: any) => s.type === "generation");
      expect(genSpans[0].data.output.content).toBe(INTERMEDIATE_TEXT);
      expect(genSpans[0].data.output.tool_calls[0].name).toBe("host_exec");
      expect(genSpans[1].data.output.content).toBeUndefined();
      expect(
        inflight.trace.spans.some((s: any) => s.type === "tool" && !s.ended_at),
      ).toBe(true);

      releaseSecond();
      expect(
        await waitFor(async () => {
          const last = (await getMessages(sessionId)).filter((m) => m.role === "assistant").pop();
          return last?.status === "completed";
        }, 8000),
      ).toBe(true);

      const settled = (await getMessages(sessionId)).filter((m) => m.role === "assistant").pop();
      expect(settled.content).toBe(FINAL_REPLY_TEXT);
    } finally {
      releaseSecond?.();
      await runtime.close();
    }
  });

  it("第 2 轮模型报错：失败消息不把中途过渡文本冒充为最终回复，首轮分段仍留在 trace.spans", async () => {
    const { faux, runtime, app, host } = await setup();
    try {
      faux.setResponses([
        fauxAssistantMessage(
          [
            fauxThinking(ROUND1_THOUGHT),
            fauxText(INTERMEDIATE_TEXT),
            fauxToolCall("host_exec", { host_id: host.id, command: "uptime" }, { id: "call_f1" }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([], {
          stopReason: "error",
          errorMessage: "insufficient_quota: upstream model unavailable",
        }),
      ]);

      const res = await app.request("/api/conversations/new/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: "检查主机状态",
          modelProvider: "faux",
          modelId: "faux-reasoner",
          scope: {
            kbIds: [],
            hostIds: [host.id],
              webSearch: false,
            subagentEnabled: true,
          },
          wait: true,
        }),
      });
      const body = (await res.json()) as any;
      const assistants = body.messages.filter((m: any) => m.role === "assistant");

      expect(assistants).toHaveLength(1);
      const failed = assistants[0];
      expect(failed.status).toBe("failed");
      expect(failed.content).toContain("upstream model unavailable");
      expect(failed.content).not.toBe(INTERMEDIATE_TEXT);
      expect(failed.content).not.toContain(INTERMEDIATE_TEXT);

      const genSpan = failed.trace.spans.find((s: any) => s.type === "generation");
      expect(genSpan.data.output.content).toBe(INTERMEDIATE_TEXT);
      expect(genSpan.data.output.tool_calls[0].name).toBe("host_exec");
      const toolSpan = failed.trace.spans.find((s: any) => s.type === "tool");
      expect(toolSpan.name).toBe("host_exec");
      expect(toolSpan.data.output).toContain("OK: uptime");
    } finally {
      await runtime.close();
    }
  });

  it("工具循环中途被中止：不把中途过渡文本冒充为最终回复，首轮分段仍留在 trace.spans", async () => {
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let executions = 0;

    const { faux, runtime, app, host, submit, getMessages } = await setup({
      hostRunner: async (h: any, cmd: string) => {
        executions += 1;
        if (executions === 2) await secondGate;
        return { exitCode: 0, stdout: `[${h.name}] OK: ${cmd}`, stderr: "" };
      },
    });
    try {
      faux.setResponses(threeRoundResponses(host.id));
      const sessionId = await submit("检查主机状态");
      expect(await waitFor(() => executions === 2, 8000)).toBe(true);

      const abortPromise = app.request(`/api/conversations/${sessionId}/abort`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      // 中止请求需等当前工具执行收尾，先放行工具再等中止完成。
      await new Promise((r) => setTimeout(r, 30));
      releaseSecond();
      const abortRes = await abortPromise;
      expect(abortRes.status).toBe(200);

      expect(
        await waitFor(async () => {
          const last = (await getMessages(sessionId)).filter((m) => m.role === "assistant").pop();
          return last?.status === "interrupted";
        }, 8000),
      ).toBe(true);

      const last = (await getMessages(sessionId)).filter((m) => m.role === "assistant").pop();
      expect(last.content).toBe("");
      const genSpan = last.trace.spans.find((s: any) => s.type === "generation");
      expect(genSpan.data.output.content).toBe(INTERMEDIATE_TEXT);
    } finally {
      releaseSecond?.();
      await runtime.close();
    }
  });

  it("工具循环中途中止后继续提问：前序轮次独立结算为 interrupted，新提问不混入上一轮文本与分段", async () => {
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let thirdStarted!: () => void;
    const thirdStartedPromise = new Promise<void>((resolve) => {
      thirdStarted = resolve;
    });
    let releaseThird!: () => void;
    const thirdGate = new Promise<void>((resolve) => {
      releaseThird = resolve;
    });
    let executions = 0;

    const { faux, runtime, app, host, submit, getMessages } = await setup({
      hostRunner: async (h: any, cmd: string) => {
        executions += 1;
        if (executions === 2) await secondGate;
        if (executions === 3) {
          thirdStarted();
          await thirdGate;
        }
        return { exitCode: 0, stdout: `[${h.name}] OK: ${cmd}`, stderr: "" };
      },
    });
    try {
      faux.setResponses([
        fauxAssistantMessage(
          [
            fauxThinking(ROUND1_THOUGHT),
            fauxText(INTERMEDIATE_TEXT),
            fauxToolCall("host_exec", { host_id: host.id, command: "uptime" }, { id: "call_abort_1" }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(
          [
            fauxThinking(ROUND2_THOUGHT),
            fauxToolCall(
              "host_exec",
              { host_id: host.id, command: "cat /proc/loadavg" },
              { id: "call_abort_2" },
            ),
          ],
          { stopReason: "toolUse" },
        ),
        // 第二条提问的首轮：中途过渡文本 + 工具（执行被闸门挂住，便于断言在途消息）
        fauxAssistantMessage(
          [
            fauxThinking(ROUND3_THOUGHT),
            fauxText(NEXT_INTERMEDIATE_TEXT),
            fauxToolCall(
              "host_exec",
              { host_id: host.id, command: "df -h" },
              { id: "call_next_1" },
            ),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxThinking(ROUND3_THOUGHT), fauxText(FINAL_REPLY_TEXT)]),
      ]);

      const sessionId = await submit("检查主机状态");
      expect(await waitFor(() => executions === 2, 8000)).toBe(true);

      const abortPromise = app.request(`/api/conversations/${sessionId}/abort`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      await new Promise((r) => setTimeout(r, 30));
      releaseSecond();
      expect((await abortPromise).status).toBe(200);
      expect(
        await waitFor(async () => {
          const last = (await getMessages(sessionId)).filter((m) => m.role === "assistant").pop();
          return last?.status === "interrupted";
        }, 8000),
      ).toBe(true);

      // 未回滚：直接提交下一条新提问
      const resubmit = await app.request(`/api/conversations/${sessionId}/submit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: "再确认一下磁盘占用",
          modelProvider: "faux",
          modelId: "faux-reasoner",
          scope: {
            kbIds: [],
            hostIds: [host.id],
            webSearch: false,
            subagentEnabled: true,
          },
        }),
      });
      expect(resubmit.status).toBe(200);
      expect(await waitFor(() => executions === 3, 8000)).toBe(true);
      await thirdStartedPromise;

      // 在途轮询：前序轮次已独立结算，新提问的在途消息只带本轮中途过渡文本与本轮分段
      const inflight = (await getMessages(sessionId)).filter((m) => m.role === "assistant");
      expect(inflight).toHaveLength(2);
      expect(inflight[0].status).toBe("interrupted");
      expect(inflight[0].content).toBe("");
      expect(
        inflight[0].trace.spans.find((s: any) => s.type === "generation").data.output.content,
      ).toBe(INTERMEDIATE_TEXT);
      expect(inflight[0].trace.spans.some((s: any) => s.type === "tool")).toBe(true);

      expect(inflight[1].status).toBe("streaming");
      expect(inflight[1].content).toBe(NEXT_INTERMEDIATE_TEXT);
      expect(inflight[1].content).not.toContain(INTERMEDIATE_TEXT);
      const inflightGen = inflight[1].trace.spans.filter((s: any) => s.type === "generation");
      expect(inflightGen).toHaveLength(1);
      expect(inflightGen[0].data.output.content).toBe(NEXT_INTERMEDIATE_TEXT);
      expect(inflight[1].trace.spans.some((s: any) => s.id === "call_abort_1")).toBe(false);
      expect(inflight[1].trace.spans.some((s: any) => s.id === "call_abort_2")).toBe(false);

      releaseThird();
      expect(
        await waitFor(async () => {
          const last = (await getMessages(sessionId)).filter((m) => m.role === "assistant").pop();
          return last?.status === "completed";
        }, 8000),
      ).toBe(true);

      // 落定：前序 interrupted 消息保持不变，新提问只带自己的分段与最终回复
      const settled = (await getMessages(sessionId)).filter((m) => m.role === "assistant");
      expect(settled).toHaveLength(2);
      expect(settled[0].status).toBe("interrupted");
      expect(settled[0].content).toBe("");
      expect(settled[1].status).toBe("completed");
      expect(settled[1].content).toBe(FINAL_REPLY_TEXT);
      expect(settled[1].trace.spans.map((s: any) => s.type)).toEqual([
        "generation",
        "tool",
        "generation",
      ]);
      expect(settled[1].trace.spans[0].data.output.content).toBe(NEXT_INTERMEDIATE_TEXT);
      expect(settled[1].trace.spans[2].data.output.content).toBe(FINAL_REPLY_TEXT);
      // 新提问各分段的产出（不含发往模型的上下文）绝不混入上一轮的中途文本
      expect(
        settled[1].trace.spans.map((s: any) => s.data?.output?.content ?? null),
      ).toEqual([NEXT_INTERMEDIATE_TEXT, null, FINAL_REPLY_TEXT]);
      expect(settled[1].content).not.toContain(INTERMEDIATE_TEXT);
    } finally {
      releaseSecond?.();
      releaseThird?.();
      await runtime.close();
    }
  });

  it("QQ 私聊通道隔离：多轮中途过渡文本与最终回复只投递最终回复", async () => {
    const { db, faux, runtime } = await setup();
    try {
      db.setSetting("qq_c2c_enabled", "true");
      db.setSetting("qq_allow_unlisted_users", "true");

      const sent: string[] = [];
      const bot = new QQBotService(db, runtime, {
        senderFn: async (target) => {
          sent.push(target.chunks.join(""));
        },
      });

      faux.setResponses([
        fauxAssistantMessage(
          [fauxThinking(ROUND1_THOUGHT), fauxText(INTERMEDIATE_TEXT), fauxToolCall("list_hosts", {}, { id: "call_qq_1" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxThinking(ROUND3_THOUGHT), fauxText(FINAL_REPLY_TEXT)]),
      ]);

      const result = await bot.handleInboundMessage({
        contextType: "c2c",
        userOpenid: "qq_user_01",
        userName: "Kougami",
        content: "主机状态如何",
        msgId: "qq_msg_1",
      });

      expect(result.allowed).toBe(true);
      expect(sent.length).toBeGreaterThan(0);
      const delivered = sent.join("");
      expect(delivered).toBe(FINAL_REPLY_TEXT);
      expect(delivered).not.toContain(INTERMEDIATE_TEXT);
    } finally {
      await runtime.close();
    }
  });
});
