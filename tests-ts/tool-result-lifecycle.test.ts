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
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoriaAgentRuntime } from "../src/agent/runtime.ts";
import { AppDatabase } from "../src/db/database.ts";

// 工单 05：删除、回退、重启后的授权与文件回收。
// 唯一接缝：公开会话运行时 + 临时 SQLite 数据库与专用临时结果目录。

interface Setup {
  dir: string;
  dbPath: string;
  resultDir: string;
  runtime: MemoriaAgentRuntime;
  faux: FauxProviderHandle;
  hostId: string;
  setOutput: (next: string) => void;
}

async function open(options: {
  dir?: string;
  output?: string;
} = {}): Promise<Setup> {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "memoria-life-"));
  const dbPath = join(dir, "memoria.db");
  const resultDir = join(dir, "results");
  const faux = fauxProvider({
    provider: "faux",
    models: [
      { id: "huge", contextWindow: 256_000, maxTokens: 32_000 },
      { id: "wide", contextWindow: 128_000, maxTokens: 16_000 },
      { id: "small", contextWindow: 8_000, maxTokens: 1_000 },
    ],
  });
  let output = options.output ?? `日志${"L".repeat(20_000)}尾部`;
  const runtime = await MemoriaAgentRuntime.create({
    db: new AppDatabase(dbPath),
    customProviders: [faux.provider],
    toolResultDir: resultDir,
    hostRunner: async () => ({ exitCode: 0, stdout: output, stderr: "" }),
  });
  let hostId = runtime.db.listHosts()[0]?.id;
  if (!hostId) {
    hostId = runtime.hostManager.createHost({
      name: "prod-l",
      host: "10.4.5.6",
      username: "root",
      auth_type: "password",
      credential: "secret",
      security_profile: "autonomous",
    }).id;
  }
  return { dir, dbPath, resultDir, runtime, faux, hostId, setOutput: (next) => (output = next) };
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

function lastResultText(messages: readonly any[]): string {
  const results = messages.filter((message) => message?.role === "toolResult");
  return messageText(results.at(-1));
}

async function newConversation(
  runtime: MemoriaAgentRuntime,
  hostId: string,
  modelId = "huge",
  options: { id?: string; channel?: "web" | "qq" } = {},
): Promise<Conversation> {
  const { conversation } = await runtime.createConversation({
    ...options,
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
  faux.setResponses(Array.from({ length: 12 }, () => respond));
  const task = await conversation.submit({ type: "input", content: user }, ctx);
  const settled = await task.wait(ctx);
  expect(settled.status).toBe("done");
  return captured ?? [];
}

/** 用一次 read_tool_result 调用确认当前会话能否读到内容。 */
async function tryRead(
  conversation: Conversation,
  faux: FauxProviderHandle,
  path: string,
  offset = 1,
): Promise<string> {
  const request = await runCalls(conversation, faux, [
    { name: "read_tool_result", arguments: { path, offset } },
  ]);
  return lastResultText(request);
}

function durableIdOf(runtime: MemoriaAgentRuntime, conversation: Conversation): string {
  return String(runtime.db.getConversation(String(conversation.id))!.durableId);
}

it("自动压缩与重启后仍可回读，QQ 切换新会话保留旧结果且不能跨会话读取", async () => {
  const setup = await open();
  const { runtime, faux, hostId } = setup;
  try {
    const conversation = await newConversation(runtime, hostId, "huge", {
      id: "qq_c2c_openid1",
      channel: "qq",
    });
    const request = await runCalls(conversation, faux, [
      { name: "host_exec", arguments: { host_id: hostId, command: "cat big.log" } },
    ]);
    const preview = lastResultText(request);
    const path = /res_[a-z0-9]+\.txt/.exec(preview)?.[0]!;
    const durableId = durableIdOf(runtime, conversation);

    // 自动压缩（这里触发一次真实的手动压缩任务）后引用仍然有效。
    faux.setResponses([fauxAssistantMessage("压缩摘要内容")]);
    const task = await conversation.compact(undefined, ctx);
    await runtime.harness.waitForTask(task, ctx);
    const afterCompact = await tryRead(conversation, faux, path);
    expect(afterCompact).toContain("L".repeat(100));
    expect(runtime.toolResults.listRefs(durableId)).toHaveLength(1);

    // QQ 切换到新会话（/new 轮转出 qq_c2c_<openid>::<shortId>）：旧结果保留，新会话读不到旧路径。
    const other = await newConversation(runtime, hostId, "huge", {
      id: "qq_c2c_openid1::abc12345",
      channel: "qq",
    });
    expect(existsSync(join(setup.resultDir, `${path}`))).toBe(true);
    expect(await tryRead(other, faux, path)).toContain("无法回读");
    expect(runtime.toolResults.listRefs(durableId)[0].revokedAt).toBeNull();

    await runtime.close();

    // 重启后同一会话仍能回读。
    const reopened = await open({ dir: setup.dir });
    try {
      const conv = await reopened.runtime.harness.conversation(Number(durableId) as any, ctx);
      const text = await tryRead(conv!, reopened.faux, path);
      expect(text).toContain("L".repeat(100));
    } finally {
      await reopened.runtime.close();
    }
  } finally {
    await runtime.close().catch(() => {});
  }
});

it("删除与重置立即撤销引用并回收文件，保留未受影响的历史", async () => {
  const { runtime, faux, hostId, resultDir } = await open();
  try {
    const conversation = await newConversation(runtime, hostId);
    const request = await runCalls(conversation, faux, [
      { name: "host_exec", arguments: { host_id: hostId, command: "cat one.log" } },
    ]);
    const path = /res_[a-z0-9]+\.txt/.exec(lastResultText(request))?.[0]!;
    const durableId = durableIdOf(runtime, conversation);
    const file = runtime.toolResults.listRefs(durableId)[0].path;
    expect(existsSync(file)).toBe(true);

    // 删除会话：引用立即撤销，物理文件异步回收。
    await runtime.deleteConversation(String(conversation.id));
    await expect.poll(() => existsSync(file), { timeout: 3000 }).toBe(false);
    expect(runtime.toolResults.listRefs(durableId)[0].revokedAt).not.toBeNull();

    // 重置会话：受影响轮次的引用同样撤销。
    const second = await newConversation(runtime, hostId);
    const secondRequest = await runCalls(second, faux, [
      { name: "host_exec", arguments: { host_id: hostId, command: "cat two.log" } },
    ]);
    const secondPath = /res_[a-z0-9]+\.txt/.exec(lastResultText(secondRequest))?.[0]!;
    const secondDurable = durableIdOf(runtime, second);
    const secondFile = runtime.toolResults.listRefs(secondDurable)[0].path;
    await runtime.resetConversation(String(second.id), undefined, ctx);
    await expect.poll(() => existsSync(secondFile), { timeout: 3000 }).toBe(false);
    expect(runtime.toolResults.listRefs(secondDurable)[0].revokedAt).not.toBeNull();
    expect(resultDir).toBeTruthy();
  } finally {
    await runtime.close();
  }
});

it("回退受影响轮次时撤销其引用，保留更早历史的结果", async () => {
  const { runtime, faux, hostId } = await open();
  try {
    const conversation = await newConversation(runtime, hostId);
    const first = await runCalls(conversation, faux, [
      { name: "host_exec", arguments: { host_id: hostId, command: "cat keep.log" } },
    ]);
    const keepPath = /res_[a-z0-9]+\.txt/.exec(lastResultText(first))?.[0]!;
    const durableId = durableIdOf(runtime, conversation);
    const keepRef = runtime.toolResults.listRefs(durableId)[0];

    const second = await runCalls(conversation, faux, [
      { name: "host_exec", arguments: { host_id: hostId, command: "cat drop.log" } },
    ], "第二轮");
    const dropPath = /res_[a-z0-9]+\.txt/.exec(lastResultText(second))?.[0]!;
    const dropRef = runtime.toolResults.listRefs(durableId).find((ref) => ref.path.includes(dropPath))!;
    expect(dropRef).toBeTruthy();

    // 按第二轮的用户消息回退（编辑重发/重新生成的底层操作）。
    const messages = (await runtime.getConversationMessages(String(conversation.id)))!;
    const secondUser = messages.filter((message) => message.role === "user").at(-1)!;
    await runtime.truncateConversation(String(conversation.id), secondUser.id, true);

    await expect.poll(() => existsSync(dropRef.path), { timeout: 3000 }).toBe(false);
    const refsAfter = runtime.toolResults.listRefs(durableId);
    expect(refsAfter.find((ref) => ref.id === dropRef.id)?.revokedAt).not.toBeNull();
    // 更早的结果仍然有效且可读。
    expect(refsAfter.find((ref) => ref.id === keepRef.id)?.revokedAt).toBeNull();
    expect(await tryRead(conversation, faux, keepPath)).toContain("L".repeat(100));
  } finally {
    await runtime.close();
  }
});

it("回退父会话时同步撤销子任务的结果引用，主会话也不能读取子会话文件", async () => {
  const { runtime, faux, hostId } = await open();
  try {
    const parent = await newConversation(runtime, hostId);
    const request = await runCalls(parent, faux, [
      { name: "delegate_subagent", arguments: { task: "读取主机大日志" } },
    ]);
    expect(lastResultText(request)).toBeTruthy();
    const messages = (await runtime.getConversationMessages(String(parent.id)))!;
    const spans = messages.flatMap((message) => message.trace?.spans ?? []);
    const delegateSpan = spans.find((span) => span.name === "delegate_subagent")!;
    const childDurable = String((delegateSpan.data as any).details.conversationId);

    // 子会话自己执行一次会卸载结果的调用。
    const childConversation = await runtime.harness.conversation(Number(childDurable) as any, ctx);
    const childRequest = await runCalls(childConversation!, faux, [
      { name: "host_exec", arguments: { host_id: hostId, command: "cat child.log" } },
    ]);
    const childPath = /res_[a-z0-9]+\.txt/.exec(lastResultText(childRequest))?.[0]!;
    const childRef = runtime.toolResults.listRefs(childDurable)[0];
    expect(childRef).toBeTruthy();
    expect(childRef.ownerConversationId).toBe(durableIdOf(runtime, parent));

    // 主会话不能借清理权限读取子会话文件。
    expect(await tryRead(parent, faux, childRef.path)).toContain("无法回读");

    // 回退父会话的委派轮次：子会话引用同步撤销并回收。
    const parentUser = messages.filter((message) => message.role === "user")[0]!;
    await runtime.truncateConversation(String(parent.id), parentUser.id, true);
    await expect.poll(() => existsSync(childRef.path), { timeout: 3000 }).toBe(false);
    expect(runtime.toolResults.listRefs(childDurable)[0].revokedAt).not.toBeNull();
    expect(childPath).toBeTruthy();
  } finally {
    await runtime.close();
  }
});

it("已撤销的访问权不会被迟到的写入恢复，重启后同一原调用重复处理不产生重复有效引用", async () => {
  const setup = await open();
  let conversationId = "";
  let durableId = "";
  let callId = "";
  let path = "";
  try {
    const { runtime, faux, hostId } = setup;
    const conversation = await newConversation(runtime, hostId);
    conversationId = String(conversation.id);
    durableId = durableIdOf(runtime, conversation);
    const request = await runCalls(conversation, faux, [
      { name: "host_exec", arguments: { host_id: hostId, command: "cat x.log" } },
    ]);
    path = /res_[a-z0-9]+\.txt/.exec(lastResultText(request))?.[0]!;
    callId = runtime.toolResults.listRefs(durableId)[0].callId!;

    // 同一原调用重复处理：复用已有文件，不产生重复有效引用。
    const again = runtime.toolResults.writeResult({
      conversationId: durableId,
      ownerConversationId: durableId,
      callId,
      toolName: "host_exec",
      mode: "round",
      content: "重复处理",
    });
    expect(again.ok).toBe(true);
    expect(runtime.toolResults.listRefs(durableId)).toHaveLength(1);
  } finally {
    await setup.runtime.close();
  }

  // 重启后对同一原调用重复处理：仍复用原引用，不产生重复有效引用。
  const reopened = await open({ dir: setup.dir });
  try {
    const again = reopened.runtime.toolResults.writeResult({
      conversationId: durableId,
      ownerConversationId: durableId,
      callId,
      toolName: "host_exec",
      mode: "round",
      content: "重启后重复处理",
    });
    expect(again.ok).toBe(true);
    expect(reopened.runtime.toolResults.listRefs(durableId)).toHaveLength(1);
    expect(reopened.runtime.toolResults.listRefs(durableId)[0].callId).toBe(callId);

    // 撤销后再尝试迟到写入：拒绝，不恢复访问权。
    await reopened.runtime.resetConversation(conversationId, undefined, ctx);
    const late = reopened.runtime.toolResults.writeResult({
      conversationId: durableId,
      ownerConversationId: durableId,
      callId,
      toolName: "host_exec",
      mode: "single",
      content: "迟到写入",
    });
    expect(late).toMatchObject({ ok: false, reason: "revoked" });
    expect(reopened.runtime.toolResults.listRefs(durableId)).toHaveLength(1);
    expect(reopened.runtime.toolResults.listRefs(durableId)[0].revokedAt).not.toBeNull();
    expect(path).toBeTruthy();
  } finally {
    await reopened.runtime.close();
  }

  // 重启后已撤销的访问权仍保持撤销，迟到写入仍被拒绝。
  const after = await open({ dir: setup.dir });
  try {
    const refs = after.runtime.toolResults.listRefs(durableId);
    expect(refs).toHaveLength(1);
    expect(refs[0].revokedAt).not.toBeNull();
    expect(after.runtime.toolResults.authorize(durableId, refs[0].path)).toBeUndefined();
    const late = after.runtime.toolResults.writeResult({
      conversationId: durableId,
      ownerConversationId: durableId,
      callId,
      toolName: "host_exec",
      mode: "single",
      content: "重启后的迟到写入",
    });
    expect(late).toMatchObject({ ok: false, reason: "revoked" });
    expect(after.runtime.toolResults.listRefs(durableId)).toHaveLength(1);
  } finally {
    await after.runtime.close();
  }
});

it("文件缺失时提示无法回读，不重新执行原操作", async () => {
  const { runtime, faux, hostId } = await open();
  try {
    const conversation = await newConversation(runtime, hostId);
    const request = await runCalls(conversation, faux, [
      { name: "host_exec", arguments: { host_id: hostId, command: "cat gone.log" } },
    ]);
    const ref = runtime.toolResults.listRefs(durableIdOf(runtime, conversation))[0];
    rmSync(ref.path, { force: true });
    const text = await tryRead(conversation, faux, ref.path);
    expect(text).toContain("无法回读");
    expect(text).toContain("请勿重跑原操作");
    const audit = runtime.db.listHostAuditLogs({ hostId, limit: 20 }).items;
    expect(audit).toHaveLength(1);
  } finally {
    await runtime.close();
  }
});

it("回收无引用与孤立文件，不误删有效引用或结果目录外的文件", async () => {
  const { runtime, faux, hostId, resultDir, dir } = await open();
  try {
    const conversation = await newConversation(runtime, hostId);
    await runCalls(conversation, faux, [
      { name: "host_exec", arguments: { host_id: hostId, command: "cat keep.log" } },
    ]);
    const active = runtime.toolResults.listRefs(durableIdOf(runtime, conversation))[0];
    const orphan = join(resultDir, "res_00112233445566778899aabbccddeeff.txt");
    const tmp = join(resultDir, "res_ffeeddccbbaa99887766554433221100.tmp");
    const outside = join(dir, "unrelated.txt");
    const unrelated = join(resultDir, "unrelated-notes.txt");
    writeFileSync(orphan, "orphan");
    writeFileSync(tmp, "partial");
    writeFileSync(outside, "keep me");
    writeFileSync(unrelated, "keep me too");

    const removed = runtime.toolResults.collectGarbage();
    expect(removed).toContain(orphan);
    expect(removed).toContain(tmp);
    expect(existsSync(active.path)).toBe(true);
    expect(existsSync(outside)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
  } finally {
    await runtime.close();
  }
});

it("数据库与结果目录一同恢复后可回读，只有数据库时安全降级", async () => {
  const setup = await open();
  const { runtime, faux, hostId } = setup;
  let path = "";
  let durableId = "";
  let conversationId = "";
  try {
    const conversation = await newConversation(runtime, hostId);
    conversationId = String(conversation.id);
    const request = await runCalls(conversation, faux, [
      { name: "host_exec", arguments: { host_id: hostId, command: "cat backup.log" } },
    ]);
    path = /res_[a-z0-9]+\.txt/.exec(lastResultText(request))?.[0]!;
    durableId = durableIdOf(runtime, conversation);
  } finally {
    await runtime.close();
  }

  // 备份：SQLite 与结果目录一起复制。
  const backupDir = mkdtempSync(join(tmpdir(), "memoria-backup-"));
  cpSync(setup.dbPath, join(backupDir, "memoria.db"));
  cpSync(setup.resultDir, join(backupDir, "results"), { recursive: true });

  // 完整恢复（数据库 + 结果目录）后可回读。
  rmSync(setup.dbPath, { force: true });
  rmSync(setup.resultDir, { recursive: true, force: true });
  cpSync(join(backupDir, "memoria.db"), setup.dbPath);
  cpSync(join(backupDir, "results"), setup.resultDir, { recursive: true });
  const restored = await open({ dir: setup.dir });
  try {
    const conv = await restored.runtime.harness.conversation(Number(durableId) as any, ctx);
    expect(await tryRead(conv!, restored.faux, path)).toContain("L".repeat(100));
    expect(restored.runtime.db.getConversation(conversationId)).toBeTruthy();
  } finally {
    await restored.runtime.close();
  }

  // 只有数据库（结果目录缺失）时安全降级：引用仍记录但提示无法回读。
  rmSync(setup.resultDir, { recursive: true, force: true });
  const degraded = await open({ dir: setup.dir });
  try {
    const conv = await degraded.runtime.harness.conversation(Number(durableId) as any, ctx);
    const text = await tryRead(conv!, degraded.faux, path);
    expect(text).toContain("无法回读");
    expect(text).not.toContain("L".repeat(100));
  } finally {
    await degraded.runtime.close();
  }
});

// 复验回归（工单 05）：只清理本功能拥有的文件；撤销立即生效、物理回收异步完成。
it("回收只删除本功能拥有的文件：无关文件、写入中的文件与有效引用都保留", async () => {
  const { runtime, faux, hostId, resultDir } = await open();
  try {
    const conversation = await newConversation(runtime, hostId);
    await runCalls(conversation, faux, [
      { name: "host_exec", arguments: { host_id: hostId, command: "cat keep.log" } },
    ]);
    const active = runtime.toolResults.listRefs(durableIdOf(runtime, conversation))[0];
    const ownedOrphan = join(resultDir, "res_0123456789abcdef0123456789abcdef.txt");
    const ownedTmp = join(resultDir, "res_fedcba9876543210fedcba9876543210.tmp");
    const unrelatedTxt = join(resultDir, "unrelated-notes.txt");
    const unrelatedTmp = join(resultDir, "half-written.tmp");
    for (const file of [ownedOrphan, ownedTmp, unrelatedTxt, unrelatedTmp]) writeFileSync(file, "x");

    const removed = runtime.toolResults.collectGarbage();
    expect(removed).toContain(ownedOrphan);
    expect(removed).toContain(ownedTmp);
    expect(existsSync(active.path)).toBe(true);
    expect(existsSync(unrelatedTxt)).toBe(true);
    expect(existsSync(unrelatedTmp)).toBe(true);
  } finally {
    await runtime.close();
  }
});

it("撤销立即生效，物理回收异步完成", async () => {
  const { runtime, faux, hostId } = await open();
  try {
    const conversation = await newConversation(runtime, hostId);
    await runCalls(conversation, faux, [
      { name: "host_exec", arguments: { host_id: hostId, command: "cat drop.log" } },
    ]);
    const durableId = durableIdOf(runtime, conversation);
    const ref = runtime.toolResults.listRefs(durableId)[0];
    expect(ref.revokedAt).toBeNull();

    await runtime.truncateConversation(String(conversation.id), String(conversation.id) && (await firstUserMessageId(runtime, conversation)), true);
    // 撤销立即生效：引用马上失效，知道路径也读不到。
    expect(runtime.toolResults.authorize(durableId, ref.path)).toBeUndefined();
    expect(await tryRead(conversation, faux, ref.path)).toContain("无法回读");
    // 物理回收异步完成：稍后文件消失。
    await expect.poll(() => existsSync(ref.path), { timeout: 3000 }).toBe(false);
  } finally {
    await runtime.close();
  }
});

/** 同一会话三条并行结果：单条、整轮与恢复生成的每条有效引用都关联原结果条目。 */
it("单条、整轮与恢复生成的每条有效引用都绑定到原结果条目，重启后对应关系仍保留", async () => {
  const setup = await open();
  const { runtime, faux, hostId } = setup;
  let durableId = "";
  let entryIdsByCall = new Map<string, number>();
  try {
    const kb = runtime.db.createKB({ name: "资料库" });
    const docs = {
      a: await runtime.pipeline.ingest({ kbId: kb.id, filename: "a.md", contentBuffer: Buffer.from(`甲${"A".repeat(60_000)}`) }),
      b: await runtime.pipeline.ingest({ kbId: kb.id, filename: "b.md", contentBuffer: Buffer.from(`乙${"B".repeat(90_000)}`) }),
      c: await runtime.pipeline.ingest({ kbId: kb.id, filename: "c.md", contentBuffer: Buffer.from(`丙${"C".repeat(80_000)}`) }),
    };
    const conversation = await newConversation(runtime, hostId, "huge");
    durableId = durableIdOf(runtime, conversation);
    // 为让会话能看到知识库，补充作用域。
    await runtime.configureConversation(String(conversation.id), { scope: { kbIds: [kb.id] } });
    await runCalls(conversation, faux, [
      { name: "kb_read", arguments: { doc_id: docs.a.doc_id, max_chars: 60_000 - 7 } },
      { name: "kb_read", arguments: { doc_id: docs.b.doc_id, max_chars: 90_000 - 7 } },
      { name: "kb_read", arguments: { doc_id: docs.c.doc_id, max_chars: 80_000 - 7 } },
    ]);
    const refs = runtime.toolResults.listRefs(durableId);
    expect(refs).toHaveLength(1);
    expect(refs[0].mode).toBe("round");
    expect(refs[0].entryId).not.toBeNull();

    // 该条目确实是这条调用的结果条目。
    const rows = runtime.db.raw
      .prepare("SELECT id, record FROM entries WHERE conversation_id = ?")
      .all(durableId) as Array<{ id: number; record: string }>;
    const entry = rows.find((row) => row.id === refs[0].entryId)!;
    const message = JSON.parse(entry.record).model?.[0];
    expect(message?.toolCallId).toBe(refs[0].callId);
    expect(String(message?.toolName)).toBe("kb_read");

    // 单条卸载（超过 100,000 字符）同样绑定到原结果条目。
    const big = await runtime.pipeline.ingest({
      kbId: kb.id,
      filename: "big.md",
      contentBuffer: Buffer.from(`大${"D".repeat(120_000)}`),
    });
    await runCalls(conversation, faux, [
      { name: "kb_read", arguments: { doc_id: big.doc_id, max_chars: 120_000 } },
    ]);
    const singleRef = runtime.toolResults.listRefs(durableId).find((ref) => ref.mode === "single")!;
    expect(singleRef.entryId).not.toBeNull();

    // 恢复生成（整轮替换缺失）补齐的引用也绑定到原结果条目。
    const extra = await runtime.pipeline.ingest({
      kbId: kb.id,
      filename: "e.md",
      contentBuffer: Buffer.from(`戊${"E".repeat(80_000)}`),
    });
    const beforeRecovery = new Set(runtime.toolResults.listRefs(durableId).map((ref) => ref.id));
    runtime.toolResults.simulate.skipEdit = true;
    await runCalls(conversation, faux, [
      { name: "kb_read", arguments: { doc_id: docs.a.doc_id, max_chars: 80_000 - 7 } },
      { name: "kb_read", arguments: { doc_id: docs.c.doc_id, max_chars: 80_000 - 7 } },
      { name: "kb_read", arguments: { doc_id: extra.doc_id, max_chars: 80_000 - 7 } },
    ]);
    runtime.toolResults.simulate.skipEdit = false;
    const recoveryRef = runtime.toolResults.listRefs(durableId).find((ref) => !beforeRecovery.has(ref.id))!;
    expect(recoveryRef).toBeTruthy();
    expect(recoveryRef.entryId).not.toBeNull();
    entryIdsByCall = new Map(runtime.toolResults.listRefs(durableId).map((ref) => [ref.callId!, ref.entryId!]));
  } finally {
    await runtime.close();
  }

  // 重启后引用与结果条目的对应关系仍然有效，且回读仍被授权。
  const reopened = await open({ dir: setup.dir });
  try {
    const refs = reopened.runtime.toolResults.listRefs(durableId);
    expect(refs.length).toBeGreaterThanOrEqual(3);
    for (const ref of refs) {
      expect(ref.entryId).toBe(entryIdsByCall.get(ref.callId!));
      expect(ref.entryId).not.toBeNull();
    }
  } finally {
    await reopened.runtime.close();
  }
});

async function firstUserMessageId(runtime: MemoriaAgentRuntime, conversation: Conversation): Promise<string> {
  const messages = (await runtime.getConversationMessages(String(conversation.id))) ?? [];
  return messages.find((message) => message.role === "user")!.id;
}

// 第二次复验回归（工单 05）：单条已卸载的引用在整轮钩子或绑定失败后仍补齐原结果条目绑定。
async function askPlain(
  conversation: Conversation,
  faux: FauxProviderHandle,
  user: string,
): Promise<string> {
  let captured: any[] = [];
  faux.setResponses([
    ({ messages }) => {
      captured = messages as any[];
      return fauxAssistantMessage("继续完成");
    },
  ]);
  const task = await conversation.submit({ type: "input", content: user }, ctx);
  const settled = await task.wait(ctx);
  expect(settled.status).toBe("done");
  return JSON.stringify(captured.map(messageText));
}

it("单条已卸载时整轮钩子或绑定失败的引用在追问与重启后仍补齐原结果条目，且不复活已撤销访问", async () => {
  for (const fault of ["failAfterTools", "failBind"] as const) {
    const setup = await open();
    let durableId = "";
    let conversationId = "";
    let refId = "";
    let boundEntryId: number | null = null;
    try {
      const kb = setup.runtime.db.createKB({ name: "资料库" });
      const doc = await setup.runtime.pipeline.ingest({
        kbId: kb.id,
        filename: "a.md",
        contentBuffer: Buffer.from("A".repeat(150_000)),
      });
      const { conversation, summary } = await setup.runtime.createConversation({
        modelProvider: "faux",
        modelId: "huge",
        scope: { kbIds: [kb.id] },
      });
      conversationId = summary.id;
      durableId = String(summary.durableId);
      (setup.runtime.toolResults.simulate as any)[fault] = true;
      await runCalls(conversation, setup.faux, [
        { name: "kb_read", arguments: { doc_id: doc.doc_id, max_chars: 150_000 } },
      ]);
      (setup.runtime.toolResults.simulate as any)[fault] = false;
      const initialRefs = setup.runtime.toolResults.listRefs(durableId);
      expect(initialRefs, fault).toHaveLength(1);
      expect(initialRefs[0].mode, fault).toBe("single");
      refId = initialRefs[0].id;

      // 正常追问：复核时补齐原结果条目绑定。
      await askPlain(conversation, setup.faux, "继续排查");
      const refs = setup.runtime.toolResults.listRefs(durableId);
      expect(refs, fault).toHaveLength(1);
      expect(refs[0].entryId, fault).not.toBeNull();
      boundEntryId = refs[0].entryId;
      const entries = setup.runtime.db.raw
        .prepare("SELECT id, record FROM entries WHERE conversation_id = ?")
        .all(durableId) as Array<{ id: number; record: string }>;
      const bound = entries.find((entry) => entry.id === boundEntryId)!;
      const boundMessage = JSON.parse(bound.record).model?.[0];
      expect(boundMessage?.toolCallId, fault).toBe(refs[0].callId);
      expect(String(boundMessage?.toolName), fault).toBe("kb_read");
      const toolEntry = JSON.parse(bound.record);
      expect(toolEntry.kind).toBe("pi.tool-result");
    } finally {
      await setup.runtime.close();
    }

    // 重启后绑定仍在，且没有重复引用。
    const reopened = await open({ dir: setup.dir });
    try {
      const conv = await reopened.runtime.harness.conversation(Number(durableId) as any, ctx);
      await askPlain(conv!, reopened.faux, "重启后再问");
      const refs = reopened.runtime.toolResults.listRefs(durableId);
      expect(refs, fault).toHaveLength(1);
      expect(refs[0].id).toBe(refId);
      expect(refs[0].entryId).toBe(boundEntryId);

      // 撤销后再次追问并重启：已撤销的访问权不得复活，也不会补出新引用。
      await reopened.runtime.resetConversation(conversationId, undefined, ctx);
      const revoked = reopened.runtime.toolResults.listRefs(durableId);
      expect(revoked[0].revokedAt).not.toBeNull();
      await askPlain(conv!, reopened.faux, "撤销后再问");
      expect(reopened.runtime.toolResults.authorize(durableId, revoked[0].path)).toBeUndefined();
    } finally {
      await reopened.runtime.close();
    }
    const again = await open({ dir: setup.dir });
    try {
      const conv = await again.runtime.harness.conversation(Number(durableId) as any, ctx);
      await askPlain(conv!, again.faux, "再次重启");
      const refs = again.runtime.toolResults.listRefs(durableId);
      expect(refs, fault).toHaveLength(1);
      expect(refs[0].revokedAt).not.toBeNull();
      expect(again.runtime.toolResults.authorize(durableId, refs[0].path)).toBeUndefined();
    } finally {
      await again.runtime.close();
    }
  }
});

// 复验回归（工单 05）：按助手消息回退时，被连带删除的更早条目对应的待恢复替换必须一并清理。
it("按助手消息回退撤销该轮引用并清理其待恢复替换，保留更早轮次的结果", async () => {
  const setup = await open();
  const { runtime, faux, hostId } = setup;
  try {
    const kb = runtime.db.createKB({ name: "资料库" });
    const docs = {
      a: await runtime.pipeline.ingest({ kbId: kb.id, filename: "a.md", contentBuffer: Buffer.from(`甲${"A".repeat(60_000)}`) }),
      b: await runtime.pipeline.ingest({ kbId: kb.id, filename: "b.md", contentBuffer: Buffer.from(`乙${"B".repeat(90_000)}`) }),
      c: await runtime.pipeline.ingest({ kbId: kb.id, filename: "c.md", contentBuffer: Buffer.from(`丙${"C".repeat(80_000)}`) }),
    };
    const { conversation, summary } = await runtime.createConversation({
      modelProvider: "faux",
      modelId: "huge",
      scope: { kbIds: [kb.id], hostIds: [hostId] },
    });
    const durableId = String(summary.durableId);

    await runCalls(conversation, faux, [
      { name: "host_exec", arguments: { host_id: hostId, command: "cat keep.log" } },
    ]);
    const keepRef = runtime.toolResults.listRefs(durableId)[0];
    expect(keepRef).toBeTruthy();

    // 第二轮整轮卸载，但替换记录提交失败：留下待补交的替换记录。
    runtime.toolResults.simulate.failCommit = true;
    await runCalls(
      conversation,
      faux,
      [
        { name: "kb_read", arguments: { doc_id: docs.a.doc_id, max_chars: 60_000 - 7 } },
        { name: "kb_read", arguments: { doc_id: docs.b.doc_id, max_chars: 90_000 - 7 } },
        { name: "kb_read", arguments: { doc_id: docs.c.doc_id, max_chars: 80_000 - 7 } },
      ],
      "第二轮",
    );
    runtime.toolResults.simulate.failCommit = false;
    expect(runtime.toolResults.listPendingReplacements(durableId).length).toBeGreaterThan(0);
    const round2Refs = runtime.toolResults.listRefs(durableId).filter((ref) => ref.id !== keepRef.id);
    expect(round2Refs.length).toBeGreaterThan(0);

    // 按助手消息回退（重新生成的底层操作）：该轮引用与待恢复替换一并失效。
    const messages = (await runtime.getConversationMessages(String(conversation.id)))!;
    const lastAssistant = messages.filter((message) => message.role === "assistant").at(-1)!;
    await runtime.truncateConversation(String(conversation.id), lastAssistant.id, true);

    const refsAfter = runtime.toolResults.listRefs(durableId);
    for (const ref of round2Refs) {
      expect(refsAfter.find((row) => row.id === ref.id)?.revokedAt, ref.id).not.toBeNull();
    }
    expect(refsAfter.find((row) => row.id === keepRef.id)?.revokedAt).toBeNull();
    expect(runtime.toolResults.listPendingReplacements(durableId)).toHaveLength(0);
  } finally {
    await runtime.close();
  }
});

it("部分历史回退同样撤销受影响轮次的引用，保留更早历史的结果", async () => {
  const { runtime, faux, hostId } = await open();
  try {
    const conversation = await newConversation(runtime, hostId);
    const durableId = durableIdOf(runtime, conversation);
    await runCalls(conversation, faux, [
      { name: "host_exec", arguments: { host_id: hostId, command: "cat keep.log" } },
    ]);
    const keepRef = runtime.toolResults.listRefs(durableId)[0];
    await runCalls(
      conversation,
      faux,
      [{ name: "host_exec", arguments: { host_id: hostId, command: "cat drop.log" } }],
      "第二轮",
    );
    const dropRef = runtime.toolResults.listRefs(durableId).find((ref) => ref.id !== keepRef.id)!;
    expect(dropRef).toBeTruthy();

    const messages = (await runtime.getConversationMessages(String(conversation.id)))!;
    const secondUser = messages.filter((message) => message.role === "user").at(-1)!;
    await runtime.truncateConversation(String(conversation.id), secondUser.id, false);

    await expect.poll(() => existsSync(dropRef.path), { timeout: 3000 }).toBe(false);
    const refsAfter = runtime.toolResults.listRefs(durableId);
    expect(refsAfter.find((ref) => ref.id === dropRef.id)?.revokedAt).not.toBeNull();
    expect(refsAfter.find((ref) => ref.id === keepRef.id)?.revokedAt).toBeNull();
  } finally {
    await runtime.close();
  }
});

// 自动压缩（供应商溢出触发）后引用仍有效，重启后仍可回读。
it("自动压缩后仍可回读，重启后引用保持有效", async () => {
  const setup = await open();
  let durableId = "";
  let path = "";
  try {
    const { runtime, faux, hostId } = setup;
    const { conversation, summary } = await runtime.createConversation({
      modelProvider: "faux",
      modelId: "small",
      scope: { hostIds: [hostId] },
    });
    durableId = String(summary.durableId);
    const request = await runCalls(conversation, faux, [
      { name: "host_exec", arguments: { host_id: hostId, command: "cat big.log" } },
    ]);
    path = /res_[a-z0-9]+\.txt/.exec(lastResultText(request))?.[0]!;

    faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "Your input exceeds the context window" }),
      fauxAssistantMessage("溢出摘要"),
      fauxAssistantMessage("恢复完成"),
    ]);
    const task = await conversation.submit({ type: "input", content: "继续排查" }, ctx);
    expect((await task.wait(ctx)).status).toBe("done");
    const view = await conversation.context(ctx);
    expect(view.head?.data).toMatchObject({ reason: "overflow" });
    expect(runtime.toolResults.listRefs(durableId)[0].revokedAt).toBeNull();
    expect(runtime.toolResults.authorize(durableId, path)).toBeTruthy();
    expect(await tryRead(conversation, faux, path)).toContain("L".repeat(100));
  } finally {
    await setup.runtime.close();
  }

  const reopened = await open({ dir: setup.dir });
  try {
    const conv = await reopened.runtime.harness.conversation(Number(durableId) as any, ctx);
    expect(await tryRead(conv!, reopened.faux, path)).toContain("L".repeat(100));
  } finally {
    await reopened.runtime.close();
  }
});

it("中止的轮次回退后立即撤销引用，迟到写入不复活且文件被回收", async () => {
  const { runtime, faux, hostId } = await open();
  try {
    const conversation = await newConversation(runtime, hostId);
    const durableId = durableIdOf(runtime, conversation);
    let hold!: () => void;
    const held = new Promise<void>((resolve) => {
      hold = resolve;
    });
    let calls = 0;
    const respond: FauxResponseFactory = async () => {
      calls += 1;
      if (calls === 1) {
        return fauxAssistantMessage(
          fauxToolCall("host_exec", { host_id: hostId, command: "cat big.log" }),
          { stopReason: "toolUse" },
        );
      }
      await held;
      return fauxAssistantMessage("已处理");
    };
    faux.setResponses(Array.from({ length: 6 }, () => respond));
    const task = await conversation.submit({ type: "input", content: "排查" }, ctx);
    await expect.poll(() => runtime.toolResults.listRefs(durableId).length, { timeout: 5000 }).toBe(1);
    const ref = runtime.toolResults.listRefs(durableId)[0];

    // 工具结果已卸载后中止本次生成。
    const aborting = runtime.abortConversation(String(conversation.id));
    hold();
    await aborting;
    expect((await task.wait(ctx)).status).toBe("unanswered");

    // 回退到用户消息：引用立即撤销，迟到写入被拒绝，文件异步回收。
    const messages = (await runtime.getConversationMessages(String(conversation.id)))!;
    const user = messages.filter((message) => message.role === "user")[0]!;
    await runtime.truncateConversation(String(conversation.id), user.id, true);
    expect(runtime.toolResults.authorize(durableId, ref.path)).toBeUndefined();
    const late = runtime.toolResults.writeResult({
      conversationId: durableId,
      ownerConversationId: durableId,
      callId: ref.callId!,
      toolName: "host_exec",
      mode: "round",
      content: "迟到写入",
    });
    expect(late).toMatchObject({ ok: false, reason: "revoked" });
    expect(runtime.toolResults.listRefs(durableId)).toHaveLength(1);
    expect(runtime.toolResults.listRefs(durableId)[0].revokedAt).not.toBeNull();
    await expect.poll(() => existsSync(ref.path), { timeout: 3000 }).toBe(false);
  } finally {
    await runtime.close();
  }
});
