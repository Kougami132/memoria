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
import { estimateToolMessageTokens } from "../src/agent/tool-results.ts";

// 工单 04：超长单行续读与并行回读限额。
// 唯一接缝：公开会话运行时 + 模拟 SSH 输出边界与模拟模型。

interface Setup {
  runtime: MemoriaAgentRuntime;
  faux: FauxProviderHandle;
  hostId: string;
  setOutput: (next: string) => void;
}

async function setup(models?: Array<{ id: string; contextWindow: number; maxTokens?: number }>): Promise<Setup> {
  const faux = fauxProvider({
    provider: "faux",
    models: models ?? [
      { id: "huge", contextWindow: 256_000, maxTokens: 32_000 },
      { id: "wide", contextWindow: 128_000, maxTokens: 16_000 },
      { id: "small", contextWindow: 8_000, maxTokens: 1_000 },
    ],
  });
  let output = "ok";
  const runtime = await MemoriaAgentRuntime.create({
    dbPath: ":memory:",
    customProviders: [faux.provider],
    toolResultDir: mkdtempSync(join(tmpdir(), "memoria-read-")),
    hostRunner: async () => ({ exitCode: 0, stdout: output, stderr: "" }),
  });
  const host = runtime.hostManager.createHost({
    name: "prod-r",
    host: "10.1.2.3",
    username: "root",
    auth_type: "password",
    credential: "secret",
    security_profile: "autonomous",
  });
  return { runtime, faux, hostId: host.id, setOutput: (next) => (output = next) };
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

function lastResultText(messages: readonly any[]): string {
  const results = toolResults(messages);
  return messageText(results.at(-1));
}

async function newConversation(
  runtime: MemoriaAgentRuntime,
  hostId: string,
  modelId: string,
): Promise<Conversation> {
  const { conversation } = await runtime.createConversation({
    modelProvider: "faux",
    modelId,
    scope: { hostIds: [hostId] },
  });
  return conversation;
}

async function runCalls(
  conversation: Conversation,
  faux: FauxProviderHandle,
  calls: Array<{ name: string; arguments: any }>,
  user = "排查",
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
  faux.setResponses(Array.from({ length: 16 }, () => respond));
  const task = await conversation.submit({ type: "input", content: user }, ctx);
  const settled = await task.wait(ctx);
  expect(settled.status).toBe("done");
  return captured ?? [];
}

/** 从回读页脚注解析下一次续读位置。 */
function nextPosition(text: string): { offset: number; charOffset: number; done: boolean } {
  const footer = text.split("[read_tool_result]").at(-1) ?? "";
  if (footer.includes("已读完")) return { offset: 0, charOffset: 0, done: true };
  return {
    offset: Number(/offset=(\d+)/.exec(footer)?.[1] ?? 1),
    charOffset: Number(/char_offset=(\d+)/.exec(footer)?.[1] ?? 0),
    done: false,
  };
}

/** 用同一个授权路径连续回读，直到读完；返回每一页正文。 */
async function readAllPages(
  runtime: MemoriaAgentRuntime,
  faux: FauxProviderHandle,
  conversation: Conversation,
  path: string,
  firstCall: { offset?: number; limit?: number; char_offset?: number } = {},
): Promise<{ pages: string[]; raw: string[] }> {
  const pages: string[] = [];
  let next = { offset: firstCall.offset ?? 1, charOffset: firstCall.char_offset ?? 0, done: false };
  let first = true;
  let limit = firstCall.limit;
  const respond: FauxResponseFactory = ({ messages }) => {
    const last = [...messages].reverse().find((message: any) => message?.role === "toolResult");
    const text = last ? messageText(last) : "";
    if (last && String((last as any).toolName) === "read_tool_result") {
      pages.push(text);
      const parsed = nextPosition(text);
      next = parsed;
      limit = undefined;
      if (parsed.done) return fauxAssistantMessage("已读完");
    }
    return fauxAssistantMessage(
      fauxToolCall("read_tool_result", {
        path,
        offset: next.offset,
        ...(limit === undefined ? {} : { limit }),
        ...(next.charOffset > 0 ? { char_offset: next.charOffset } : {}),
      }),
      { stopReason: "toolUse" },
    );
  };
  faux.setResponses(Array.from({ length: 60 }, () => respond));
  const submission = await conversation.submit({ type: "input", content: "回读结果" }, ctx);
  await submission.wait(ctx);
  return {
    pages,
    raw: pages.map((page) => page.split("\n\n[read_tool_result]")[0]),
  };
}

it("按行读取遵守 limit，负偏移从末尾倒数，最后一页明确标记已读完", async () => {
  const { runtime, faux, hostId, setOutput } = await setup();
  try {
    const lines = Array.from({ length: 1_200 }, (_, index) => `日志行-${index}`).join("\n");
    setOutput(lines);
    const conversation = await newConversation(runtime, hostId, "huge");
    const request = await runCalls(conversation, faux, [
      { name: "host_exec", arguments: { host_id: hostId, command: "cat app.log" } },
    ]);
    const preview = messageText(toolResults(request)[0]);
    const path = /res_[a-z0-9]+\.txt/.exec(preview)?.[0]!;

    // 正向分页：limit 2 只返回 2 行，next_offset 指向第 3 行。
    const firstPage = await readAllPages(runtime, faux, conversation, path, { offset: 1, limit: 2 });
    const body = firstPage.raw[0];
    expect(body.split("\n")).toEqual(["日志行-0", "日志行-1"]);
    expect(firstPage.pages[0]).toContain("offset=3");

    // 负偏移：从末尾倒数 2 行，最后一页标记已读完。
    const tail = await readAllPages(runtime, faux, conversation, path, { offset: -2, limit: 5 });
    const tailBody = tail.raw[0];
    expect(tailBody).toContain("日志行-1199");
    expect(tailBody).toContain("日志行-1198");
    expect(tail.pages.at(-1)).toContain("已读完");

    // 非法参数与失效路径给出可理解的安全提示。
    const invalidOffset = await runCalls(conversation, faux, [
      { name: "read_tool_result", arguments: { path, offset: 0 } },
    ]);
    expect(lastResultText(invalidOffset)).toContain("offset 必须为非零整数");
    const beyond = await runCalls(conversation, faux, [
      { name: "read_tool_result", arguments: { path, offset: 99_999 } },
    ]);
    expect(lastResultText(beyond)).toContain("超出文件行范围");
    const missing = await runCalls(conversation, faux, [
      { name: "read_tool_result", arguments: { path: "/tmp/not-a-result.txt", offset: 1 } },
    ]);
    expect(lastResultText(missing)).toContain("无法回读");
  } finally {
    await runtime.close();
  }
});

it("一行 75,000 个常见汉字按返回位置续读可还原原文，无缺失、重复或乱码", async () => {
  const { runtime, faux, hostId, setOutput } = await setup();
  try {
    const content = `汉字开头${"常".repeat(74_994)}汉字结尾`;
    setOutput(content);
    const conversation = await newConversation(runtime, hostId, "wide");
    const request = await runCalls(conversation, faux, [
      { name: "host_exec", arguments: { host_id: hostId, command: "cat han.log" } },
    ]);
    const preview = messageText(toolResults(request)[0]);
    expect(preview).not.toContain("常".repeat(1_000));
    const path = /res_[a-z0-9]+\.txt/.exec(preview)?.[0]!;
    const before = runtime.toolResults.listRefs(
      String(runtime.db.getConversation(String(conversation.id))!.durableId),
    ).length;

    const { pages, raw } = await readAllPages(runtime, faux, conversation, path);
    expect(pages.length).toBeGreaterThanOrEqual(2);
    expect(raw.join("")).toBe(content);
    for (const page of pages) {
      expect(page).not.toContain("sed -n");
      expect(page).toContain("[read_tool_result]");
    }
    expect(pages.at(-1)).toContain("已读完");
    // 读取页不生成新的结果文件。
    expect(
      runtime.toolResults.listRefs(String(runtime.db.getConversation(String(conversation.id))!.durableId)),
    ).toHaveLength(before);
  } finally {
    await runtime.close();
  }
});

it("含多字节字符的单行 JSON 与超过 2,000 行的文本都能按返回位置续读还原", async () => {
  const { runtime, faux, hostId, setOutput } = await setup();
  try {
    const json = `{"msg":"中文与表情😀混合","payload":"${"数据".repeat(35_000)}"}`;
    setOutput(json);
    const jsonConversation = await newConversation(runtime, hostId, "wide");
    const jsonRequest = await runCalls(jsonConversation, faux, [
      { name: "host_exec", arguments: { host_id: hostId, command: "cat data.json" } },
    ]);
    const jsonPath = /res_[a-z0-9]+\.txt/.exec(messageText(toolResults(jsonRequest)[0]))?.[0]!;
    const jsonPages = await readAllPages(runtime, faux, jsonConversation, jsonPath);
    expect(jsonPages.pages.length).toBeGreaterThanOrEqual(2);
    expect(jsonPages.raw.join("")).toBe(json);
    expect(jsonPages.raw.join("")).not.toContain("\ufffd");

    const manyLines = Array.from({ length: 3_000 }, (_, index) => `行-${index}`).join("\n");
    setOutput(manyLines);
    const lineConversation = await newConversation(runtime, hostId, "wide");
    const lineRequest = await runCalls(lineConversation, faux, [
      { name: "host_exec", arguments: { host_id: hostId, command: "cat many.log" } },
    ]);
    const linePath = /res_[a-z0-9]+\.txt/.exec(messageText(toolResults(lineRequest)[0]))?.[0]!;
    const linePages = await readAllPages(runtime, faux, lineConversation, linePath, { offset: 1, limit: 2_000 });
    expect(linePages.pages.length).toBeGreaterThanOrEqual(2);
    expect(linePages.pages[0]).toContain("offset=2001");
    expect(linePages.raw.join("\n")).toBe(manyLines);
    expect(linePages.pages.at(-1)).toContain("已读完");
  } finally {
    await runtime.close();
  }
});

it("回读页与同轮其他结果合并计算预算，极小窗口下缩短或安全暂停且不生成新文件", async () => {
  const { runtime, faux, hostId, setOutput } = await setup([
    { id: "tiny", contextWindow: 2_048, maxTokens: 512 },
    { id: "wide", contextWindow: 128_000, maxTokens: 16_000 },
  ]);
  try {
    setOutput(`预置内容${"S".repeat(30_000)}`);
    const prepareConversation = await newConversation(runtime, hostId, "wide");
    const prepared = await runCalls(prepareConversation, faux, [
      { name: "host_exec", arguments: { host_id: hostId, command: "cat a.log" } },
    ]);
    const path = /res_[a-z0-9]+\.txt/.exec(messageText(toolResults(prepared)[0]))?.[0]!;

    const conversation = await newConversation(runtime, hostId, "tiny");
    const filesBefore = readdirSync(runtime.toolResults.resultDir).length;
    const request = await runCalls(conversation, faux, [
      { name: "read_tool_result", arguments: { path, offset: 1, limit: 200 } },
      { name: "read_tool_result", arguments: { path, offset: 1, limit: 200 } },
    ]);
    const results = toolResults(request);
    expect(results).toHaveLength(2);
    for (const message of results) {
      expect(messageText(message)).not.toContain("S".repeat(1_500));
    }
    // 极小窗口下两个回读页合计仍受预算约束，且没有生成新的卸载文件。
    const total = results.reduce(
      (sum, message) => sum + estimateToolMessageTokens(message.toolName, messageText(message)),
      0,
    );
    expect(total).toBeLessThanOrEqual(1_024);
    expect(readdirSync(runtime.toolResults.resultDir).length).toBe(filesBefore);
  } finally {
    await runtime.close();
  }
});

it("主、子会话的授权隔离对超长行与倒读同样生效", async () => {
  const { runtime, faux, hostId, setOutput } = await setup();
  try {
    setOutput(`授权内容${"A".repeat(30_000)}尾部`);
    const owner = await newConversation(runtime, hostId, "wide");
    const request = await runCalls(owner, faux, [
      { name: "host_exec", arguments: { host_id: hostId, command: "cat secret.log" } },
    ]);
    const path = /res_[a-z0-9]+\.txt/.exec(messageText(toolResults(request)[0]))?.[0]!;

    const other = await newConversation(runtime, hostId, "wide");
    for (const args of [
      { path, offset: -1 },
      { path, offset: 1, char_offset: 5_000 },
      { path, offset: -1, limit: 1 },
    ]) {
      const denied = await runCalls(other, faux, [{ name: "read_tool_result", arguments: args }]);
      const text = lastResultText(denied);
      expect(text).toContain("无法回读");
      expect(text).not.toContain("授权内容");
    }
  } finally {
    await runtime.close();
  }
});
