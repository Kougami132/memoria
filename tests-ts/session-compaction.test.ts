import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai/providers/faux";
import { CompactionEntry, LiveDoc, UserEntry } from "@earendil-works/pi-durable";
import { expect, it } from "vitest";
import { MemoriaAgentRuntime } from "../src/agent/runtime.ts";
import { createApp } from "../src/server/app.ts";

async function setup() {
  const faux = fauxProvider({
    provider: "faux",
    models: [
      { id: "large", contextWindow: 128_000, maxTokens: 16_000 },
      { id: "small", contextWindow: 8_000, maxTokens: 1_000 },
      { id: "long-output", contextWindow: 8_000, maxTokens: 8_000 },
    ],
  });
  const runtime = await MemoriaAgentRuntime.create({ dbPath: ":memory:", customProviders: [faux.provider] });
  return { runtime, faux };
}

// 无工具和附加提示的运行时会话，历史约 4,000 Token，下一条约 2,000 Token。
async function withHistory(runtime: MemoriaAgentRuntime, modelId: string) {
  const conversation = await runtime.harness.createConversation({
    ownership: { kind: "ownerless" },
    agent: { model: { provider: "faux", modelId }, extensions: [] },
  }, ctx);
  const previous = await conversation.submit({
    type: "write",
    entry: { kind: UserEntry.kind, model: [{ role: "user", content: "a".repeat(14_000), timestamp: 1 }] },
  }, ctx);
  await previous.wait(ctx);
  return conversation;
}

it("占用约 75% 时允许先收到回答，摘要稍后生效", async () => {
  const { runtime, faux } = await setup();
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => { release = resolve; });
  try {
    const conversation = await withHistory(runtime, "small");
    const respond: FauxResponseFactory = async ({ messages }) => {
      if (JSON.stringify(messages).includes("新提问")) return fauxAssistantMessage("先回答");
      await delayed;
      return fauxAssistantMessage("稍后生效的摘要");
    };
    faux.setResponses([respond, respond]);
    const next = await conversation.submit({ type: "input", content: "新提问" + "b".repeat(7_000) }, ctx);
    expect((await next.wait(ctx)).status).toBe("done");
    const live = await runtime.harness.snapshot(LiveDoc, conversation.id, ctx);
    expect(live?.compactions).toMatchObject([{ blocking: false }]);
    release();
    await runtime.harness.waitForTask(live!.compactions![0].taskId, ctx);
    const view = await conversation.context(ctx);
    expect(CompactionEntry.is(view.head)).toBe(true);
    expect(JSON.stringify(view.messages)).toContain("稍后生效的摘要");
  } finally {
    release();
    await runtime.close();
  }
});

it("两会话并发占用约 80% 时，只有最大输出更大的模型提前等待摘要", async () => {
  const { runtime, faux } = await setup();
  try {
    const short = await withHistory(runtime, "small");
    const long = await withHistory(runtime, "long-output");
    const inputs = new Map<string, string>();
    const respond: FauxResponseFactory = ({ messages }, _options, _state, model) => {
      const input = JSON.stringify(messages);
      if (!input.includes("新提问")) return fauxAssistantMessage("早期摘要");
      inputs.set(model.id, input);
      return fauxAssistantMessage("回答");
    };
    faux.setResponses([respond, respond, respond, respond]);
    await Promise.all([short, long].map(async (conversation) => {
      const reply = await conversation.submit({ type: "input", content: "新提问" + "b".repeat(8_400) }, ctx);
      await reply.wait(ctx);
    }));

    expect(inputs.get("small")).toContain("aaaa");
    expect(inputs.get("long-output")).toContain("早期摘要");
  } finally {
    await runtime.close();
  }
});

it("未到后台阈值就收到供应商溢出错误时，自动压缩后重试", async () => {
  const { runtime, faux } = await setup();
  try {
    const conversation = await withHistory(runtime, "small");
    faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "Your input exceeds the context window" }),
      fauxAssistantMessage("溢出摘要"),
      fauxAssistantMessage("恢复完成"),
    ]);
    const reply = await conversation.submit({ type: "input", content: "b".repeat(4_900) }, ctx);
    expect((await reply.wait(ctx)).status).toBe("done");
    const view = await conversation.context(ctx);
    expect(view.head?.data).toMatchObject({ reason: "overflow" });
    expect(JSON.stringify(view.messages)).toContain("恢复完成");
  } finally {
    await runtime.close();
  }
});

it("子智能体上下文超限后独立压缩，主会话只收到结论", async () => {
  const { runtime, faux } = await setup();
  try {
    const kb = runtime.db.createKB({ name: "文档库" });
    const doc = await runtime.pipeline.ingest({
      kbId: kb.id,
      filename: "data.md",
      contentBuffer: Buffer.from("文档原文" + "data ".repeat(800)),
    });
    let childRounds = 0;
    let childSawSummary = false;
    let childSawConclusion = false;
    let parentInput = "";
    const respond: FauxResponseFactory = ({ messages }) => {
      const systemText = JSON.stringify(messages[0] ?? {});
      if (systemText.includes("summarization assistant")) return fauxAssistantMessage("子会话摘要");
      const isParent = messages.some(
        (message: any) => message.role === "user" && message.content === "总结文档",
      );
      if (isParent) {
        if (parentInput === "" && !messages.some((message: any) => message.role === "toolResult")) {
          return fauxAssistantMessage(fauxToolCall("delegate_subagent", { task: "读取文档" }), {
            stopReason: "toolUse",
          });
        }
        parentInput = JSON.stringify(messages.map((message) => message.content));
        return fauxAssistantMessage("最终答复");
      }
      // 子会话：逐步累积到上下文超限触发自动压缩，再用结论收尾。
      if (JSON.stringify(messages.map((message) => message.content)).includes("compacted")) {
        childSawSummary = true;
      }
      if (childRounds < 8) {
        childRounds++;
        return fauxAssistantMessage(
          fauxToolCall("kb_read", { doc_id: doc.doc_id, max_chars: 3_850 }),
          { stopReason: "toolUse" },
        );
      }
      childSawConclusion = true;
      return fauxAssistantMessage("子任务结论");
    };
    faux.setResponses(Array.from({ length: 60 }, () => respond));
    const { conversation } = await runtime.createConversation({
      modelProvider: "faux", modelId: "small", scope: { kbIds: [kb.id] },
    });
    const task = await conversation.submit({ type: "input", content: "总结文档" }, ctx);
    await task.wait(ctx);
    expect(childSawSummary).toBe(true);
    expect(childSawConclusion).toBe(true);
    expect(parentInput).toContain("子任务结论");
    expect(parentInput).not.toContain("子会话摘要");
    expect(parentInput).not.toContain("文档原文");
    expect((await conversation.context(ctx)).head).toBeUndefined();
  } finally {
    await runtime.close();
  }
});

it("已有会话不再接受手动压缩请求", async () => {
  const { runtime } = await setup();
  try {
    const { summary } = await runtime.createConversation({ modelProvider: "faux", modelId: "small" });
    const response = await createApp(runtime).request(`/api/conversations/${summary.id}/compact`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ instructions: "手动摘要" }),
    });
    expect(response.status).toBe(404);
  } finally {
    await runtime.close();
  }
});

it("切换到小窗口后，下一次生成等压缩完成并使用摘要和近期原文", async () => {
  const { runtime, faux } = await setup();
  try {
    let request = "";
    faux.setResponses([
      fauxAssistantMessage("已读"),
      fauxAssistantMessage("早期摘要"),
      (context) => {
        request = JSON.stringify(context.messages);
        return fauxAssistantMessage("继续回答");
      },
    ]);
    const { conversation, summary } = await runtime.createConversation({ modelProvider: "faux", modelId: "large" });
    const first = await conversation.submit({ type: "input", content: "早期原文" + "a".repeat(20_000) }, ctx);
    await first.wait(ctx);
    await runtime.configureConversation(summary.id, { modelId: "small" });
    const next = await conversation.submit({ type: "input", content: "近期原文" + "b".repeat(7_000) }, ctx);
    await next.wait(ctx);

    expect(request).toContain("早期摘要");
    expect(request).toContain("近期原文");
    expect(request).not.toContain("早期原文");
  } finally {
    await runtime.close();
  }
});
