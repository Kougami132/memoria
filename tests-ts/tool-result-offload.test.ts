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
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoriaAgentRuntime } from "../src/agent/runtime.ts";
import { computeBudget } from "../src/agent/tool-results.ts";
import { reserveTokensFor } from "../src/agent/compaction.ts";

// 工单 01：普通工具单条超限落盘与本会话回读。
// 唯一接缝：公开会话运行时 + fauxProvider 捕获模型真正收到的请求，断言只看外部行为。

interface Setup {
  runtime: MemoriaAgentRuntime;
  faux: FauxProviderHandle;
  kbId: string;
}

async function setup(): Promise<Setup> {
  const faux = fauxProvider({
    provider: "faux",
    models: [
      { id: "wide", contextWindow: 128_000, maxTokens: 16_000 },
      { id: "tight", contextWindow: 128_000, maxTokens: 32_000 },
      { id: "huge", contextWindow: 256_000, maxTokens: 32_000 },
      { id: "small", contextWindow: 8_000, maxTokens: 1_000 },
    ],
  });
  const runtime = await MemoriaAgentRuntime.create({
    dbPath: ":memory:",
    customProviders: [faux.provider],
    toolResultDir: mkdtempSync(join(tmpdir(), "memoria-offload-")),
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

function toolResultText(messages: readonly any[]): string {
  return messages
    .filter((message) => message?.role === "toolResult")
    .map((message) => messageText(message))
    .join("\n");
}

async function ingest(runtime: MemoriaAgentRuntime, kbId: string, content: string, filename = "d.md") {
  const doc = await runtime.pipeline.ingest({
    kbId,
    filename,
    contentBuffer: Buffer.from(content),
  });
  return doc.doc_id;
}

async function newConversation(
  runtime: MemoriaAgentRuntime,
  options: { modelId?: string; kbId?: string; webSearch?: boolean } = {},
): Promise<Conversation> {
  const { conversation } = await runtime.createConversation({
    modelProvider: "faux",
    modelId: options.modelId ?? "huge",
    scope: { kbIds: options.kbId ? [options.kbId] : [], webSearch: options.webSearch === true },
  });
  return conversation;
}

/** 在同一会话里跑一轮工具调用，返回模型实际收到的下一轮请求。 */
async function runToolRound(
  conversation: Conversation,
  faux: FauxProviderHandle,
  toolCall: { name: string; arguments: any },
  user = "开始",
): Promise<readonly any[]> {
  let captured: readonly any[] | undefined;
  let first = true;
  const respond: FauxResponseFactory = ({ messages }) => {
    if (first) {
      first = false;
      return fauxAssistantMessage(fauxToolCall(toolCall.name, toolCall.arguments), {
        stopReason: "toolUse",
      });
    }
    // 并行/后台任务也可能调用模型，只捕获带工具结果的那次请求。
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

function durableIdOf(runtime: MemoriaAgentRuntime, conversation: Conversation): string {
  return String(runtime.db.getConversation(String(conversation.id))!.durableId);
}

function markedText(length: number): string {
  const head = "开头标记HEAD";
  const tail = "结尾标记TAIL";
  return `${head}${"a".repeat(length - head.length - tail.length)}${tail}`;
}

/** kb_read 正文为 `# <filename>\n\n` + content.slice(0, max_chars)。 */
function kbReadArgsFor(totalChars: number, docId: string, filename = "d.md") {
  const header = `# ${filename}\n\n`;
  return { doc_id: docId, max_chars: totalChars - header.length };
}

it("额度充足时 99,999 与 100,000 字符保持完整，100,001 字符卸载并给出首尾预览与读取示例", async () => {
  const { runtime, faux, kbId } = await setup();
  try {
    for (const total of [99_999, 100_000]) {
      const docId = await ingest(runtime, kbId, markedText(total - 8));
      const conversation = await newConversation(runtime, { kbId });
      const request = await runToolRound(conversation, faux, {
        name: "kb_read",
        arguments: kbReadArgsFor(total, docId),
      });
      const text = toolResultText(request);
      expect(text).toContain("开头标记HEAD");
      expect(text).toContain("结尾标记TAIL");
      expect(text).not.toContain("[工具结果已卸载]");
      expect(runtime.toolResults.listRefs(durableIdOf(runtime, conversation))).toHaveLength(0);
    }

    const total = 100_001;
    const docId = await ingest(runtime, kbId, markedText(total - 8));
    const conversation = await newConversation(runtime, { kbId });
    const request = await runToolRound(conversation, faux, {
      name: "kb_read",
      arguments: kbReadArgsFor(total, docId),
    });
    const text = toolResultText(request);
    expect(text).toContain("开头标记HEAD");
    expect(text).toContain("结尾标记TAIL");
    expect(text).toContain("[工具结果已卸载]");
    expect(text).toContain("原文共 100001 字符");
    expect(text).toContain("[已省略 ");
    expect(text).toContain("read_tool_result(path=");
    expect(text.length).toBeLessThan(4_000);
    const refs = runtime.toolResults.listRefs(durableIdOf(runtime, conversation));
    expect(refs).toHaveLength(1);
    expect(refs[0].chars).toBe(total);
    expect(text).toContain(refs[0].path);
    expect(runtime.toolResults.fileSize(refs[0].path)).toBeGreaterThan(total);
  } finally {
    await runtime.close();
  }
});

it("预算内的 20,000 个常见汉字与超过 2,000 行的文本完整进入模型", async () => {
  const { runtime, faux, kbId } = await setup();
  try {
    const chinese = "汉".repeat(20_000);
    const docId = await ingest(runtime, kbId, chinese);
    const conversation = await newConversation(runtime, { kbId, modelId: "wide" });
    const request = await runToolRound(conversation, faux, {
      name: "kb_read",
      arguments: kbReadArgsFor(20_008, docId),
    });
    const text = toolResultText(request);
    expect(text).toContain("汉".repeat(20_000));
    expect(text).not.toContain("[工具结果已卸载]");

    const lines = Array.from({ length: 3_000 }, (_, index) => `line-${index}-标记`).join("\n");
    const multi = await ingest(runtime, kbId, lines, "lines.md");
    const lineConversation = await newConversation(runtime, { kbId, modelId: "wide" });
    const lineRequest = await runToolRound(lineConversation, faux, {
      name: "kb_read",
      arguments: { doc_id: multi, max_chars: lines.length + 4 },
    });
    const lineText = toolResultText(lineRequest);
    expect(lineText).toContain("line-2999-标记");
    expect(lineText).not.toContain("<harness>");
  } finally {
    await runtime.close();
  }
});

it("单条预算同时检查字符、窗口 15% 的 Token 上限与扣除占用和预留后的余量", async () => {
  // 规格算例：128,000 窗口、已用 88,320、预留 19,200 → 单条 19,200、整轮 20,480。
  const model = { contextWindow: 128_000, maxTokens: 16_000 };
  expect(reserveTokensFor(model)).toBe(19_200);
  const spec = computeBudget(model, 88_320);
  expect(spec.available).toBe(20_480);
  expect(spec.singleTokens).toBe(19_200);
  expect(spec.roundTokens).toBe(20_480);

  const { runtime, faux, kbId } = await setup();
  try {
    // 字符未超限但 Token 超限：70,000 字符 ≈ 20,000 Token > 19,200。
    const over = await ingest(runtime, kbId, "b".repeat(70_000), "over.md");
    const overConversation = await newConversation(runtime, { kbId, modelId: "wide" });
    const overRequest = await runToolRound(overConversation, faux, {
      name: "kb_read",
      arguments: { doc_id: over, max_chars: 70_000 },
    });
    expect(toolResultText(overRequest)).toContain("[工具结果已卸载]");

    // 恰好 19,200 Token（67,200 字符）仍在单条预算内。
    const exact = await ingest(runtime, kbId, "c".repeat(67_200), "exact.md");
    const exactConversation = await newConversation(runtime, { kbId, modelId: "wide" });
    const exactRequest = await runToolRound(exactConversation, faux, {
      name: "kb_read",
      arguments: kbReadArgsFor(67_200, exact, "exact.md"),
    });
    expect(toolResultText(exactRequest)).not.toContain("[工具结果已卸载]");
  } finally {
    await runtime.close();
  }
});

it("余量不足时按扣除占用与预留后的剩余空间收紧单条结果", async () => {
  const { runtime, faux, kbId } = await setup();
  try {
    // 128,000 窗口、预留 19,200：用长输入把占用推到 94,000 左右，剩余空间约 14,800 Token，
    // 小于窗口 15%（19,200）。40,000 字符（11,429 Token）仍放得下，60,000 字符必须卸载。
    const longUser = "x".repeat(185_000);
    const fitsDoc = await ingest(runtime, kbId, "d".repeat(40_000), "fits.md");
    const fitsConversation = await newConversation(runtime, { kbId, modelId: "wide" });
    const fitsRequest = await runToolRound(
      fitsConversation,
      faux,
      { name: "kb_read", arguments: kbReadArgsFor(40_000, fitsDoc, "fits.md") },
      longUser,
    );
    expect(toolResultText(fitsRequest)).not.toContain("[工具结果已卸载]");

    const overDoc = await ingest(runtime, kbId, "d".repeat(60_000), "over.md");
    const overConversation = await newConversation(runtime, { kbId, modelId: "wide" });
    const overRequest = await runToolRound(
      overConversation,
      faux,
      { name: "kb_read", arguments: kbReadArgsFor(60_000, overDoc, "over.md") },
      longUser,
    );
    const text = toolResultText(overRequest);
    expect(text).toContain("[工具结果已卸载]");
    expect(text).not.toContain("d".repeat(40_000));
  } finally {
    await runtime.close();
  }
});

it("写入失败与引用登记失败时只给受限安全预览，不出现路径与读取指令", async () => {
  const { runtime, faux, kbId } = await setup();
  try {
    const docId = await ingest(runtime, kbId, markedText(120_000 - 8), "fail.md");
    const before = readdirSync(runtime.toolResults.resultDir).length;

    runtime.toolResults.simulate.failWrite = true;
    const writeConversation = await newConversation(runtime, { kbId });
    const writeFail = await runToolRound(writeConversation, faux, {
      name: "kb_read",
      arguments: { doc_id: docId, max_chars: 120_000 },
    });
    const writeText = toolResultText(writeFail);
    expect(writeText).toContain("[工具结果未能保存]");
    expect(writeText).toContain("开头标记HEAD");
    expect(writeText).toContain("结尾标记TAIL");
    expect(writeText).not.toContain("read_tool_result");
    expect(writeText).not.toContain("res_");
    expect(writeText.length).toBeLessThan(3_000);
    runtime.toolResults.simulate.failWrite = false;

    runtime.toolResults.simulate.failRegister = true;
    const registerConversation = await newConversation(runtime, { kbId });
    const registerFail = await runToolRound(registerConversation, faux, {
      name: "kb_read",
      arguments: { doc_id: docId, max_chars: 120_000 },
    });
    const registerText = toolResultText(registerFail);
    expect(registerText).toContain("[工具结果未能保存]");
    expect(registerText).not.toContain("read_tool_result");
    runtime.toolResults.simulate.failRegister = false;

    expect(readdirSync(runtime.toolResults.resultDir).length).toBe(before);
    // 原调用标识与执行状态保留。
    const toolMessage = writeFail.find((message: any) => message.role === "toolResult") as any;
    expect(toolMessage.toolName).toBe("kb_read");
    expect(toolMessage.isError).toBe(false);
  } finally {
    await runtime.close();
  }
});

it("read_tool_result 按行取回中间标记并返回继续读取的位置，读取本身不再生成结果文件", async () => {
  const { runtime, faux, kbId } = await setup();
  try {
    const middle = "中间关键标记MIDDLE";
    const content = `${"a".repeat(110_000)}${middle}${"b".repeat(10_000)}`;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(`<html><body>${content}</body></html>`, {
        status: 200,
        headers: { "Content-Type": "text/html" },
      })) as any;
    let preview = "";
    try {
      const conversation = await newConversation(runtime, { kbId, modelId: "wide", webSearch: true });
      const request = await runToolRound(conversation, faux, {
        name: "web_fetch",
        arguments: { url: "https://example.test/long", max_chars: content.length },
      });
      preview = toolResultText(request);
      expect(preview).not.toContain(middle);
      const path = /res_[a-z0-9]+\.txt/.exec(preview)?.[0]!;
      expect(path).toBeTruthy();

      const pages: string[] = [];
      const respond: FauxResponseFactory = ({ messages }) => {
        const last = [...messages].reverse().find((message: any) => message?.role === "toolResult");
        const text = last ? messageText(last) : "";
        if (String((last as any)?.toolName) === "read_tool_result") pages.push(text);
        if (text.includes(middle)) return fauxAssistantMessage("找到中间标记");
        const offset = Number(/offset=(\d+)/.exec(text)?.[1] ?? 1);
        const charOffset = Number(/char_offset=(\d+)/.exec(text)?.[1] ?? 0);
        return fauxAssistantMessage(
          fauxToolCall("read_tool_result", { path, offset, char_offset: charOffset }),
          { stopReason: "toolUse" },
        );
      };
      faux.setResponses(Array.from({ length: 20 }, () => respond));
      const submission = await conversation.submit({ type: "input", content: "回读中间标记" }, ctx);
      await submission.wait(ctx);

      expect(pages.length).toBeGreaterThanOrEqual(2);
      expect(pages.at(-1)).toContain(middle);
      for (const page of pages) {
        expect(page).toContain("[read_tool_result]");
        expect(page).not.toContain("sed -n");
      }
      // 按每页返回的位置拼回原文：无丢字、无重复、无乱码。
      const rebuilt = pages.map((page) => page.split("\n\n[read_tool_result]")[0]).join("");
      expect(rebuilt).toBe(content);
      // 读取页永远不会生成新的卸载文件。
      expect(runtime.toolResults.listRefs(durableIdOf(runtime, conversation))).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  } finally {
    await runtime.close();
  }
});

it("其他会话、父子会话交叉与未授权服务器文件都读不到内容，只暴露受限读取", async () => {
  const { runtime, faux, kbId } = await setup();
  try {
    const docId = await ingest(runtime, kbId, "secret-".repeat(20_000), "secret.md");
    const owner = await newConversation(runtime, { kbId });
    const request = await runToolRound(owner, faux, {
      name: "kb_read",
      arguments: { doc_id: docId, max_chars: 140_000 },
    });
    expect(toolResultText(request)).toContain("[工具结果已卸载]");
    const ref = runtime.toolResults.listRefs(durableIdOf(runtime, owner))[0];
    expect(ref).toBeTruthy();

    // 另一个会话：不能读取本会话的结果文件。
    const other = await newConversation(runtime, { kbId });
    const otherRequest = await runToolRound(other, faux, {
      name: "read_tool_result",
      arguments: { path: ref.path, offset: 1 },
    });
    expect(toolResultText(otherRequest)).toContain("无法回读");
    expect(toolResultText(otherRequest)).not.toContain("secret-secret-");

    // 未授权的服务器文件（如数据库自身）同样拒绝。
    const serverRequest = await runToolRound(other, faux, {
      name: "read_tool_result",
      arguments: { path: runtime.db.dbPath === ":memory:" ? "/etc/hosts" : runtime.db.dbPath, offset: 1 },
    });
    expect(toolResultText(serverRequest)).toContain("无法回读");

    // 只暴露受限读取：主会话的工具清单里没有通用写入、编辑或命令执行。
    const agent = await other.agent(ctx);
    const names = agent.tools.map((tool: any) => tool.name);
    expect(names).toContain("read_tool_result");
    expect(names).not.toContain("write");
    expect(names).not.toContain("edit");
    expect(names).not.toContain("bash");
    expect(names).not.toContain("read");
  } finally {
    await runtime.close();
  }
});

it("kb_read 与 web_fetch 保留默认 4,000、6,000 字符及显式长度语义", async () => {
  const { runtime, faux, kbId } = await setup();
  try {
    const content = `前标记START${"z".repeat(20_000)}后标记END`;
    const docId = await ingest(runtime, kbId, content, "limits.md");

    const defaultConversation = await newConversation(runtime, { kbId, modelId: "wide" });
    const defaultRead = await runToolRound(defaultConversation, faux, {
      name: "kb_read",
      arguments: { doc_id: docId },
    });
    const defaultText = toolResultText(defaultRead);
    expect(defaultText).toContain("前标记START");
    expect(defaultText).not.toContain("后标记END");
    expect(defaultText.length).toBe(4_000 + "# limits.md\n\n".length);

    const explicitConversation = await newConversation(runtime, { kbId, modelId: "wide" });
    const explicitRead = await runToolRound(explicitConversation, faux, {
      name: "kb_read",
      arguments: { doc_id: docId, max_chars: 12_000 },
    });
    const explicitText = toolResultText(explicitRead);
    expect(explicitText).not.toContain("后标记END");
    expect(explicitText.length).toBe(12_000 + "# limits.md\n\n".length);

    const originalFetch = globalThis.fetch;
    const pageBody = `网页前标记WEBSTART${"y".repeat(30_000)}网页后标记WEBEND`;
    globalThis.fetch = (async () =>
      new Response(`<html><body><p>${pageBody}</p></body></html>`, {
        status: 200,
        headers: { "Content-Type": "text/html" },
      })) as any;
    try {
      const webConversation = await newConversation(runtime, { kbId, modelId: "wide", webSearch: true });
      const fetched = await runToolRound(webConversation, faux, {
        name: "web_fetch",
        arguments: { url: "https://example.test/page" },
      });
      const fetchedText = toolResultText(fetched);
      expect(fetchedText).toContain("网页前标记WEBSTART");
      expect(fetchedText).not.toContain("网页后标记WEBEND");
      expect(fetchedText.length).toBe(6_000);
    } finally {
      globalThis.fetch = originalFetch;
    }
  } finally {
    await runtime.close();
  }
});
