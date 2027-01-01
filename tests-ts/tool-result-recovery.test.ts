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

// 复验回归（工单 03）：整轮绑定/提交失败时不得回退到超限原文；极小窗口走 pi 的暂停路径。
// 唯一接缝：公开会话运行时 + 模拟模型捕获的真实请求 + 模拟主机执行计数。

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
    ],
  });
  const runtime = await MemoriaAgentRuntime.create({
    dbPath: ":memory:",
    customProviders: [faux.provider],
    toolResultDir: mkdtempSync(join(tmpdir(), "memoria-recovery-")),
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
  options: { kbId?: string; hostId?: string; modelId?: string } = {},
): Promise<Conversation> {
  const { conversation } = await runtime.createConversation({
    modelProvider: "faux",
    modelId: options.modelId ?? "huge",
    scope: {
      kbIds: options.kbId ? [options.kbId] : [],
      hostIds: options.hostId ? [options.hostId] : [],
    },
  });
  return conversation;
}

interface MultiRoundResult {
  requests: any[][];
  status: string;
}

async function runRounds(
  conversation: Conversation,
  faux: FauxProviderHandle,
  rounds: Array<Array<{ name: string; arguments: any }>>,
  user = "并行执行",
): Promise<MultiRoundResult> {
  const requests: any[][] = [];
  let index = 0;
  const respond: FauxResponseFactory = ({ messages }) => {
    requests.push(messages as any[]);
    const round = rounds[index];
    if (round) {
      index++;
      return fauxAssistantMessage(
        round.map((call) => fauxToolCall(call.name, call.arguments)),
        { stopReason: "toolUse" },
      );
    }
    return fauxAssistantMessage("已处理");
  };
  faux.setResponses(Array.from({ length: 24 }, () => respond));
  const task = await conversation.submit({ type: "input", content: user }, ctx);
  const settled = await task.wait(ctx);
  return { requests, status: settled.status };
}

/** 三条单条合规、整轮超限（60,000 / 90,000 / 80,000 字符）的普通结果。 */
async function threeDocs(runtime: MemoriaAgentRuntime, kbId: string) {
  const sizes: Record<string, number> = { a: 60_000, b: 90_000, c: 80_000 };
  const docs: Record<string, string> = {};
  for (const [key, size] of Object.entries(sizes)) {
    docs[key] = await ingest(runtime, kbId, `${key.toUpperCase()}${"x".repeat(size - 2)}`, `${key}.md`);
  }
  const calls = ["a", "b", "c"].map((key) => ({
    name: "kb_read",
    arguments: { doc_id: docs[key], max_chars: sizes[key] - `# ${key}.md\n\n`.length },
  }));
  return calls;
}

it("整轮引用绑定失败时仍按预算替换，模型不会收到超限原文", async () => {
  const { runtime, faux, kbId } = await setup();
  try {
    const calls = await threeDocs(runtime, kbId);
    const conversation = await newConversation(runtime, { kbId });
    runtime.toolResults.simulate.failBind = true;
    const { requests, status } = await runRounds(conversation, faux, [calls]);
    runtime.toolResults.simulate.failBind = false;
    expect(status).toBe("done");
    const results = toolResults(requests.at(-1)!);
    expect(results).toHaveLength(3);
    const texts = results.map((message) => messageText(message));
    // 90,000 字符那条已被替换为预览/说明，另外两条保持原文。
    expect(texts[1].length).toBeLessThan(10_000);
    expect(texts[1]).toMatch(/工具结果(已卸载|未能保存)/);
    expect(texts[0].length).toBe(60_000);
    expect(texts[2].length).toBe(80_000);
    expect(texts.join("")).not.toContain("B".repeat(50_000));
  } finally {
    await runtime.close();
  }
});

it("替换提交持续失败时请求前复核仍返回安全内容，且不重复执行原操作", async () => {
  const { runtime, faux, kbId } = await setup();
  try {
    const calls = await threeDocs(runtime, kbId);
    const hostId = runtime.hostManager.createHost({
      name: "prod-r",
      host: "10.7.7.7",
      username: "root",
      auth_type: "password",
      credential: "secret",
      security_profile: "autonomous",
    }).id;
    let executions = 0;
    (runtime.hostManager as any).customRunner = async () => {
      executions++;
      return { exitCode: 0, stdout: "主机输出", stderr: "" };
    };
    const conversation = await newConversation(runtime, { kbId, hostId });
    const hostCall = { name: "host_exec", arguments: { host_id: hostId, command: "cat small.log" } };
    runtime.toolResults.simulate.failCommit = true;
    const first = await runRounds(conversation, faux, [[...calls, hostCall], [hostCall]]);
    runtime.toolResults.simulate.failCommit = false;
    expect(first.status).toBe("done");
    // 第一轮请求：90,000 字符那条被替换为预览/提示，其余两条保持原文长度。
    const firstTexts = toolResults(first.requests[1]).map((message) => messageText(message));
    expect(firstTexts).toHaveLength(4);
    expect(firstTexts.map((text) => text.length).sort((a, b) => a - b)).toEqual([
      "主机输出".length,
      expect.any(Number),
      60_000,
      80_000,
    ]);
    const replaced = firstTexts.find((text) => text.length < 10_000 && text.length > 100)!;
    expect(replaced).toMatch(/工具结果已卸载|工具结果未能保存|上下文容量/);
    // 之后每一轮带工具结果的请求都没有超限原文，主机命令也未重复执行。
    for (const request of first.requests.slice(2)) {
      const texts = toolResults(request).map((message) => messageText(message));
      expect(texts.length).toBeGreaterThan(0);
      for (const text of texts) expect(text.length).toBeLessThanOrEqual(80_000);
      expect(texts.join("")).not.toContain("B".repeat(50_000));
    }
    expect(executions).toBe(2);
  } finally {
    await runtime.close();
  }
});

it("整轮钩子与绑定同时失败时，恢复生成补齐替换且不重跑主机命令", async () => {
  const { runtime, faux, kbId } = await setup();
  try {
    const calls = await threeDocs(runtime, kbId);
    const hostId = runtime.hostManager.createHost({
      name: "prod-r2",
      host: "10.7.7.8",
      username: "root",
      auth_type: "password",
      credential: "secret",
      security_profile: "autonomous",
    }).id;
    let executions = 0;
    (runtime.hostManager as any).customRunner = async () => {
      executions++;
      return { exitCode: 0, stdout: "主机输出", stderr: "" };
    };
    const conversation = await newConversation(runtime, { kbId, hostId });
    const hostCall = { name: "host_exec", arguments: { host_id: hostId, command: "cat big.log" } };
    runtime.toolResults.simulate.failAfterTools = true;
    runtime.toolResults.simulate.failBind = true;
    const { requests, status } = await runRounds(conversation, faux, [[...calls, hostCall]]);
    runtime.toolResults.simulate.failAfterTools = false;
    runtime.toolResults.simulate.failBind = false;
    expect(status).toBe("done");
    const texts = toolResults(requests.at(-1)!).map((message) => messageText(message));
    expect(texts.join("")).not.toContain("B".repeat(50_000));
    expect(texts.some((text) => text.includes("工具结果已卸载"))).toBe(true);
    expect(executions).toBe(1);
  } finally {
    await runtime.close();
  }
});

it("恰好两条各 100,000 字符通过整轮检查，保持完整原文", async () => {
  const { runtime, faux, kbId } = await setup();
  try {
    const header = (name: string) => `# ${name}\n\n`.length;
    const first = await ingest(runtime, kbId, "A".repeat(100_000 - header("one.md")), "one.md");
    const second = await ingest(runtime, kbId, "C".repeat(100_000 - header("two.md")), "two.md");
    const conversation = await newConversation(runtime, { kbId });
    const { requests, status } = await runRounds(conversation, faux, [
      [
        { name: "kb_read", arguments: { doc_id: first, max_chars: 100_000 - header("one.md") } },
        { name: "kb_read", arguments: { doc_id: second, max_chars: 100_000 - header("two.md") } },
      ],
    ]);
    expect(status).toBe("done");
    const texts = toolResults(requests.at(-1)!).map((message) => messageText(message));
    expect(texts).toHaveLength(2);
    expect(texts[0].length).toBe(100_000);
    expect(texts[1].length).toBe(100_000);
    expect(texts.join("")).not.toContain("工具结果已卸载");
  } finally {
    await runtime.close();
  }
});

it("极小窗口放不下必要提示时暂停生成并说明原因，保留原工具执行状态", async () => {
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
      filename: "a.md",
      contentBuffer: Buffer.from(`极小窗口${"T".repeat(4_000)}结尾`),
    });
    const hostId = runtime.hostManager.createHost({
      name: "prod-tiny",
      host: "10.7.7.9",
      username: "root",
      auth_type: "password",
      credential: "secret",
      security_profile: "autonomous",
    }).id;
    let executions = 0;
    (runtime.hostManager as any).customRunner = async () => {
      executions++;
      return { exitCode: 0, stdout: `主机输出${"H".repeat(3_000)}`, stderr: "" };
    };
    const requests: any[][] = [];
    let first = true;
    const respond: FauxResponseFactory = ({ messages }) => {
      requests.push(messages as any[]);
      if (first) {
        first = false;
        return fauxAssistantMessage(
          [
            fauxToolCall("kb_read", { doc_id: doc.doc_id, max_chars: 4_000 }),
            fauxToolCall("host_exec", { host_id: hostId, command: "cat big.log" }),
          ],
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage("压缩摘要");
    };
    faux.setResponses(Array.from({ length: 12 }, () => respond));
    const { conversation, summary } = await runtime.createConversation({
      modelProvider: "faux",
      modelId: "tiny",
      scope: { kbIds: [kb.id], hostIds: [hostId] },
    });
    const task = await conversation.submit({ type: "input", content: "看日志" }, ctx);
    const settled = await task.wait(ctx);
    // 工具轮之后不再发出带工具结果的模型请求：生成被暂停。
    const afterTool = requests
      .slice(1)
      .filter((messages) => messages.some((message: any) => message?.role === "toolResult"));
    expect(afterTool).toHaveLength(0);
    expect(settled.status).toBe("unanswered");
    const usage = (await runtime.withContextUsage(summary)).contextUsage;
    expect(usage.status).toBe("blocked");
    expect(usage.error ?? "").toMatch(/暂停|容量|窗口/);
    // 原工具执行状态保留，且没有因暂停重跑。
    expect(executions).toBe(1);
    const messages = (await runtime.getConversationMessages(summary.id)) ?? [];
    const toolSpans = messages
      .flatMap((message) => message.trace?.spans ?? [])
      .filter((span) => span.type === "tool");
    expect(toolSpans).toHaveLength(2);
    for (const span of toolSpans) {
      expect(String((span.data as any)?.output ?? "").length).toBeLessThan(5_000);
      expect(Boolean(span.ended_at)).toBe(true);
    }
  } finally {
    await runtime.close();
  }
});
