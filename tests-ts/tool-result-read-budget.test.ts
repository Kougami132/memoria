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

// 复验回归（工单 04）：回读页同时满足字符与 Token 上限，结构化游标与正文一致。
// 唯一接缝：公开会话运行时 + 模拟主机输出 + 模拟模型捕获的真实请求。

interface Setup {
  runtime: MemoriaAgentRuntime;
  faux: FauxProviderHandle;
  hostId: string;
  setOutput: (next: string) => void;
}

async function setup(models: Array<{ id: string; contextWindow: number; maxTokens: number }>): Promise<Setup> {
  const faux = fauxProvider({ provider: "faux", models });
  let output = "ok";
  const runtime = await MemoriaAgentRuntime.create({
    dbPath: ":memory:",
    customProviders: [faux.provider],
    toolResultDir: mkdtempSync(join(tmpdir(), "memoria-read-budget-")),
    hostRunner: async () => ({ exitCode: 0, stdout: output, stderr: "" }),
  });
  const host = runtime.hostManager.createHost({
    name: "prod-rb",
    host: "10.11.12.13",
    username: "root",
    auth_type: "password",
    credential: "secret",
    security_profile: "autonomous",
  });
  return { runtime, faux, hostId: host.id, setOutput: (next) => (output = next) };
}

/** 线性扫描是否含落单的 UTF-16 代理码元（避免大文本上回溯正则）。 */
function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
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

interface RoundResult {
  requests: any[][];
  status: string;
  detail: string;
}

async function runCalls(
  conversation: Conversation,
  faux: FauxProviderHandle,
  calls: Array<{ name: string; arguments: any }>,
  user = "排查",
): Promise<RoundResult> {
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
  const task = await conversation.submit({ type: "input", content: user }, ctx);
  const settled = await task.wait(ctx);
  return { requests, status: settled.status, detail: String((settled as any).detail ?? "") };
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

/** 连续回读直到读完；返回每页正文、结构化游标与拼回的原文。 */
async function readAll(
  runtime: MemoriaAgentRuntime,
  faux: FauxProviderHandle,
  conversation: Conversation,
  path: string,
  first: { offset?: number; limit?: number; char_offset?: number } = {},
) {
  const bodies: string[] = [];
  const cursors: Array<{ next_offset: number | null; next_char_offset: number }> = [];
  let next = { offset: first.offset ?? 1, charOffset: first.char_offset ?? 0, done: false };
  let limit = first.limit;
  let pending = true;
  const respond: FauxResponseFactory = ({ messages }) => {
    const last = [...messages].reverse().find((message: any) => message?.role === "toolResult");
    const text = last ? messageText(last) : "";
    if (pending && String((last as any)?.toolName) === "read_tool_result") {
      pending = false;
      const splitAt = text.lastIndexOf("\n\n[read_tool_result]");
      bodies.push(splitAt >= 0 ? text.slice(0, splitAt) : text);
      const details = (last as any)?.details ?? {};
      cursors.push({ next_offset: details.next_offset ?? null, next_char_offset: details.next_char_offset ?? 0 });
      // 结构化游标必须与脚注一致。
      const parsed = nextPosition(text);
      expect(parsed.offset || (parsed.done ? 0 : -1)).toBe(
        details.next_offset === null ? 0 : Number(details.next_offset),
      );
      expect(parsed.charOffset).toBe(Number(details.next_char_offset ?? 0));
      if (parsed.done) return fauxAssistantMessage("已读完");
      next = parsed;
      limit = undefined;
      pending = true;
      return fauxAssistantMessage(
        fauxToolCall("read_tool_result", {
          path,
          offset: next.offset,
          ...(next.charOffset > 0 ? { char_offset: next.charOffset } : {}),
        }),
        { stopReason: "toolUse" },
      );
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
  faux.setResponses(Array.from({ length: 80 }, () => respond));
  const task = await conversation.submit({ type: "input", content: "回读" }, ctx);
  await task.wait(ctx);
  return { bodies, cursors, rebuilt: bodies.join("") };
}

it("256,000 窗口下同一会话读超长单行：单页同时受字符与 Token 上限约束，游标与正文一致", async () => {
  const { runtime, faux, hostId, setOutput } = await setup([
    { id: "huge", contextWindow: 256_000, maxTokens: 32_000 },
  ]);
  try {
    const content = `行首${"甲".repeat(150_000 - 4)}行尾`;
    setOutput(content);
    const conversation = await newConversation(runtime, hostId, "huge");
    const prepare = await runCalls(conversation, faux, [
      { name: "host_exec", arguments: { host_id: hostId, command: "cat big.log" } },
    ]);
    const preview = messageText(toolResults(prepare.requests.at(-1)!)[0]);
    const path = /res_[a-z0-9]+\.txt/.exec(preview)?.[0]!;
    const filesBefore = readdirSync(runtime.toolResults.resultDir).length;

    const { bodies, rebuilt } = await readAll(runtime, faux, conversation, path, { offset: 1 });
    expect(bodies.length).toBeGreaterThanOrEqual(2);
    for (const body of bodies) {
      expect(body.length).toBeLessThanOrEqual(100_000);
      expect(body).not.toContain("\ufffd");
    }
    expect(rebuilt).toBe(content);
    expect(readdirSync(runtime.toolResults.resultDir).length).toBe(filesBefore);
  } finally {
    await runtime.close();
  }
});

it("缩短边界落在非 BMP 字符时不拆开代理对，按位置拼回原文无缺失乱码", async () => {
  const { runtime, faux, hostId, setOutput } = await setup([
    { id: "huge", contextWindow: 256_000, maxTokens: 32_000 },
  ]);
  try {
    // 让非 BMP 字符（😀 占 2 个 UTF-16 码元）紧贴 100,000 字符边界。
    const content = `${"a".repeat(99_999)}😀${"b".repeat(49_998)}😀尾`;
    setOutput(content);
    const conversation = await newConversation(runtime, hostId, "huge");
    const prepare = await runCalls(conversation, faux, [
      { name: "host_exec", arguments: { host_id: hostId, command: "cat emoji.log" } },
    ]);
    const path = /res_[a-z0-9]+\.txt/.exec(messageText(toolResults(prepare.requests.at(-1)!)[0]))?.[0]!;
    const { bodies, rebuilt } = await readAll(runtime, faux, conversation, path, { offset: 1 });
    expect(bodies.length).toBeGreaterThanOrEqual(2);
    for (const body of bodies) {
      expect(body.length).toBeLessThanOrEqual(100_000);
      // 不能出现落单的代理码元。
      expect(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(body)).toBe(false);
    }
    expect(rebuilt).toBe(content);
    expect(rebuilt).toContain("😀");
  } finally {
    await runtime.close();
  }
});

it("8,000 窗口同一会话并行三次回读：页面缩短后正文、脚注与结构化游标一致", async () => {
  const { runtime, faux, hostId, setOutput } = await setup([
    { id: "small", contextWindow: 8_000, maxTokens: 1_000 },
  ]);
  try {
    const content = `行首${"乙".repeat(150_000 - 4)}行尾`;
    setOutput(content);
    const conversation = await newConversation(runtime, hostId, "small");
    const prepare = await runCalls(conversation, faux, [
      { name: "host_exec", arguments: { host_id: hostId, command: "cat big.log" } },
    ]);
    const path = /res_[a-z0-9]+\.txt/.exec(messageText(toolResults(prepare.requests.at(-1)!)[0]))?.[0]!;
    const filesBefore = readdirSync(runtime.toolResults.resultDir).length;

    const { requests, status } = await runCalls(conversation, faux, [
      { name: "read_tool_result", arguments: { path, offset: 1 } },
      { name: "read_tool_result", arguments: { path, offset: 1 } },
      { name: "read_tool_result", arguments: { path, offset: 1 } },
    ]);
    const results = toolResults(requests.at(-1)!).filter(
      (message) => message.toolName === "read_tool_result",
    );
    expect(results).toHaveLength(3);
    for (const message of results) {
      const text = messageText(message);
      expect(text.length).toBeGreaterThan(0);
      const details = message.details ?? {};
      const footer = text.split("[read_tool_result]").at(-1) ?? "";
      const footerChar = Number(/char_offset=(\d+)/.exec(footer)?.[1] ?? 0);
      expect(Number(details.next_char_offset ?? 0)).toBe(footerChar);
      expect(Number(details.page_chars ?? 0)).toBe(
        text.lastIndexOf("\n\n[read_tool_result]") >= 0
          ? text.slice(0, text.lastIndexOf("\n\n[read_tool_result]")).length
          : text.length,
      );
    }
    expect(status).toBe("done");
    expect(readdirSync(runtime.toolResults.resultDir).length).toBe(filesBefore);
  } finally {
    await runtime.close();
  }
});

it("1,024 Token 窗口同会话有效路径并行回读与普通工具混合：按规格安全暂停，回读页不生成卸载文件", async () => {
  const { runtime, faux, hostId, setOutput } = await setup([
    { id: "huge", contextWindow: 256_000, maxTokens: 32_000 },
    { id: "tiny", contextWindow: 1_024, maxTokens: 512 },
  ]);
  try {
    setOutput(`预置内容${"丙".repeat(30_000)}结尾`);
    const { conversation, summary } = await runtime.createConversation({
      modelProvider: "faux",
      modelId: "huge",
      scope: { hostIds: [hostId] },
    });
    const durableId = String(runtime.db.getConversation(String(conversation.id))!.durableId);
    const requests: any[][] = [];
    let plan: Array<{ name: string; arguments: any }> | undefined;
    const respond: FauxResponseFactory = ({ messages }) => {
      // pi 的压缩摘要请求以 <conversation> 包裹历史，用短摘要回应。
      if (messageText(messages.at(-1)).includes("<conversation>")) {
        return fauxAssistantMessage("摘要：已排查日志");
      }
      requests.push(messages as any[]);
      if (plan && (messages.at(-1) as any)?.role !== "toolResult") {
        const calls = plan;
        plan = undefined;
        return fauxAssistantMessage(
          calls.map((call) => fauxToolCall(call.name, call.arguments)),
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage("已处理");
    };
    faux.setResponses(Array.from({ length: 40 }, () => respond));

    // 同一会话先建立有效结果路径，再切到 1,024 Token 窗口重新判断容量。
    plan = [{ name: "host_exec", arguments: { host_id: hostId, command: "cat a.log" } }];
    const first = await conversation.submit({ type: "input", content: "排查" }, ctx);
    expect((await first.wait(ctx)).status).toBe("done");
    const ref = runtime.toolResults.listRefs(durableId).find((item) => item.toolName === "host_exec")!;
    expect(ref).toBeTruthy();
    expect(ref.revokedAt).toBeNull();
    await runtime.configureConversation(String(conversation.id), { modelId: "tiny" });

    setOutput("check");
    requests.length = 0;
    const filesBefore = readdirSync(runtime.toolResults.resultDir).length;
    plan = [
      { name: "read_tool_result", arguments: { path: ref.path, offset: 1 } },
      { name: "read_tool_result", arguments: { path: ref.path, offset: 1 } },
      { name: "host_exec", arguments: { host_id: hostId, command: "echo check" } },
    ];
    const round = await conversation.submit({ type: "input", content: "回读" }, ctx);
    const settled = await round.wait(ctx);

    // 1,024 Token 窗口放不下：按暂停流程结束，不发出带回读页的模型请求。
    expect(settled.status).toBe("unanswered");
    expect(String((settled as any).detail ?? "")).toMatch(/工具结果超出当前上下文容量/);
    expect(String((settled as any).detail ?? "")).toMatch(/暂停/);
    const usage = (await runtime.withContextUsage(summary)).contextUsage;
    expect(usage.status).toBe("blocked");
    expect(usage.error ?? "").toMatch(/工具结果超出当前上下文容量/);
    const sentReadPages = requests.filter((messages) =>
      messages.some(
        (message: any) =>
          message?.role === "toolResult" && messageText(message).includes("[read_tool_result]"),
      ),
    );
    expect(sentReadPages).toHaveLength(0);

    // 两次回读确实在本会话授权下执行（不是被拒绝），只是没有交给模型。
    const messages = (await runtime.getConversationMessages(String(conversation.id)))!;
    const readSpans = messages
      .flatMap((message) => message.trace?.spans ?? [])
      .filter((span: any) => span.type === "tool" && span.name === "read_tool_result");
    expect(readSpans).toHaveLength(2);
    for (const span of readSpans) {
      expect(String((span.data as any)?.output ?? "")).not.toContain("无法回读");
      expect((span.data as any)?.details?.path).toBe(ref.path);
    }

    // 回读页永远不会生成新的卸载文件；只有普通工具的结果可能被卸载。
    expect(
      runtime.toolResults.listRefs(durableId).filter((item) => item.toolName === "read_tool_result"),
    ).toHaveLength(0);
    expect(readdirSync(runtime.toolResults.resultDir).length - filesBefore).toBeLessThanOrEqual(1);
  } finally {
    await runtime.close();
  }
});
