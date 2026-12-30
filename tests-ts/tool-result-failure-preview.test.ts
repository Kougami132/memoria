import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxProviderHandle,
} from "@earendil-works/pi-ai/providers/faux";
import type { Conversation } from "@earendil-works/pi-durable";
import { expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoriaAgentRuntime } from "../src/agent/runtime.ts";
import { estimateToolMessageTokens } from "../src/agent/tool-results.ts";

// 代码审查回归（工单 01/02）：单条保护失败时的安全预览同样受预算约束，不得给固定长度的切片。
// 唯一接缝：公开会话运行时 + 模拟模型 + 真实持久化条目。

function messageText(message: any): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block: any) => block?.type === "text")
    .map((block: any) => block.text)
    .join("");
}

it("单条保护失败时的安全预览受单条 Token 预算约束", async () => {
  const faux: FauxProviderHandle = fauxProvider({
    provider: "faux",
    models: [{ id: "tiny", contextWindow: 3_000, maxTokens: 1_000 }],
  });
  const runtime = await MemoriaAgentRuntime.create({
    dbPath: ":memory:",
    customProviders: [faux.provider],
    toolResultDir: mkdtempSync(join(tmpdir(), "memoria-failure-preview-")),
  });
  try {
    const kb = runtime.db.createKB({ name: "资料库" });
    const doc = await runtime.pipeline.ingest({
      kbId: kb.id,
      filename: "a.md",
      contentBuffer: Buffer.from("A".repeat(3_000)),
    });
    const { conversation } = await runtime.createConversation({
      modelProvider: "faux",
      modelId: "tiny",
      scope: { kbIds: [kb.id] },
    });
    runtime.toolResults.simulate.failOffload = true;
    let request: any[] = [];
    let first = true;
    faux.setResponses(Array.from({ length: 8 }, () => ({ messages }: any) => {
      if (first) {
        first = false;
        return fauxAssistantMessage(
          fauxToolCall("kb_read", { doc_id: doc.doc_id, max_chars: 3_000 }),
          { stopReason: "toolUse" },
        );
      }
      request = messages as any[];
      return fauxAssistantMessage("已处理");
    }));
    const task = await conversation.submit({ type: "input", content: "读文档" }, ctx);
    const settled = await task.wait(ctx);
    runtime.toolResults.simulate.failOffload = false;

    // 持久化的工具结果条目就是包装层 catch 的产物：只保留安全预览与失败提示。
    const durableId = String(runtime.db.getConversation(String(conversation.id))!.durableId);
    const conv = await runtime.harness.conversation(Number(durableId) as any, ctx);
    const entries = (await conv!.entries({ order: "ascending" }, 200, undefined, ctx)).items;
    const toolEntry = entries.find((entry: any) => entry.kind === "pi.tool-result") as any;
    expect(toolEntry).toBeTruthy();
    const persisted = toolEntry.model?.[0];
    const text = messageText(persisted);
    expect(text).toContain("[工具结果未能保存]");
    expect(text).not.toContain("A".repeat(2_500));
    expect(text).not.toContain("read_tool_result");

    // 3,000 Token 窗口下可用余量不足 550：固定 2,000 字符的切片会超出单条预算。
    const budgetTokens = await singleTokensFor(runtime, durableId);
    expect(estimateToolMessageTokens("kb_read", text, true, "call")).toBeLessThanOrEqual(budgetTokens);

    // 模型同样没有收到超限原文。
    expect(settled.status).toBe("done");
    const sent = request.filter((message: any) => message?.role === "toolResult").map(messageText);
    expect(sent.join("")).not.toContain("A".repeat(2_500));
  } finally {
    await runtime.close();
  }
});

/** 复算该会话的单条 Token 预算（与包装层使用同一口径）。 */
async function singleTokensFor(runtime: MemoriaAgentRuntime, durableId: string): Promise<number> {
  const conv = await runtime.harness.conversation(Number(durableId) as any, ctx);
  const entries = (await conv!.entries({ order: "ascending" }, 200, undefined, ctx)).items;
  const assistant = entries.find((entry: any) => entry.kind === "pi.assistant") as any;
  const view = await conv!.context(ctx, { at: assistant.id });
  const { usedTokens } = await import("../src/agent/context-usage.ts");
  const { computeBudget } = await import("../src/agent/tool-results.ts");
  const model = runtime.toolResults.getModels()!.getModel("faux", "tiny");
  const budget = computeBudget(model as any, usedTokens(view));
  return budget.singleTokens;
}
