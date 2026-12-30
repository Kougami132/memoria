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
import { estimateToolMessageTokens } from "../src/agent/tool-results.ts";

// 复验回归（工单 01）：短结果的说明不能丢，重复缩短后的省略量必须按原文总长计算。
// 唯一接缝：公开会话运行时 + 模拟模型捕获真实请求。

interface Setup {
  runtime: MemoriaAgentRuntime;
  faux: FauxProviderHandle;
  kbId: string;
}

async function setup(models: Array<{ id: string; contextWindow: number; maxTokens: number }>): Promise<Setup> {
  const faux = fauxProvider({ provider: "faux", models });
  const runtime = await MemoriaAgentRuntime.create({
    dbPath: ":memory:",
    customProviders: [faux.provider],
    toolResultDir: mkdtempSync(join(tmpdir(), "memoria-note-")),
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

async function ingest(runtime: MemoriaAgentRuntime, kbId: string, content: string, filename = "a.md") {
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

async function runCalls(
  conversation: Conversation,
  faux: FauxProviderHandle,
  calls: Array<{ name: string; arguments: any }>,
): Promise<{ requests: any[][]; status: string }> {
  const requests: any[][] = [];
  let first = true;
  const respond: FauxResponseFactory = ({ messages }) => {
    requests.push(messages as any[]);
    if (first) {
      first = false;
      return fauxAssistantMessage(
        calls.map((call) => fauxToolCall(call.name, call.arguments)),
        { stopReason: "toolUse" },
      );
    }
    return fauxAssistantMessage("已处理");
  };
  faux.setResponses(Array.from({ length: 12 }, () => respond));
  const task = await conversation.submit({ type: "input", content: "读取" }, ctx);
  const settled = await task.wait(ctx);
  return { requests, status: settled.status };
}

/** 解析首尾预览：可见首尾长度、省略量与脚注。 */
function parsePreview(text: string) {
  const footerAt = text.search(/\n\n\[(工具结果已卸载|工具结果未能保存)\]/);
  const body = footerAt >= 0 ? text.slice(0, footerAt) : text;
  const footer = footerAt >= 0 ? text.slice(footerAt + 2) : "";
  const omit = /^([\s\S]*)\n\.\.\. \[已省略 (\d+) 字符\] \.\.\.\n([\s\S]*)$/.exec(body);
  if (!omit) return { visible: body.length, omitted: 0, footer, head: body, tail: "" };
  return { visible: omit[1].length + omit[3].length, omitted: Number(omit[2]), footer, head: omit[1], tail: omit[3] };
}

it("2,750 Token 窗口下 1,498 字符结果保留路径与回读说明，写入失败时给出失败提示", async () => {
  const { runtime, faux, kbId } = await setup([{ id: "w2750", contextWindow: 2_750, maxTokens: 1_000 }]);
  try {
    // kb_read 返回 `# a.md\n\n` + 1,490 字符 = 1,498 字符。
    const docId = await ingest(runtime, kbId, `头${"内".repeat(1_488)}尾`);
    const conversation = await newConversation(runtime, kbId, "w2750");
    const ok = await runCalls(conversation, faux, [
      { name: "kb_read", arguments: { doc_id: docId, max_chars: 1_490 } },
    ]);
    const okText = messageText(toolResults(ok.requests.at(-1)!)[0]);
    expect(okText.length).toBeGreaterThan(0);
    expect(okText).toContain("原文共 1498 字符");
    expect(okText).toContain("res_");
    expect(okText).toContain("read_tool_result(path=");
    expect(okText).toContain("头");
    expect(okText).toContain("尾");
    const parsedOk = parsePreview(okText);
    expect(parsedOk.footer).toContain("[工具结果已卸载]");
    // 省略量按原文总长减去可见首尾计算。
    expect(parsedOk.omitted).toBe(Math.max(0, 1_498 - parsedOk.visible));

    runtime.toolResults.simulate.failWrite = true;
    const conversation2 = await newConversation(runtime, kbId, "w2750");
    const failed = await runCalls(conversation2, faux, [
      { name: "kb_read", arguments: { doc_id: docId, max_chars: 1_490 } },
    ]);
    runtime.toolResults.simulate.failWrite = false;
    const failedText = messageText(toolResults(failed.requests.at(-1)!)[0]);
    expect(failedText.length).toBeGreaterThan(0);
    expect(failedText).toContain("[工具结果未能保存]");
    expect(failedText).not.toContain("read_tool_result(path=");
    expect(failedText).not.toContain("res_");
    expect(failedText).toContain("原文共 1498 字符");
  } finally {
    await runtime.close();
  }
});

it("2,048 Token 窗口下短结果不再变成空结果：能容纳则保留说明，放不下则按暂停流程处理", async () => {
  const { runtime, faux, kbId } = await setup([{ id: "w2048", contextWindow: 2_048, maxTokens: 512 }]);
  try {
    const docId = await ingest(runtime, kbId, `头${"内".repeat(1_458)}尾`);
    const conversation = await newConversation(runtime, kbId, "w2048");
    const ok = await runCalls(conversation, faux, [
      { name: "kb_read", arguments: { doc_id: docId, max_chars: 1_460 } },
    ]);
    const sentTexts = ok.requests.slice(1).flatMap((messages) => toolResults(messages).map(messageText));
    for (const text of sentTexts) expect(text.length).toBeGreaterThan(0);
    if (ok.status === "done") {
      expect(sentTexts.at(-1)).toMatch(/res_|read_tool_result|原文共 1468 字符/);
    } else {
      expect(ok.status).toBe("unanswered");
    }

    runtime.toolResults.simulate.failWrite = true;
    const conversation2 = await newConversation(runtime, kbId, "w2048");
    const failed = await runCalls(conversation2, faux, [
      { name: "kb_read", arguments: { doc_id: docId, max_chars: 1_460 } },
    ]);
    runtime.toolResults.simulate.failWrite = false;
    for (const messages of failed.requests.slice(1)) {
      for (const text of toolResults(messages).map(messageText)) expect(text.length).toBeGreaterThan(0);
    }
    if (failed.status === "done") {
      const last = toolResults(failed.requests.at(-1)!)[0];
      expect(messageText(last)).toContain("[工具结果未能保存]");
    } else {
      expect(failed.status).toBe("unanswered");
    }
  } finally {
    await runtime.close();
  }
});

it("8,000 Token 窗口七条并行预览二次缩短后，省略量仍与原文总长和可见首尾一致", async () => {
  const { runtime, faux, kbId } = await setup([{ id: "small", contextWindow: 8_000, maxTokens: 1_000 }]);
  try {
    const calls: Array<{ name: string; arguments: any }> = [];
    for (let i = 0; i < 7; i++) {
      const docId = await ingest(runtime, kbId, `P${"p".repeat(9_200 - 2)}`, `p${i}.md`);
      calls.push({ name: "kb_read", arguments: { doc_id: docId, max_chars: 9_200 - `# p${i}.md\n\n`.length } });
    }
    const conversation = await newConversation(runtime, kbId, "small");
    const { requests, status } = await runCalls(conversation, faux, calls);
    expect(status).toBe("done");
    const results = toolResults(requests.at(-1)!);
    expect(results).toHaveLength(7);
    for (const message of results) {
      const text = messageText(message);
      expect(text.length).toBeGreaterThan(0);
      expect(text).toContain("[工具结果已卸载]");
      const parsed = parsePreview(text);
      // 每条原文固定 9,208 字符（`# pN.md\n\n` + 9,200 内容）。
      expect(parsed.omitted).toBe(Math.max(0, 9_200 - parsed.visible));
      expect(parsed.omitted).toBeGreaterThan(0);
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
