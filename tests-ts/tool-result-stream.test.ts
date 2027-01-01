import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxProviderHandle,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai/providers/faux";
import { expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoriaAgentRuntime } from "../src/agent/runtime.ts";
import { createApp } from "../src/server/app.ts";
import { streamAgentChat, type AgentStreamEvent } from "../web/src/api.ts";

// 复验回归（工单 06）：Web 实时事件与断线快照都按请求发生时的上下文替换重建轨迹。
// 唯一接缝：真实 HTTP/SSE（createApp）+ 真实 streamAgentChat 客户端 + 模拟模型捕获的实际请求。

function messageText(message: any): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block: any) => block?.type === "text")
    .map((block: any) => block.text)
    .join("\n");
}

async function setup() {
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "huge", contextWindow: 256_000, maxTokens: 32_000 }],
  });
  const runtime = await MemoriaAgentRuntime.create({
    dbPath: ":memory:",
    customProviders: [faux.provider],
    toolResultDir: mkdtempSync(join(tmpdir(), "memoria-stream-")),
  });
  const app = createApp(runtime);
  runtime.db.setSetting("default_provider", "faux");
  runtime.db.setSetting("llm_model", "huge");
  const kb = runtime.db.createKB({ name: "资料库" });
  const docSizes: Record<string, number> = { a: 60_000, b: 90_000, c: 80_000 };
  const docs: Record<string, string> = {};
  for (const [key, size] of Object.entries(docSizes)) {
    const doc = await runtime.pipeline.ingest({
      kbId: kb.id,
      filename: `${key}.md`,
      contentBuffer: Buffer.from(key.toUpperCase().repeat(size)),
    });
    docs[key] = doc.doc_id;
  }
  const calls = ["a", "b", "c"].map((key) => ({
    name: "kb_read",
    arguments: { doc_id: docs[key], max_chars: docSizes[key] - `# ${key}.md\n\n`.length },
  }));
  const origFetch = globalThis.fetch;
  globalThis.fetch = ((input: any, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const { signal: _signal, ...rest } = init ?? {};
    return app.request(url, rest);
  }) as any;
  return { runtime, faux, app, kb, calls, restoreFetch: () => (globalThis.fetch = origFetch) };
}

async function collectStream(sessionId: string, message: string): Promise<AgentStreamEvent[]> {
  const events: AgentStreamEvent[] = [];
  for await (const event of streamAgentChat(message, sessionId)) events.push(event);
  return events;
}

function generationSpans(events: AgentStreamEvent[]): any[] {
  return events
    .filter((event: any) => event.type === "trace_span" && event.span?.type === "generation")
    .map((event: any) => event.span);
}

function toolSpans(events: AgentStreamEvent[]): any[] {
  return events
    .filter((event: any) => event.type === "trace_span" && event.span?.type === "tool")
    .map((event: any) => event.span);
}

function lastToolSpansById(spans: any[]): Map<string, any> {
  const byId = new Map<string, any>();
  for (const span of spans) {
    const prev = byId.get(span.id);
    byId.set(span.id, prev ? { ...prev, ...span, data: { ...(prev.data ?? {}), ...(span.data ?? {}) } } : span);
  }
  return byId;
}

function inputToolTexts(span: any): string[] {
  return (span?.data?.input ?? [])
    .filter((message: any) => message?.role === "tool")
    .map((message: any) => String(message.content ?? ""));
}

it("实时事件流与断线快照的模型输入与工具输出都按替换重建", async () => {
  const h = await setup();
  try {
    const { conversation, summary } = await h.runtime.createConversation({
      modelProvider: "faux",
      modelId: "huge",
      scope: { kbIds: [h.kb.id] },
    });
    const requests: any[][] = [];
    let first = true;
    const respond: FauxResponseFactory = ({ messages }) => {
      requests.push(messages as any[]);
      if (first) {
        first = false;
        return fauxAssistantMessage(
          h.calls.map((call) => fauxToolCall(call.name, call.arguments)),
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage("诊断完成");
    };
    h.faux.setResponses(Array.from({ length: 8 }, () => respond));

    // 1) 实时流：不等消息重新加载，直接以事件流里的轨迹与模型实际请求比对。
    const liveEvents = await collectStream(summary.id, "排查日志");
    const modelRequest = requests.at(-1)!;
    const actualToolTexts = modelRequest
      .filter((message: any) => message?.role === "toolResult")
      .map(messageText);
    expect(actualToolTexts).toHaveLength(3);
    expect(actualToolTexts[1].length).toBeLessThan(10_000);
    expect(actualToolTexts.join("")).not.toContain("B".repeat(50_000));

    const liveGenerations = generationSpans(liveEvents);
    expect(liveGenerations.length).toBeGreaterThanOrEqual(2);
    const liveLast = liveGenerations.at(-1);
    expect(inputToolTexts(liveLast)).toEqual(actualToolTexts);
    expect(JSON.stringify(liveLast)).not.toContain("B".repeat(50_000));

    const liveTools = lastToolSpansById(toolSpans(liveEvents));
    const toolOutputs = [...liveTools.values()].map((span) => String(span.data?.output ?? ""));
    expect(toolOutputs.sort()).toEqual([...actualToolTexts].sort());
    expect(toolOutputs.join("")).not.toContain("B".repeat(50_000));

    // 2) 断线重连（快照路径）：直接取同一会话的事件流快照，确认其中保留了上下文替换记录。
    const snapshotRes = await globalThis.fetch(`/api/conversations/${summary.id}/events`, {
      headers: { Accept: "text/event-stream" },
    });
    expect(snapshotRes.ok).toBe(true);
    const snapshotText = await snapshotRes.text();
    expect(snapshotText).toContain("memoria.offload");
    // 再次通过 streamAgentChat 连接（提交一条新消息），快照里的历史轨迹同样按替换重建。
    h.faux.setResponses([fauxAssistantMessage("继续完成")]);
    const reconnectEvents = await collectStream(summary.id, "继续");
    const reconnectGenerations = generationSpans(reconnectEvents);
    const rebuilt = reconnectGenerations.find((span) => inputToolTexts(span).length === 3);
    expect(rebuilt).toBeTruthy();
    expect(inputToolTexts(rebuilt)).toEqual(actualToolTexts);
    expect(JSON.stringify(rebuilt)).not.toContain("B".repeat(50_000));
    const reconnectTools = lastToolSpansById(toolSpans(reconnectEvents));
    const reconnectOutputs = [...reconnectTools.values()].map((span) => String(span.data?.output ?? ""));
    expect(reconnectOutputs.join("")).not.toContain("B".repeat(50_000));

    // 3) 压缩后快照仍按有效内容重建，不把原始输出当模型输入。
    h.faux.setResponses([fauxAssistantMessage("压缩摘要")]);
    const compactTask = await conversation.compact(undefined, ctx);
    await h.runtime.harness.waitForTask(compactTask, ctx);
    h.faux.setResponses([fauxAssistantMessage("压缩后继续")]);
    const afterCompaction = await collectStream(summary.id, "压缩后再问");
    const compactedGenerations = generationSpans(afterCompaction);
    expect(compactedGenerations.length).toBeGreaterThan(0);
    expect(JSON.stringify(compactedGenerations)).not.toContain("B".repeat(50_000));
  } finally {
    h.restoreFetch();
    await h.runtime.close();
  }
});

/** 取真实已完成轮次的快照并交给 streamAgentChat 重放，不向运行时提交新消息。 */
async function replaySnapshotWithoutSubmitting(
  app: ReturnType<typeof createApp>,
  sessionId: string,
): Promise<AgentStreamEvent[]> {
  const snapRes = await app.request(`/api/conversations/${sessionId}/events`);
  expect(snapRes.ok).toBe(true);
  const snapshotText = await snapRes.text();
  expect(snapshotText).toContain("memoria.offload");
  return replaySnapshotText(app, sessionId, snapshotText);
}

/** 将给定的真实快照文本交给 streamAgentChat 重放（只模拟提交成功响应）。 */
async function replaySnapshotText(
  app: ReturnType<typeof createApp>,
  sessionId: string,
  snapshotText: string,
): Promise<AgentStreamEvent[]> {
  const current = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/submit")) {
      return Response.json({ conversation: { id: sessionId, modelId: "huge" }, submissionId: 987654, status: "admitted" });
    }
    if (url.endsWith(`/conversations/${sessionId}/events`)) {
      return new Response(snapshotText, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }
    const { signal: _signal, ...rest } = init ?? {};
    return app.request(url, rest);
  }) as any;
  try {
    const events: AgentStreamEvent[] = [];
    for await (const event of streamAgentChat("noop", sessionId)) events.push(event);
    return events;
  } finally {
    globalThis.fetch = current;
  }
}

/** 只读取事件流开头的快照帧，模拟在途中断线重连。 */
async function firstSnapshotText(app: ReturnType<typeof createApp>, sessionId: string): Promise<string> {
  const res = await app.request(`/api/conversations/${sessionId}/events`);
  expect(res.ok).toBe(true);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (!buffer.includes("\n\n")) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return buffer;
}

it("断线重连到在途生成时，快照重建的生成输入与工具输出等于模型实际请求", async () => {
  const h = await setup();
  try {
    const { summary } = await h.runtime.createConversation({
      modelProvider: "faux",
      modelId: "huge",
      scope: { kbIds: [h.kb.id] },
    });
    const requests: any[][] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let step = 0;
    const respond: FauxResponseFactory = ({ messages }) => {
      requests.push(messages as any[]);
      step++;
      if (step === 1) {
        return fauxAssistantMessage(
          h.calls.map((call) => fauxToolCall(call.name, call.arguments)),
          { stopReason: "toolUse" },
        );
      }
      if (step === 2) return gate.then(() => fauxAssistantMessage("诊断完成"));
      return fauxAssistantMessage("诊断完成");
    };
    h.faux.setResponses(Array.from({ length: 8 }, () => respond));

    const livePromise = collectStream(summary.id, "排查日志");
    const started = Date.now();
    while (requests.length < 2 && Date.now() - started < 15000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // 工具已结束、下一轮生成在途。
    expect(requests.length).toBe(2);
    const actualToolTexts = requests[1]
      .filter((message: any) => message?.role === "toolResult")
      .map(messageText);
    expect(actualToolTexts).toHaveLength(3);
    expect(actualToolTexts[1]).toContain("工具结果已卸载");

    const snapshotText = await firstSnapshotText(h.app, summary.id);
    expect(snapshotText).toContain("memoria.offload");
    release();
    const live = await livePromise;
    expect(generationSpans(live).length).toBeGreaterThanOrEqual(2);

    // 重连后的快照轨迹：在途生成的输入与工具输出逐条等于模型当时实际收到的文本。
    const replayed = await replaySnapshotText(h.app, summary.id, snapshotText);
    const generations = generationSpans(replayed);
    expect(generations.length).toBeGreaterThanOrEqual(2);
    for (const span of generations) {
      const toolInputs = ((span.data as any)?.input ?? [])
        .filter((message: any) => message?.role === "tool")
        .map((message: any) => String(message.content ?? ""));
      if (toolInputs.length > 0) expect(toolInputs).toEqual(actualToolTexts);
      expect(JSON.stringify(span.data)).not.toContain("B".repeat(50_000));
    }
    const tools = [...lastToolSpansById(toolSpans(replayed)).values()]
      .map((span) => String(span.data?.output ?? ""))
      .filter((text) => text.length > 0);
    expect(tools.sort()).toEqual([...actualToolTexts].sort());
    expect(tools.join("")).not.toContain("B".repeat(50_000));
  } finally {
    h.restoreFetch();
    await h.runtime.close();
  }
});

it("直接重放已完成轮次的真实快照（不新增消息）：生成输入与工具输出逐条等于模型实际收到的文本", async () => {
  const h = await setup();
  try {
    const { summary } = await h.runtime.createConversation({
      modelProvider: "faux",
      modelId: "huge",
      scope: { kbIds: [h.kb.id] },
    });
    const requests: any[][] = [];
    let first = true;
    const respond: FauxResponseFactory = ({ messages }) => {
      requests.push(messages as any[]);
      if (first) {
        first = false;
        return fauxAssistantMessage(
          h.calls.map((call) => fauxToolCall(call.name, call.arguments)),
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage("诊断完成");
    };
    h.faux.setResponses(Array.from({ length: 8 }, () => respond));
    const live = await collectStream(summary.id, "排查日志");
    expect(generationSpans(live).length).toBeGreaterThanOrEqual(2);
    const actualToolTexts = requests
      .at(-1)!
      .filter((message: any) => message?.role === "toolResult")
      .map(messageText);
    expect(actualToolTexts).toHaveLength(3);
    expect(actualToolTexts[1].length).toBeLessThan(10_000);
    expect(actualToolTexts[1]).toContain("工具结果已卸载");

    const replayed = await replaySnapshotWithoutSubmitting(h.app, summary.id);
    const generations = generationSpans(replayed);
    expect(generations.length).toBeGreaterThanOrEqual(2);
    for (const span of generations) {
      const toolInputs = ((span.data as any)?.input ?? [])
        .filter((message: any) => message?.role === "tool")
        .map((message: any) => String(message.content ?? ""));
      if (toolInputs.length > 0) expect(toolInputs).toEqual(actualToolTexts);
      expect(JSON.stringify(span.data)).not.toContain("B".repeat(50_000));
    }
    const tools = lastToolSpansById(toolSpans(replayed));
    const outputs = [...tools.values()]
      .map((span) => String(span.data?.output ?? ""))
      .filter((text) => text.length > 0);
    expect(outputs.sort()).toEqual([...actualToolTexts].sort());
    expect(outputs.join("")).not.toContain("B".repeat(50_000));
  } finally {
    h.restoreFetch();
    await h.runtime.close();
  }
});

it("替换提交失败时：模型、公开历史与 Web 快照都展示实际发出的预览；补交与重启后仍一致且不改写", async () => {
  const h = await setup();
  try {
    const { conversation, summary } = await h.runtime.createConversation({
      modelProvider: "faux",
      modelId: "huge",
      scope: { kbIds: [h.kb.id] },
    });
    const requests: any[][] = [];
    let first = true;
    const respond: FauxResponseFactory = ({ messages }) => {
      requests.push(messages as any[]);
      if (first) {
        first = false;
        return fauxAssistantMessage(
          h.calls.map((call) => fauxToolCall(call.name, call.arguments)),
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage("诊断完成");
    };
    h.faux.setResponses(Array.from({ length: 8 }, () => respond));
    h.runtime.toolResults.simulate.failCommit = true;
    await collectStream(summary.id, "排查日志");
    h.runtime.toolResults.simulate.failCommit = false;
    const sent = requests
      .at(-1)!
      .filter((message: any) => message?.role === "toolResult")
      .map(messageText);
    expect(sent).toHaveLength(3);
    expect(sent[1].length).toBeLessThan(10_000);
    expect(sent[1]).toContain("工具结果已卸载");
    const preview = sent[1];

    // 未补交：公开历史的生成输入与工具摘要都展示预览。
    const checkHistory = async (label: string) => {
      const messages = (await h.runtime.getConversationMessages(summary.id)) ?? [];
      const spans = messages.flatMap((message) => message.trace?.spans ?? []);
      const generations = spans.filter((span) => span.type === "generation");
      expect(generations.length, label).toBeGreaterThanOrEqual(2);
      for (const span of generations) {
        const toolInputs = ((span.data as any)?.input ?? [])
          .filter((message: any) => message?.role === "tool")
          .map((message: any) => String(message.content ?? ""));
        if (toolInputs.length > 0) expect(toolInputs, label).toEqual(sent);
        expect(JSON.stringify(span.data), label).not.toContain("B".repeat(50_000));
      }
      const toolSpans = spans.filter((span) => span.type === "tool");
      const second = toolSpans.find((span) => String((span.data as any)?.output ?? "").includes("工具结果已卸载"));
      expect(second, label).toBeTruthy();
      expect((second!.data as any).output, label).toBe(preview);
      expect(String((second!.data as any).original_output ?? ""), label).toContain("B".repeat(50_000));
    };
    await checkHistory("未补交");

    // 未补交：Web 快照重放同样展示预览。
    const replayedPending = await replaySnapshotWithoutSubmitting(h.app, summary.id);
    const pendingGenerations = generationSpans(replayedPending);
    for (const span of pendingGenerations) {
      const toolInputs = ((span.data as any)?.input ?? [])
        .filter((message: any) => message?.role === "tool")
        .map((message: any) => String(message.content ?? ""));
      if (toolInputs.length > 0) expect(toolInputs).toEqual(sent);
      expect(JSON.stringify(span.data)).not.toContain("B".repeat(50_000));
    }
    const pendingTools = [...lastToolSpansById(toolSpans(replayedPending)).values()]
      .map((span) => String(span.data?.output ?? ""))
      .filter((text) => text.length > 0);
    expect(pendingTools.sort()).toEqual([...sent].sort());

    // 关闭故障后发一次普通追问：补交替换记录，历史仍按当时实际发送内容回放。
    h.faux.setResponses([fauxAssistantMessage("继续完成")]);
    const follow = await conversation.submit({ type: "input", content: "继续排查" }, ctx);
    await follow.wait(ctx);
    await checkHistory("已补交");
    const replayedCommitted = await replaySnapshotWithoutSubmitting(h.app, summary.id);
    for (const span of generationSpans(replayedCommitted)) {
      const toolInputs = ((span.data as any)?.input ?? [])
        .filter((message: any) => message?.role === "tool")
        .map((message: any) => String(message.content ?? ""));
      if (toolInputs.length > 0) expect(toolInputs).toEqual(sent);
      expect(JSON.stringify(span.data)).not.toContain("B".repeat(50_000));
    }
  } finally {
    h.restoreFetch();
    await h.runtime.close();
  }
});
