import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxProviderHandle,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai/providers/faux";
import type { Conversation } from "@earendil-works/pi-durable";
import { expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoriaAgentRuntime } from "../src/agent/runtime.ts";
import { estimateToolMessageTokens, ROUND_CHAR_LIMIT } from "../src/agent/tool-results.ts";

// 工单 03：整轮按余量卸载最大结果并处理异常。
// 唯一接缝：公开会话运行时 + 模拟模型捕获真实请求。

interface Setup {
  runtime: MemoriaAgentRuntime;
  faux: FauxProviderHandle;
  kbId: string;
}

async function setup(): Promise<Setup> {
  const faux = fauxProvider({
    provider: "faux",
    models: [
      { id: "huge", contextWindow: 256_000, maxTokens: 32_000 },
      { id: "wide", contextWindow: 128_000, maxTokens: 16_000 },
      { id: "small", contextWindow: 8_000, maxTokens: 1_000 },
    ],
  });
  const runtime = await MemoriaAgentRuntime.create({
    dbPath: ":memory:",
    customProviders: [faux.provider],
    toolResultDir: mkdtempSync(join(tmpdir(), "memoria-round-")),
  });
  const kb = runtime.db.createKB({ name: "资料库" });
  return { runtime, faux, kbId: kb.id };
}

function messageText(message: any): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block: any) => block?.type === "text")
    .map((block: any) => block.text)
    .join("");
}

function toolResults(messages: readonly any[]): any[] {
  return messages.filter((message) => message?.role === "toolResult");
}

async function ingest(runtime: MemoriaAgentRuntime, kbId: string, content: string, filename: string) {
  const doc = await runtime.pipeline.ingest({ kbId, filename, contentBuffer: Buffer.from(content) });
  return doc.doc_id;
}

async function newConversation(
  runtime: MemoriaAgentRuntime,
  kbId: string,
  modelId: string,
): Promise<Conversation> {
  const { conversation } = await runtime.createConversation({
    modelProvider: "faux",
    modelId,
    scope: { kbIds: [kbId] },
  });
  return conversation;
}

/** 一轮并发工具调用，返回模型实际收到的下一轮请求。 */
async function runParallelRound(
  conversation: Conversation,
  faux: FauxProviderHandle,
  calls: Array<{ name: string; arguments: any }>,
  user = "并行执行",
): Promise<readonly any[]> {
  let captured: readonly any[] | undefined;
  let first = true;
  const respond: FauxResponseFactory = ({ messages }) => {
    if (first) {
      first = false;
      return fauxAssistantMessage(
        calls.map((call) => fauxToolCall(call.name, call.arguments)),
        { stopReason: "toolUse" },
      );
    }
    if (captured === undefined && messages.some((message: any) => message?.role === "toolResult")) {
      captured = messages;
    }
    return fauxAssistantMessage("已处理");
  };
  faux.setResponses(Array.from({ length: 12 }, () => respond));
  const task = await conversation.submit({ type: "input", content: user }, ctx);
  const settled = await task.wait(ctx);
  expect(settled.status).toBe("done");
  expect(captured).toBeTruthy();
  return captured ?? [];
}

it("256,000 窗口下 60,000、90,000、80,000 字符并行只卸载最大的那条，换调用顺序选择不变", async () => {
  const { runtime, faux, kbId } = await setup();
  try {
    const sizes: Record<string, number> = { a: 60_000, b: 90_000, c: 80_000 };
    const docs: Record<string, string> = {};
    for (const [key, size] of Object.entries(sizes)) {
      docs[key] = await ingest(runtime, kbId, `${key.toUpperCase()}开头${"x".repeat(size - 20)}${key.toUpperCase()}结尾`, `${key}.md`);
    }
    const call = (key: string) => ({
      name: "kb_read",
      arguments: { doc_id: docs[key], max_chars: sizes[key] - `# ${key}.md\n\n`.length },
    });

    for (const order of [["a", "b", "c"], ["c", "b", "a"], ["b", "a", "c"]]) {
      const conversation = await newConversation(runtime, kbId, "huge");
      const request = await runParallelRound(conversation, faux, order.map(call));
      const results = toolResults(request);
      expect(results).toHaveLength(3);
      const offloaded = results.filter((message) => messageText(message).includes("[工具结果已卸载]"));
      expect(offloaded).toHaveLength(1);
      // 被卸载的永远是 90,000 字符那条（b）。
      expect(messageText(offloaded[0])).toContain("b.md");
      expect(messageText(offloaded[0])).toContain("原文共 8");
      const kept = results.filter((message) => !messageText(message).includes("[工具结果已卸载]"));
      expect(kept).toHaveLength(2);
      expect(kept.some((message) => messageText(message).includes("a.md"))).toBe(true);
      expect(kept.some((message) => messageText(message).includes("c.md"))).toBe(true);
      // 两条 100,000 字符恰好通过整轮字符上限检查（此处验证 60,000 + 80,000 未超限）。
      expect(ROUND_CHAR_LIMIT).toBe(200_000);
    }
  } finally {
    await runtime.close();
  }
});

it("整轮 Token 预算按余量收紧：128,000 窗口下两条 40,000 字符只卸载调用顺序在前的一条", async () => {
  const { runtime, faux, kbId } = await setup();
  try {
    const first = await ingest(runtime, kbId, `第一条${"a".repeat(39_990)}结尾一`, "one.md");
    const second = await ingest(runtime, kbId, `第二条${"b".repeat(39_990)}结尾二`, "two.md");
    // 长输入把已用占用推到约 88,000 Token：余量约 20,000，小于整轮 30%（38,400）。
    const longUser = "x".repeat(176_000);
    const conversation = await newConversation(runtime, kbId, "wide");
    const request = await runParallelRound(
      conversation,
      faux,
      [
        { name: "kb_read", arguments: { doc_id: first, max_chars: 40_000 - 9 } },
        { name: "kb_read", arguments: { doc_id: second, max_chars: 40_000 - 9 } },
      ],
      longUser,
    );
    const results = toolResults(request);
    expect(results).toHaveLength(2);
    const offloaded = results.filter((message) => messageText(message).includes("[工具结果已卸载]"));
    expect(offloaded).toHaveLength(1);
    // 两条同样大小，按调用顺序卸载第一条。
    expect(messageText(results[0])).toContain("[工具结果已卸载]");
    expect(messageText(results[1])).not.toContain("[工具结果已卸载]");
    // 整轮 Token 合计不超过余量允许的整轮预算。
    const total = results.reduce(
      (sum, message) => sum + estimateToolMessageTokens(message.toolName, messageText(message)),
      0,
    );
    expect(total).toBeLessThan(22_000);
  } finally {
    await runtime.close();
  }
});

it("8,000 Token 窗口下七条超限结果的预览合计不超过 2,400 Token，且保留路径与恢复说明", async () => {
  const { runtime, faux, kbId } = await setup();
  try {
    const calls: Array<{ name: string; arguments: any }> = [];
    for (let i = 0; i < 7; i++) {
      const docId = await ingest(runtime, kbId, `${"P".repeat(120_000)}`, `p${i}.md`);
      calls.push({ name: "kb_read", arguments: { doc_id: docId, max_chars: 120_000 - 8 } });
    }
    const conversation = await newConversation(runtime, kbId, "small");
    const request = await runParallelRound(conversation, faux, calls);
    const results = toolResults(request);
    expect(results).toHaveLength(7);
    for (const message of results) {
      const text = messageText(message);
      expect(text).toContain("[工具结果已卸载]");
      expect(text).toContain("read_tool_result(path=");
      expect(text).not.toContain("P".repeat(2_000));
    }
    const total = results.reduce(
      (sum, message) => sum + estimateToolMessageTokens(message.toolName, messageText(message)),
      0,
    );
    expect(total).toBeLessThanOrEqual(2_400);
  } finally {
    await runtime.close();
  }
});

it("整轮钩子失败或替换记录缺失时，发出请求前按原调用补齐且不重复执行原操作", async () => {
  const { runtime, faux, kbId } = await setup();
  try {
    const docId = await ingest(runtime, kbId, `开头${"R".repeat(120_000)}结尾`, "recover.md");

    // 1) 整轮钩子抛错：发出请求前复核时补齐替换。
    runtime.toolResults.simulate.failAfterTools = true;
    const hookFailConversation = await newConversation(runtime, kbId, "huge");
    const hookFailRequest = await runParallelRound(hookFailConversation, faux, [
      { name: "kb_read", arguments: { doc_id: docId, max_chars: 120_000 - 9 } },
    ]);
    runtime.toolResults.simulate.failAfterTools = false;
    const hookFailText = messageText(toolResults(hookFailRequest)[0]);
    expect(hookFailText).toContain("[工具结果已卸载]");
    expect(hookFailText).not.toContain("R".repeat(2_000));

    // 2) 整轮替换记录未提交（如中断或重启）：复用已保存文件补齐，不产生重复引用。
    runtime.toolResults.simulate.skipEdit = true;
    const missingEditConversation = await newConversation(runtime, kbId, "huge");
    const missingEditRequest = await runParallelRound(missingEditConversation, faux, [
      { name: "kb_read", arguments: { doc_id: docId, max_chars: 120_000 - 9 } },
    ]);
    runtime.toolResults.simulate.skipEdit = false;
    const missingText = messageText(toolResults(missingEditRequest)[0]);
    expect(missingText).toContain("[工具结果已卸载]");
    expect(missingText).not.toContain("R".repeat(2_000));
    const durableId = String(runtime.db.getConversation(String(missingEditConversation.id))!.durableId);
    // 按原调用复用已保存的文件：同一调用只有一份有效引用。
    expect(runtime.toolResults.listRefs(durableId)).toHaveLength(1);
  } finally {
    await runtime.close();
  }
});

it("极小窗口下必要提示仍放不下时暂停并说明原因，模型收不到超限原文", async () => {
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "tiny", contextWindow: 1_024, maxTokens: 512 }],
  });
  const runtime = await MemoriaAgentRuntime.create({
    dbPath: ":memory:",
    customProviders: [faux.provider],
    toolResultDir: mkdtempSync(join(tmpdir(), "memoria-tiny-")),
  });
  try {
    const kb = runtime.db.createKB({ name: "资料库" });
    const doc = await runtime.pipeline.ingest({
      kbId: kb.id,
      filename: "big.md",
      contentBuffer: Buffer.from(`极小窗口${"T".repeat(4_000)}结尾`),
    });
    const seen: string[] = [];
    let first = true;
    const respond: FauxResponseFactory = ({ messages }) => {
      seen.push(JSON.stringify(messages));
      if (first) {
        first = false;
        return fauxAssistantMessage(
          fauxToolCall("kb_read", { doc_id: doc.doc_id, max_chars: 4_000 }),
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage("已处理");
    };
    faux.setResponses(Array.from({ length: 12 }, () => respond));
    const { conversation, summary } = await runtime.createConversation({
      modelProvider: "faux",
      modelId: "tiny",
      scope: { kbIds: [kb.id] },
    });
    const task = await conversation.submit({ type: "input", content: "看日志" }, ctx);
    await task.wait(ctx);
    // 模型收到的任何请求都不含超限原文。
    for (const request of seen) expect(request).not.toContain("T".repeat(2_000));
    const messages = (await runtime.getConversationMessages(summary.id)) ?? [];
    const outputs = messages.flatMap((message) => message.trace?.spans ?? [])
      .filter((span) => span.type === "tool")
      .map((span) => String((span.data as any)?.output ?? ""));
    expect(outputs.length).toBeGreaterThan(0);
    expect(outputs.join("\n")).not.toContain("T".repeat(2_000));
  } finally {
    await runtime.close();
  }
});

