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
import { AppDatabase } from "../src/db/database.ts";
import { createApp } from "../src/server/app.ts";

// 代码审查回归（工单 03）：待补交替换必须保留原执行状态与卸载动作，
// 压缩补交或重启后，失败的主机命令不能变成成功结果。
// 唯一接缝：公开会话运行时 + 真实 HTTP 快照 + 模拟主机。

const FAILING_CHARS = 7_000;

interface Setup {
  dir: string;
  runtime: MemoriaAgentRuntime;
  faux: FauxProviderHandle;
  hostId: string;
}

async function open(options: { dir?: string } = {}): Promise<Setup> {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "memoria-pending-state-"));
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "mid", contextWindow: 18_000, maxTokens: 8_000 }],
  });
  const runtime = await MemoriaAgentRuntime.create({
    db: new AppDatabase(join(dir, "memoria.db")),
    customProviders: [faux.provider],
    toolResultDir: join(dir, "results"),
    hostRunner: async () => ({ exitCode: 2, stdout: "E".repeat(FAILING_CHARS), stderr: "" }),
  });
  runtime.db.setSetting("default_provider", "faux");
  runtime.db.setSetting("llm_model", "mid");
  const host = runtime.hostManager.createHost({
    name: "prod-a",
    host: "10.9.8.7",
    port: 2222,
    username: "root",
    auth_type: "password",
    credential: "secret",
    security_profile: "autonomous",
    proxy_url: "",
  });
  return { dir, runtime, faux, hostId: host.id };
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

/** 一轮里并行发起多条失败的主机命令，返回该轮之后的模型请求。 */
async function runFailingRound(
  conversation: Conversation,
  faux: FauxProviderHandle,
  hostId: string,
): Promise<{ request: any[]; status: string }> {
  const calls = Array.from({ length: 3 }, () => fauxToolCall("host_exec", { host_id: hostId, command: "exit 2" }));
  let request: any[] = [];
  let first = true;
  const respond: FauxResponseFactory = ({ messages }) => {
    if (first) {
      first = false;
      return fauxAssistantMessage(calls, { stopReason: "toolUse" });
    }
    request = messages as any[];
    return fauxAssistantMessage("已处理");
  };
  faux.setResponses(Array.from({ length: 12 }, () => respond));
  const task = await conversation.submit({ type: "input", content: "排查主机" }, ctx);
  const settled = await task.wait(ctx);
  return { request, status: settled.status };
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

function pendingReplacementMessages(snapshotText: string): any[] {
  const messages: any[] = [];
  const walk = (value: any): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (!value || typeof value !== "object") return;
    if (String(value.id ?? "").startsWith("pending_replacement_")) {
      for (const edit of value.edits ?? []) messages.push(...(edit.messages ?? []));
      return;
    }
    for (const child of Object.values(value)) walk(child);
  };
  for (const line of snapshotText.split("\n")) {
    if (!line.startsWith("data:") || !line.includes("pending_replacement_")) continue;
    walk(JSON.parse(line.slice("data:".length).trim()));
  }
  return messages;
}

it("待补交替换保留失败状态：Web 快照与压缩补交后失败的主机命令仍是失败结果", async () => {
  const setup = await open();
  let durableId = "";
  let conversationId = "";
  let pendingText = "";
  let pendingCount = 0;
  try {
    const { conversation, summary } = await setup.runtime.createConversation({
      modelProvider: "faux",
      modelId: "mid",
      scope: { hostIds: [setup.hostId] },
    });
    conversationId = summary.id;
    durableId = String(summary.durableId);
    setup.runtime.toolResults.simulate.failCommit = true;
    const first = await runFailingRound(conversation, setup.faux, setup.hostId);
    setup.runtime.toolResults.simulate.failCommit = false;
    expect(first.status).toBe("done");
    const sent = first.request.filter((message: any) => message?.role === "toolResult");
    expect(sent).toHaveLength(3);
    expect(sent.every((message: any) => message.isError === true)).toBe(true);

    // 整轮预算触发卸载：替换待补交，并保留失败状态与卸载动作。
    const pending = setup.runtime.toolResults.listPendingReplacements(durableId);
    expect(pending.length).toBeGreaterThan(0);
    expect(pending.every((record) => record.isError === true)).toBe(true);
    expect(pending.every((record) => record.action === "offload")).toBe(true);
    pendingText = pending[0].text;
    pendingCount = pending.length;
    expect(pendingText).toContain("[工具结果已卸载]");

    // Web 断线快照里的待补交替换同样标记为失败结果。
    const app = createApp(setup.runtime);
    const snapshotRes = await app.request(`/api/conversations/${conversationId}/events`);
    expect(snapshotRes.ok).toBe(true);
    const pendingMessages = pendingReplacementMessages(await snapshotRes.text());
    expect(pendingMessages.length).toBeGreaterThan(0);
    expect(pendingMessages.every((message) => message.isError === true)).toBe(true);
  } finally {
    await setup.runtime.close();
  }

  // 重启后压缩：补交待补交替换，之后的请求里失败状态保持不变。
  const reopened = await open({ dir: setup.dir });
  try {
    const conv = await reopened.runtime.harness.conversation(Number(durableId) as any, ctx);
    reopened.faux.setResponses([() => fauxAssistantMessage("压缩摘要")]);
    const task = await conv!.compact(undefined, ctx);
    await reopened.runtime.harness.waitForTask(task, ctx);
    expect(reopened.runtime.toolResults.listPendingReplacements(durableId)).toHaveLength(0);

    // 补交写入的替换记录保留原卸载动作与失败状态，而不是恒写 shorten 与成功。
    const entries = (await conv!.entries({ order: "ascending" }, 200, undefined, ctx)).items;
    const offloadEntries = entries.filter((entry: any) => entry.kind === "memoria.offload");
    expect(offloadEntries.length).toBeGreaterThan(0);
    const committedItems = offloadEntries.flatMap((entry: any) => entry.data?.items ?? []);
    expect(committedItems.length).toBe(pendingCount);
    expect(committedItems.every((item: any) => item.action === "offload")).toBe(true);
    const committedMessages = offloadEntries
      .flatMap((entry: any) => entry.edits ?? [])
      .flatMap((edit: any) => edit.messages ?? []);
    expect(committedMessages).toHaveLength(pendingCount);
    expect(committedMessages.every((message: any) => message.isError === true)).toBe(true);
    expect(committedMessages.map(messageText)).toContain(pendingText);

    const answer = await ask(conv!, reopened.faux, "继续排查");
    expect(answer.status).toBe("done");

    // 公开历史里的工具 span 仍展示失败状态与实际发出的预览。
    const messages = (await reopened.runtime.getConversationMessages(conversationId)) ?? [];
    const toolSpans = messages.flatMap((message) => message.trace?.spans ?? []).filter((span) => span.type === "tool");
    expect(toolSpans.length).toBeGreaterThan(0);
    expect(toolSpans.every((span) => Boolean(span.error))).toBe(true);
    expect(toolSpans.some((span) => (span.data as any)?.output === pendingText)).toBe(true);
  } finally {
    await reopened.runtime.close();
  }
});
