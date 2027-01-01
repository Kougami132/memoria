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
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoriaAgentRuntime } from "../src/agent/runtime.ts";
import { AppDatabase } from "../src/db/database.ts";

// 第二次复验回归（工单 03）：替换提交失败后重启追问仍不得回退到原文；仅整轮 Token 超限时不误暂停。
// 唯一接缝：公开会话运行时 + 临时 SQLite/结果目录 + 模拟模型捕获的真实请求。

interface Setup {
  dir: string;
  dbPath: string;
  resultDir: string;
  runtime: MemoriaAgentRuntime;
  faux: FauxProviderHandle;
  kbId: string;
}

async function open(options: { dir?: string; models?: Array<{ id: string; contextWindow: number; maxTokens: number }> } = {}): Promise<Setup> {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "memoria-restart-"));
  const dbPath = join(dir, "memoria.db");
  const resultDir = join(dir, "results");
  const faux = fauxProvider({
    provider: "faux",
    models: options.models ?? [{ id: "huge", contextWindow: 256_000, maxTokens: 32_000 }],
  });
  const runtime = await MemoriaAgentRuntime.create({
    db: new AppDatabase(dbPath),
    customProviders: [faux.provider],
    toolResultDir: resultDir,
  });
  runtime.db.setSetting("default_provider", "faux");
  runtime.db.setSetting("llm_model", options.models?.[0]?.id ?? "huge");
  let kbId = runtime.db.listKBs()[0]?.id;
  if (!kbId) kbId = runtime.db.createKB({ name: "资料库" }).id;
  return { dir, dbPath, resultDir, runtime, faux, kbId };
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

/** 在同一会话里跑若干轮工具调用，返回每一轮的请求。 */
async function runRounds(
  conversation: Conversation,
  faux: FauxProviderHandle,
  rounds: Array<Array<{ name: string; arguments: any }>>,
  user = "排查",
): Promise<{ requests: any[][]; status: string }> {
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

async function ask(
  conversation: Conversation,
  faux: FauxProviderHandle,
  user: string,
): Promise<{ request: any[]; status: string }> {
  let request: any[] = [];
  faux.setResponses([
    ({ messages }) => {
      request = messages as any[];
      return fauxAssistantMessage("继续完成");
    },
  ]);
  const task = await conversation.submit({ type: "input", content: user }, ctx);
  const settled = await task.wait(ctx);
  return { request, status: settled.status };
}

async function threeDocs(runtime: MemoriaAgentRuntime, kbId: string) {
  const sizes: Record<string, number> = { a: 60_000, b: 90_000, c: 80_000 };
  const docs: Record<string, string> = {};
  for (const [key, size] of Object.entries(sizes)) {
    docs[key] = await ingest(runtime, kbId, key.toUpperCase().repeat(size), `${key}.md`);
  }
  return ["a", "b", "c"].map((key) => ({
    name: "kb_read",
    arguments: { doc_id: docs[key], max_chars: sizes[key] - `# ${key}.md\n\n`.length },
  }));
}

it("替换提交持续失败后重启追问：持久化的待恢复记录让实际发出的预览在重启后仍是模型输入", async () => {
  const setup = await open();
  let conversationId = "";
  let durableId = "";
  let previewText = "";
  try {
    const calls = await threeDocs(setup.runtime, setup.kbId);
    const { conversation, summary } = await setup.runtime.createConversation({
      modelProvider: "faux",
      modelId: "huge",
      scope: { kbIds: [setup.kbId] },
    });
    conversationId = summary.id;
    durableId = String(summary.durableId);
    setup.runtime.toolResults.simulate.failCommit = true;
    const first = await runRounds(conversation, setup.faux, [calls]);
    setup.runtime.toolResults.simulate.failCommit = false;
    expect(first.status).toBe("done");
    const sent = toolResults(first.requests.at(-1)!).map((message) => messageText(message));
    expect(sent).toHaveLength(3);
    expect(sent[0].length).toBe(60_000);
    expect(sent[2].length).toBe(80_000);
    expect(sent[1].length).toBeLessThan(10_000);
    expect(sent[1]).toContain("工具结果已卸载");
    expect(sent.join("")).not.toContain("B".repeat(50_000));
    previewText = sent[1];
    const refsBefore = setup.runtime.toolResults.listRefs(durableId);
    expect(refsBefore).toHaveLength(1);
  } finally {
    await setup.runtime.close();
  }

  // 重启（同一数据库、结果目录与会话）：故障关闭后只发普通追问。
  const reopened = await open({ dir: setup.dir });
  try {
    const conv = await reopened.runtime.harness.conversation(Number(durableId) as any, ctx);
    const answer = await ask(conv!, reopened.faux, "继续排查");
    expect(answer.status).toBe("done");
    const sent = toolResults(answer.request).map((message) => messageText(message));
    expect(sent).toHaveLength(3);
    expect(sent[0].length).toBe(60_000);
    expect(sent[2].length).toBe(80_000);
    expect(sent[1]).toBe(previewText);
    expect(sent.join("")).not.toContain("B".repeat(50_000));
    // 没有重复引用，原引用与文件仍在。
    const refs = reopened.runtime.toolResults.listRefs(durableId);
    expect(refs).toHaveLength(1);
    expect(refs[0].revokedAt).toBeNull();
    expect(existsSync(refs[0].path)).toBe(true);
    expect(readFileSync(refs[0].path, "utf8")).toContain("B".repeat(50_000));
    // 补交替换记录后（后续请求或提交成功时）再追问仍只发预览。
    const answer2 = await ask(conv!, reopened.faux, "再看一次");
    const sent2 = toolResults(answer2.request).map((message) => messageText(message));
    expect(sent2[1]).toBe(previewText);
    expect(sent2.join("")).not.toContain("B".repeat(50_000));
    // 公开历史与重启后的生成输入都展示实际发送的预览。
    const messages = (await reopened.runtime.getConversationMessages(conversationId)) ?? [];
    const spans = messages.flatMap((message) => message.trace?.spans ?? []);
    const generations = spans.filter((span) => span.type === "generation");
    for (const span of generations) {
      const toolInputs = (((span.data as any)?.input ?? []) as any[])
        .filter((message: any) => message?.role === "tool")
        .map((message: any) => String(message.content ?? ""));
      if (toolInputs.length === 3) expect(toolInputs[1]).toBe(previewText);
      expect(JSON.stringify(span.data)).not.toContain("B".repeat(50_000));
    }
    // 工具摘要展示模型输入（预览），原始输出单独保留在 original_output。
    const toolSpans = spans.filter((span) => span.type === "tool");
    expect(toolSpans.some((span) => (span.data as any)?.output === previewText)).toBe(true);
    for (const span of toolSpans) {
      expect(String((span.data as any)?.output ?? "")).not.toContain("B".repeat(50_000));
    }
    expect(reopened.runtime.db.getConversation(conversationId)).toBeTruthy();
  } finally {
    await reopened.runtime.close();
  }
});

it("仅整轮 Token 预算超限时，整轮钩子/替换记录失败仍用预览完成而不是暂停", async () => {
  const models = [{ id: "wide", contextWindow: 128_000, maxTokens: 16_000 }];
  const sizes: Record<string, number> = { a: 45_000, b: 54_000, c: 52_000 };

  const prepareCalls = async (runtime: MemoriaAgentRuntime, kbId: string) => {
    const docs: Record<string, string> = {};
    for (const [key, size] of Object.entries(sizes)) {
      docs[key] = await ingest(runtime, kbId, `${key.toUpperCase()}${"x".repeat(size - 2)}`, `${key}.md`);
    }
    return ["a", "b", "c"].map((key) => ({
      name: "kb_read",
      arguments: { doc_id: docs[key], max_chars: sizes[key] - `# ${key}.md\n\n`.length },
    }));
  };

  const check = (sent: string[]) => {
    expect(sent).toHaveLength(3);
    expect(sent[0].length).toBe(45_000);
    expect(sent[2].length).toBe(52_000);
    expect(sent[1].length).toBeLessThan(10_000);
    expect(sent[1]).toContain("工具结果已卸载");
    expect(sent.join("")).not.toContain("B".repeat(50_000));
  };

  // 对照组：正常只卸载中间一条并完成。
  {
    const setup = await open({ models });
    try {
      const calls = await prepareCalls(setup.runtime, setup.kbId);
      const { conversation } = await setup.runtime.createConversation({
        modelProvider: "faux",
        modelId: "wide",
        scope: { kbIds: [setup.kbId] },
      });
      const result = await runRounds(conversation, setup.faux, [calls]);
      expect(result.status).toBe("done");
      check(toolResults(result.requests.at(-1)!).map((message) => messageText(message)));
    } finally {
      await setup.runtime.close();
    }
  }

  // 三种故障：都不能把可恢复的输入误判成放不下。
  for (const fault of ["failAfterTools", "skipEdit", "failCommit"] as const) {
    const setup = await open({ models });
    try {
      const calls = await prepareCalls(setup.runtime, setup.kbId);
      const { conversation } = await setup.runtime.createConversation({
        modelProvider: "faux",
        modelId: "wide",
        scope: { kbIds: [setup.kbId] },
      });
      (setup.runtime.toolResults.simulate as any)[fault] = true;
      const result = await runRounds(conversation, setup.faux, [calls]);
      (setup.runtime.toolResults.simulate as any)[fault] = false;
      expect(result.status, fault).toBe("done");
      check(toolResults(result.requests.at(-1)!).map((message) => messageText(message)));
    } finally {
      await setup.runtime.close();
    }
  }
});

it("替换提交失败且尚未补交时，压缩摘要也拿不到超限原文：重启补交成功后再按预览摘要", async () => {
  const setup = await open();
  let durableId = "";
  try {
    const calls = await threeDocs(setup.runtime, setup.kbId);
    const { conversation, summary } = await setup.runtime.createConversation({
      modelProvider: "faux",
      modelId: "huge",
      scope: { kbIds: [setup.kbId] },
    });
    durableId = String(summary.durableId);
    setup.runtime.toolResults.simulate.failCommit = true;
    const first = await runRounds(conversation, setup.faux, [calls]);
    expect(first.status).toBe("done");
    const sent = toolResults(first.requests.at(-1)!).map((message) => messageText(message));
    expect(sent).toHaveLength(3);
    expect(sent[1].length).toBeLessThan(10_000);
    expect(sent[1]).toContain("工具结果已卸载");

    const compactionTranscript = async (
      target: Setup,
      conv: Conversation,
    ): Promise<string> => {
      const captured: string[] = [];
      target.faux.setResponses([
        ({ messages }) => {
          captured.push(JSON.stringify(messages));
          return fauxAssistantMessage("压缩摘要");
        },
      ]);
      const task = await conv.compact(undefined, ctx);
      await target.runtime.harness.waitForTask(task, ctx);
      return captured.join("");
    };

    // 1) 提交仍失败时压缩：摘要模型收不到待替换条目的原文，待补交记录与引用都保持原样。
    const blockedTranscript = await compactionTranscript(setup, conversation);
    expect(blockedTranscript).not.toContain("B".repeat(1_500));
    expect(setup.runtime.toolResults.listPendingReplacements(durableId)).toHaveLength(1);
    expect(setup.runtime.toolResults.listRefs(durableId)).toHaveLength(1);
  } finally {
    await setup.runtime.close();
  }

  // 2) 重启后（故障已关闭）压缩：先补交待恢复的替换，摘要按实际发出的预览生成。
  const reopened = await open({ dir: setup.dir });
  try {
    const conv = await reopened.runtime.harness.conversation(Number(durableId) as any, ctx);
    const captured: string[] = [];
    reopened.faux.setResponses([
      ({ messages }) => {
        captured.push(JSON.stringify(messages));
        return fauxAssistantMessage("压缩摘要");
      },
    ]);
    const task = await conv!.compact(undefined, ctx);
    await reopened.runtime.harness.waitForTask(task, ctx);
    const alignedTranscript = captured.join("");
    expect(alignedTranscript).toContain("工具结果已卸载");
    expect(alignedTranscript).toContain("read_tool_result(path=");
    expect(alignedTranscript).not.toContain("B".repeat(1_500));
    // 补交后待恢复记录清空，原引用与文件仍是唯一一份。
    expect(reopened.runtime.toolResults.listPendingReplacements(durableId)).toHaveLength(0);
    const refs = reopened.runtime.toolResults.listRefs(durableId);
    expect(refs).toHaveLength(1);
    expect(existsSync(refs[0].path)).toBe(true);
    // 压缩后再追问，模型仍只收到预览。
    const answer = await ask(conv!, reopened.faux, "继续排查");
    const sent = toolResults(answer.request).map((message) => messageText(message));
    expect(sent.join("")).not.toContain("B".repeat(1_500));
  } finally {
    await reopened.runtime.close();
  }
});

// 代码审查回归（工单 03）：自动压缩的补交回调必须随各自运行时独立，同进程多运行时不互相覆盖。
it("同进程多个运行时各自使用自己的补交服务：A 的待补交替换仍由 A 补交", async () => {
  const first = await open();
  const second = await open();
  try {
    const calls = await threeDocs(first.runtime, first.kbId);
    const { conversation, summary } = await first.runtime.createConversation({
      modelProvider: "faux",
      modelId: "huge",
      scope: { kbIds: [first.kbId] },
    });
    const durableId = String(summary.durableId);
    first.runtime.toolResults.simulate.failCommit = true;
    const round = await runRounds(conversation, first.faux, [calls]);
    first.runtime.toolResults.simulate.failCommit = false;
    expect(round.status).toBe("done");
    expect(first.runtime.toolResults.listPendingReplacements(durableId)).toHaveLength(1);

    // 第二个运行时（后创建）不得接管第一个运行时的补交钩子。
    const captured: string[] = [];
    first.faux.setResponses([
      ({ messages }) => {
        captured.push(JSON.stringify(messages));
        return fauxAssistantMessage("压缩摘要");
      },
    ]);
    const task = await conversation.compact(undefined, ctx);
    await first.runtime.harness.waitForTask(task, ctx);

    expect(captured.length).toBeGreaterThan(0);
    const transcript = captured.join("");
    expect(transcript).toContain("工具结果已卸载");
    expect(transcript).not.toContain("B".repeat(1_500));
    // 补交成功后待恢复记录清空；第一个运行时的引用与文件保持唯一一份。
    expect(first.runtime.toolResults.listPendingReplacements(durableId)).toHaveLength(0);
    expect(first.runtime.toolResults.listRefs(durableId)).toHaveLength(1);
    expect(second.runtime.toolResults.listPendingReplacements(durableId)).toHaveLength(0);
  } finally {
    await first.runtime.close();
    await second.runtime.close();
  }
});
