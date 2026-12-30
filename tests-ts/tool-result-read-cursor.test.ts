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

// 第二次复验回归（工单 04）：同会话并行行内回读时每页正文非空、位置严格前进、续读不重复。
// 唯一接缝：公开会话运行时 + 模拟模型捕获的真实请求。

interface Setup {
  runtime: MemoriaAgentRuntime;
  faux: FauxProviderHandle;
  kbId: string;
}

async function setup(): Promise<Setup> {
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "small", contextWindow: 8_000, maxTokens: 1_000 }],
  });
  const runtime = await MemoriaAgentRuntime.create({
    dbPath: ":memory:",
    customProviders: [faux.provider],
    toolResultDir: mkdtempSync(join(tmpdir(), "memoria-cursor-")),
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

function pageBody(text: string): string {
  const at = text.lastIndexOf("\n\n[read_tool_result]");
  return at >= 0 ? text.slice(0, at) : text;
}

function pageFooter(text: string): string {
  const at = text.lastIndexOf("[read_tool_result]");
  return at >= 0 ? text.slice(at) : "";
}

async function runRound(
  conversation: Conversation,
  faux: FauxProviderHandle,
  calls: Array<{ name: string; arguments: any }>,
): Promise<{ request: any[]; status: string }> {
  let captured: any[] = [];
  let first = true;
  const respond: FauxResponseFactory = ({ messages }) => {
    if (first) {
      first = false;
      return fauxAssistantMessage(
        calls.map((call) => fauxToolCall(call.name, call.arguments)),
        { stopReason: "toolUse" },
      );
    }
    captured = messages as any[];
    return fauxAssistantMessage("已处理");
  };
  faux.setResponses(Array.from({ length: 12 }, () => respond));
  const task = await conversation.submit({ type: "input", content: "回读日志" }, ctx);
  const settled = await task.wait(ctx);
  return { request: captured, status: settled.status };
}

it("8,000 窗口同会话并行行内回读：每页正文非空、游标等于起始加返回长度、按两种游标续读不重复", async () => {
  const { runtime, faux, kbId } = await setup();
  try {
    const content = `行首${"甲".repeat(150_000 - 4)}行尾`;
    const doc = await runtime.pipeline.ingest({
      kbId,
      filename: "a.md",
      contentBuffer: Buffer.from(content),
    });
    const { conversation } = await runtime.createConversation({
      modelProvider: "faux",
      modelId: "small",
      scope: { kbIds: [kbId] },
    });
    // 先 kb_read 取出 150,000 字符（结果文件第 3 行是超长单行）。
    const prepare = await runRound(conversation, faux, [
      { name: "kb_read", arguments: { doc_id: doc.doc_id, max_chars: 150_000 } },
    ]);
    const preview = messageText(toolResults(prepare.request)[0]);
    const path = /res_[a-z0-9]+\.txt/.exec(preview)?.[0]!;
    expect(path).toBeTruthy();

    // 并行三次按不同 char_offset 回读第 3 行。
    const offsets = [12_000, 33_000, 61_000];
    const round1 = await runRound(
      conversation,
      faux,
      offsets.map((char_offset) => ({
        name: "read_tool_result",
        arguments: { path, offset: 3, char_offset },
      })),
    );
    expect(round1.status).toBe("done");
    const readPages = (request: any[]) =>
      toolResults(request).filter((message) => message.toolName === "read_tool_result");
    const pages1 = readPages(round1.request);
    const cursors: number[] = [];
    offsets.forEach((start, index) => {
      const message = pages1.find((item) => Number((item.details ?? {}).start_char_offset) === start);
      expect(message, `第 ${index + 1} 页存在`).toBeTruthy();
      const text = messageText(message);
      const body = pageBody(text);
      const footer = pageFooter(text);
      const details = message.details ?? {};
      // 整轮可容纳时应保留有意义的正文，而不是缩到 1 个字符或空页。
      expect(body.length, `第 ${index + 1} 页正文非空`).toBeGreaterThan(1_000);
      // 正文恰好是从起始偏移开始的前一段原文，没有丢失或重复。
      expect(body).toBe(content.slice(start, start + body.length));
      expect(Number(details.page_chars)).toBe(body.length);
      // 游标等于起始位置加实际返回长度，脚注与结构化游标一致，且严格前进。
      const expectedNext = start + body.length;
      expect(expectedNext).toBeGreaterThan(start);
      expect(Number(details.next_char_offset)).toBe(expectedNext);
      expect(footer).toContain(`char_offset=${expectedNext}`);
      expect(Number(details.next_offset)).toBe(3);
      cursors.push(expectedNext);
    });

    // 以 0 起读的三页同样有正文且位置前进。
    const roundZero = await runRound(
      conversation,
      faux,
      [0, 0, 0].map(() => ({ name: "read_tool_result", arguments: { path, offset: 3, char_offset: 0 } })),
    );
    const zeroPages = readPages(roundZero.request).filter(
      (message) => Number((message.details ?? {}).start_char_offset) === 0,
    );
    expect(zeroPages.length).toBeGreaterThanOrEqual(3);
    for (const message of zeroPages) {
      const body = pageBody(messageText(message));
      expect(body.length).toBeGreaterThan(0);
      expect(body).toBe(content.slice(0, body.length));
      expect(Number((message.details ?? {}).next_char_offset)).toBe(body.length);
    }

    // 按返回游标续读：第一页用脚注位置，第三页用结构化位置，新页从该位置开始、不重复。
    const footerCursor = Number(/char_offset=(\d+)/.exec(pageFooter(messageText(pages1[0])))?.[1]);
    const structuredCursor = Number((pages1[2].details ?? {}).next_char_offset);
    expect(footerCursor).toBe(cursors[0]);
    expect(structuredCursor).toBe(cursors[2]);
    const round2 = await runRound(conversation, faux, [
      { name: "read_tool_result", arguments: { path, offset: 3, char_offset: footerCursor } },
      { name: "read_tool_result", arguments: { path, offset: 3, char_offset: structuredCursor } },
    ]);
    expect(round2.status).toBe("done");
    const pages2 = readPages(round2.request);
    const afterFooter = pages2.find(
      (message) => Number((message.details ?? {}).start_char_offset) === footerCursor,
    );
    const afterStructured = pages2.find(
      (message) => Number((message.details ?? {}).start_char_offset) === structuredCursor,
    );
    expect(afterFooter).toBeTruthy();
    expect(afterStructured).toBeTruthy();
    const bodyAfterFooter = pageBody(messageText(afterFooter));
    const bodyAfterStructured = pageBody(messageText(afterStructured));
    expect(bodyAfterFooter.length).toBeGreaterThan(0);
    expect(bodyAfterStructured.length).toBeGreaterThan(0);
    expect(bodyAfterFooter).toBe(content.slice(footerCursor, footerCursor + bodyAfterFooter.length));
    expect(bodyAfterStructured).toBe(
      content.slice(structuredCursor, structuredCursor + bodyAfterStructured.length),
    );
    expect(Number((afterFooter.details ?? {}).next_char_offset)).toBe(footerCursor + bodyAfterFooter.length);
    expect(Number((afterStructured.details ?? {}).next_char_offset)).toBe(
      structuredCursor + bodyAfterStructured.length,
    );
  } finally {
    await runtime.close();
  }
});
