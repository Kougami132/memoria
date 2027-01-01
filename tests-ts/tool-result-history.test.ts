import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxProviderHandle,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai/providers/faux";
import { expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoriaAgentRuntime } from "../src/agent/runtime.ts";
import { createApp } from "../src/server/app.ts";

// 工单 06：实时轨迹和历史回放对齐实际模型输入。
// 唯一接缝：公开会话运行时 + 模拟模型捕获的真实请求 + 公开消息/事件接口。

interface Setup {
  runtime: MemoriaAgentRuntime;
  faux: FauxProviderHandle;
  kbId: string;
  app: ReturnType<typeof createApp>;
}

async function setup(): Promise<Setup> {
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "huge", contextWindow: 256_000, maxTokens: 32_000 }],
  });
  const runtime = await MemoriaAgentRuntime.create({
    dbPath: ":memory:",
    customProviders: [faux.provider],
    toolResultDir: mkdtempSync(join(tmpdir(), "memoria-history-")),
  });
  const kb = runtime.db.createKB({ name: "资料库" });
  return { runtime, faux, kbId: kb.id, app: createApp(runtime) };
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

function toolContents(messages: readonly any[]): string[] {
  return messages.filter((message) => message?.role === "toolResult").map((message) => messageText(message));
}

function modelInputsOf(spans: readonly any[]): string {
  return spans
    .filter((span) => span.type === "generation")
    .map((span) => JSON.stringify(span.data?.input ?? []))
    .join("\\n");
}

function spanToolContents(span: any): string[] {
  return (span?.data?.input ?? [])
    .filter((message: any) => message?.role === "tool")
    .map((message: any) => String(message.content ?? ""));
}

async function ingest(runtime: MemoriaAgentRuntime, kbId: string, content: string, filename: string) {
  const doc = await runtime.pipeline.ingest({ kbId, filename, contentBuffer: Buffer.from(content) });
  return doc.doc_id;
}

it("整轮卸载的原始条目仍在历史中，但下一次请求与刷新后的轨迹都只显示预览", async () => {
  const { runtime, faux, kbId, app } = await setup();
  try {
    const big = await ingest(runtime, kbId, `大结果开头${"B".repeat(95_000 - 12)}大结果结尾`, "big.md");
    const mid = await ingest(runtime, kbId, `中结果开头${"M".repeat(70_000 - 12)}中结果结尾`, "mid.md");
    const small = await ingest(runtime, kbId, `小结果开头${"S".repeat(60_000 - 12)}小结果结尾`, "small.md");

    const requests: any[][] = [];
    let first = true;
    const respond: FauxResponseFactory = ({ messages }) => {
      requests.push(messages as any[]);
      if (first) {
        first = false;
        return fauxAssistantMessage(
          [
            fauxToolCall("kb_read", { doc_id: big, max_chars: 95_000 - 9 }),
            fauxToolCall("kb_read", { doc_id: mid, max_chars: 70_000 - 9 }),
            fauxToolCall("kb_read", { doc_id: small, max_chars: 60_000 - 11 }),
          ],
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage("诊断完成：大结果中间的关键线索已定位。");
    };
    faux.setResponses(Array.from({ length: 6 }, () => respond));

    const { conversation, summary } = await runtime.createConversation({
      modelProvider: "faux",
      modelId: "huge",
      scope: { kbIds: [kbId] },
    });
    const submission = await conversation.submit({ type: "input", content: "排查日志" }, ctx);
    await submission.wait(ctx);

    // 模拟模型真正收到的请求：95,000 那条被卸载，其余保留原文。
    const received = toolContents(requests.at(-1)!);
    expect(received).toHaveLength(3);
    expect(received[0]).toContain("[工具结果已卸载]");
    expect(received[1]).not.toContain("[工具结果已卸载]");
    expect(received[2]).not.toContain("[工具结果已卸载]");

    // 公开消息接口：生成 span 的输入与模型真正收到的一致。
    const messages = (await runtime.getConversationMessages(summary.id))!;
    const spans = messages.flatMap((message) => message.trace?.spans ?? []);
    const lastGeneration = spans.filter((span) => span.type === "generation").at(-1)!;
    expect(spanToolContents(lastGeneration)).toEqual(received);
    // 工具状态、顺序与调用对应关系保留；原始输出与模型输入分开可辨。
    const toolSpans = spans.filter((span) => span.type === "tool");
    expect(toolSpans.map((span) => span.name)).toEqual(["kb_read", "kb_read", "kb_read"]);
    const inputToolMessages = ((lastGeneration.data as any)?.input ?? []).filter(
      (message: any) => message?.role === "tool",
    );
    expect(inputToolMessages.map((message: any) => message.tool_call_id)).toEqual(
      toolSpans.map((span) => span.id),
    );
    expect(toolSpans[0].data?.output).toBe(received[0]);
    expect(String(toolSpans[0].data?.original_output ?? "")).toContain("B".repeat(50_000));
    expect(toolSpans[1].data?.output).toBe(received[1]);
    expect(toolSpans.every((span) => Boolean(span.ended_at))).toBe(true);

    // 原始条目仍留在历史里（不能冒充下一次请求的输入）。
    const entries = runtime.db.raw
      .prepare("SELECT record FROM entries WHERE conversation_id = ?")
      .all(summary.durableId) as Array<{ record: string }>;
    const rawToolEntry = entries
      .map((row) => JSON.parse(row.record))
      .find((entry) => entry.kind === "pi.tool-result" && JSON.stringify(entry).includes("B".repeat(50_000)));
    expect(rawToolEntry).toBeTruthy();
    // 只有明确标注的原工具输出保留原文；模型输入（generation span）与工具输出摘要都只有预览。
    const modelInputs = spans
      .filter((span) => span.type === "generation")
      .map((span) => JSON.stringify(span.data?.input ?? []))
      .join("\n");
    expect(modelInputs).not.toContain("B".repeat(50_000));
    expect(String(toolSpans[0].data?.output ?? "")).not.toContain("B".repeat(50_000));

    // 上下文占用按有效结果统计，不重复累计原始输出与替换内容。
    // 有效上下文是 70,000 + 60,000 字符原文加两份预览；若重复计入被卸载的 95,000 字符原文会明显更高。
    const usage = await runtime.withContextUsage(summary);
    expect(usage.contextUsage.usedTokens).toBeGreaterThan(40_000);
    expect(usage.contextUsage.usedTokens).toBeLessThan(80_000);

    // 刷新（重新读取消息）与事件流快照一致。
    const strip = (list: unknown) =>
      JSON.stringify(list, (key, value) => (key === "created_at" ? undefined : value));
    const refreshed = (await runtime.getConversationMessages(summary.id))!;
    expect(strip(refreshed)).toBe(strip(messages));
    // 事件流快照保留原始条目与上下文替换记录，由投影区分模型输入与原工具输出。
    const events = await (await app.request(`/api/conversations/${summary.id}/events`)).text();
    expect(events).toContain("memoria.offload");
    // 而按请求重建的模型输入（generation span 与工具摘要）只有预览。
    expect(modelInputs).not.toContain("B".repeat(50_000));

    // 最终回答保持原样；QQ 只投递这条回答文本。
    const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant")!;
    expect(lastAssistant.content).toContain("诊断完成");
    expect(lastAssistant.content).not.toContain("[工具结果已卸载]");
  } finally {
    await runtime.close();
  }
});

it("QQ 私聊只投递最终回答文本，不因轨迹重建额外输出工具正文", async () => {
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "huge", contextWindow: 256_000, maxTokens: 32_000 }],
  });
  const runtime = await MemoriaAgentRuntime.create({
    dbPath: ":memory:",
    customProviders: [faux.provider],
    toolResultDir: mkdtempSync(join(tmpdir(), "memoria-qq-")),
    hostRunner: async () => ({
      exitCode: 0,
      stdout: `日志开头${"F".repeat(12_000)}日志结尾`,
      stderr: "",
    }),
  });
  try {
    runtime.db.setSetting("default_provider", "faux");
    runtime.db.setSetting("llm_model", "huge");
    runtime.db.setSetting("qq_c2c_enabled", "true");
    runtime.db.setSetting("qq_allow_unlisted_users", "true");
    const host = runtime.hostManager.createHost({
      name: "istore",
      host: "10.0.0.1",
      username: "root",
      auth_type: "password",
      credential: "secret",
      security_profile: "autonomous",
    });
    await runtime.createConversation({
      id: "qq_c2c_user_123",
      channel: "qq",
      modelProvider: "faux",
      modelId: "huge",
      scope: { hostIds: [host.id] },
    });
    const seen: string[][] = [];
    let step = 0;
    const respond: FauxResponseFactory = ({ messages }) => {
      seen.push(toolContents(messages as any[]));
      step++;
      if (step === 1) {
        return fauxAssistantMessage(
          fauxToolCall("host_exec", { host_id: host.id, command: "cat /var/log/app.log" }),
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage("日志已定位：末尾的报错来自磁盘写满。");
    };
    faux.setResponses(Array.from({ length: 6 }, () => respond));

    const result = await runtime.qqBot.handleInboundMessage({
      contextType: "c2c",
      userOpenid: "user_123",
      content: "检查主机日志",
      msgId: "qq_1",
    });
    expect(result.allowed).toBe(true);
    // 模型收到的是卸载预览。
    const received = seen.at(-1)!;
    expect(received.join("")).toContain("[工具结果已卸载]");
    expect(received.join("")).not.toContain("F".repeat(2_000));
    // QQ 只投递回答文本，不带工具正文或卸载预览。
    const delivered = (result.replies ?? []).join("\n");
    expect(delivered).toContain("日志已定位");
    expect(delivered).not.toContain("[工具结果已卸载]");
    expect(delivered).not.toContain("F".repeat(2_000));
  } finally {
    await runtime.close();
  }
});

it("子会话替换提交失败时，子会话轨迹同样按实际发出的预览重建", async () => {
  const { runtime, faux, kbId } = await setup();
  try {
    const docs = {
      a: await ingest(runtime, kbId, `甲${"A".repeat(95_000 - 2)}`, "a.md"),
      b: await ingest(runtime, kbId, `乙${"C".repeat(70_000 - 2)}`, "b.md"),
      c: await ingest(runtime, kbId, `丙${"D".repeat(60_000 - 2)}`, "c.md"),
    };
    const seen: string[][] = [];
    let step = 0;
    const respond: FauxResponseFactory = ({ messages }) => {
      seen.push(toolContents(messages as any[]));
      step++;
      if (step === 1) {
        return fauxAssistantMessage(fauxToolCall("delegate_subagent", { task: "读取三份日志" }), {
          stopReason: "toolUse",
        });
      }
      if (step === 2) {
        return fauxAssistantMessage(
          [
            fauxToolCall("kb_read", { doc_id: docs.a, max_chars: 95_000 - 7 }),
            fauxToolCall("kb_read", { doc_id: docs.b, max_chars: 70_000 - 7 }),
            fauxToolCall("kb_read", { doc_id: docs.c, max_chars: 60_000 - 7 }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (step === 3) return fauxAssistantMessage("子会话结论：甲日志是关键");
      return fauxAssistantMessage("最终回答");
    };
    faux.setResponses(Array.from({ length: 8 }, () => respond));

    const { conversation, summary } = await runtime.createConversation({
      modelProvider: "faux",
      modelId: "huge",
      scope: { kbIds: [kbId] },
    });
    runtime.toolResults.simulate.failCommit = true;
    const submission = await conversation.submit({ type: "input", content: "排查" }, ctx);
    await submission.wait(ctx);
    runtime.toolResults.simulate.failCommit = false;

    // 模型实际收到的子会话请求：最大的那条已经是预览。
    const childReceived = seen[2];
    expect(childReceived).toHaveLength(3);
    expect(childReceived[0]).toContain("[工具结果已卸载]");
    expect(childReceived.join("")).not.toContain("A".repeat(50_000));

    const messages = (await runtime.getConversationMessages(summary.id))!;
    const spans = messages.flatMap((message) => message.trace?.spans ?? []);
    const delegate = spans.find((span) => span.name === "delegate_subagent")!;
    const childSpans = ((delegate.data as any).details?.spans ?? []) as any[];
    const childGeneration = childSpans.filter((span) => span.type === "generation").at(-1)!;
    expect(spanToolContents(childGeneration)).toEqual(childReceived);
    expect(JSON.stringify(childGeneration)).not.toContain("A".repeat(50_000));
    const childToolSpans = childSpans.filter((span) => span.type === "tool");
    expect(childToolSpans[0].data?.output).toBe(childReceived[0]);
    expect(String(childToolSpans[0].data?.original_output ?? "")).toContain("A".repeat(50_000));
  } finally {
    await runtime.close();
  }
});

it("后续替换不改写此前的模型输入，子会话轨迹同样按生效替换重建", async () => {
  const { runtime, faux, kbId } = await setup();
  try {
    const docs = {
      a: await ingest(runtime, kbId, `甲${"A".repeat(95_000 - 2)}`, "a.md"),
      b: await ingest(runtime, kbId, `乙${"C".repeat(70_000 - 2)}`, "b.md"),
      c: await ingest(runtime, kbId, `丙${"D".repeat(60_000 - 2)}`, "c.md"),
      d: await ingest(runtime, kbId, `丁${"E".repeat(120_000 - 2)}`, "d.md"),
    };
    const seen: string[][] = [];
    let step = 0;
    const respond: FauxResponseFactory = ({ messages }) => {
      seen.push(toolContents(messages as any[]));
      step++;
      if (step === 1) {
        // 主会话委派给子会话。
        return fauxAssistantMessage(fauxToolCall("delegate_subagent", { task: "读取三份日志" }), {
          stopReason: "toolUse",
        });
      }
      if (step === 2) {
        // 子会话一次并发读取三份大日志：整轮卸载最大的那份。
        return fauxAssistantMessage(
          [
            fauxToolCall("kb_read", { doc_id: docs.a, max_chars: 95_000 - 7 }),
            fauxToolCall("kb_read", { doc_id: docs.b, max_chars: 70_000 - 7 }),
            fauxToolCall("kb_read", { doc_id: docs.c, max_chars: 60_000 - 7 }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (step === 3) return fauxAssistantMessage("子会话结论：甲日志是关键");
      if (step === 4) {
        // 主会话再做一轮：这次只有一份结果，被单条卸载。
        return fauxAssistantMessage(fauxToolCall("kb_read", { doc_id: docs.d, max_chars: 120_000 - 7 }), {
          stopReason: "toolUse",
        });
      }
      return fauxAssistantMessage("最终回答");
    };
    faux.setResponses(Array.from({ length: 10 }, () => respond));

    const { conversation, summary } = await runtime.createConversation({
      modelProvider: "faux",
      modelId: "huge",
      scope: { kbIds: [kbId] },
    });
    const first = await conversation.submit({ type: "input", content: "排查" }, ctx);
    await first.wait(ctx);
    const second = await conversation.submit({ type: "input", content: "再看一次" }, ctx);
    await second.wait(ctx);

    const messages = (await runtime.getConversationMessages(summary.id))!;
    const spans = messages.flatMap((message) => message.trace?.spans ?? []);
    const delegate = spans.find((span) => span.name === "delegate_subagent")!;
    const childSpans = ((delegate.data as any).details?.spans ?? []) as any[];
    const childGeneration = childSpans.filter((span) => span.type === "generation").at(-1);
    expect(childGeneration).toBeTruthy();
    // 子会话的模型输入与它当时真正收到的请求一致（甲被卸载为预览）。
    const childReceived = seen[2];
    expect(childReceived).toHaveLength(3);
    expect(childReceived[0]).toContain("[工具结果已卸载]");
    expect(spanToolContents(childGeneration)).toEqual(childReceived);
    expect(JSON.stringify(childGeneration)).not.toContain("A".repeat(50_000));

    // 主会话后续一轮的替换不改写此前记录的模型输入。
    const mainGenerations = spans.filter((span) => span.type === "generation");
    const afterDelegate = mainGenerations[1];
    expect(spanToolContents(afterDelegate)).toEqual(seen[3]);
    const afterSecond = mainGenerations.at(-1)!;
    expect(spanToolContents(afterSecond)).toEqual(seen[4]);
    // 第二轮的单条卸载发生在工具执行包装层，输入里是预览而不是原文。
    expect(spanToolContents(afterSecond).at(-1)).toContain("[工具结果已卸载]");
    expect(JSON.stringify(modelInputsOf(spans))).not.toContain("E".repeat(40_000));
  } finally {
    await runtime.close();
  }
});
