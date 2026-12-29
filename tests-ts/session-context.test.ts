import { afterEach, beforeEach, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxProviderHandle, type FauxResponseFactory,
} from "@earendil-works/pi-ai/providers/faux";
import {
  AssistantEntry, CompactionEntry, UserEntry, type Conversation, type EntryDraft, type EntryId,
} from "@earendil-works/pi-durable";
import { MemoriaAgentRuntime } from "../src/agent/runtime.ts";
import { createApp } from "../src/server/app.ts";

let runtime: MemoriaAgentRuntime;
let faux: FauxProviderHandle;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  faux = fauxProvider({
    provider: "faux",
    models: [{ id: "wide", contextWindow: 128_000 }, { id: "small", contextWindow: 8_000 }],
  });
  runtime = await MemoriaAgentRuntime.create({ dbPath: ":memory:", customProviders: [faux.provider] });
  app = createApp(runtime);
});

afterEach(async () => {
  await runtime.close();
});

async function request(path: string, method = "GET", body?: unknown) {
  const res = await app.request(`/api/${path}`, { method, body: JSON.stringify(body) });
  expect(res.ok).toBe(true);
  return await res.json() as any;
}

const model = { modelProvider: "faux", modelId: "wide" };

async function write(conversation: Conversation, entry: EntryDraft) {
  const submission = await conversation.submit({ type: "write", entry }, ctx);
  const settled = await submission.wait(ctx);
  if (settled.status !== "done") throw new Error(settled.reason);
  return settled.entry;
}

function writeAnswer(conversation: Conversation, content: string, totalTokens: number) {
  const message = fauxAssistantMessage(content);
  const answer = { ...message, usage: { ...message.usage, totalTokens } };
  return write(conversation, { kind: AssistantEntry.kind, model: [answer] });
}

function writeUser(conversation: Conversation, content: string) {
  return write(conversation, { kind: UserEntry.kind, model: [{ role: "user", content, timestamp: Date.now() }] });
}

function writeSummary(conversation: Conversation, head: EntryId, timestamp: number) {
  return write(conversation, {
    kind: CompactionEntry.kind,
    head,
    data: { reason: "threshold" },
    model: [{ role: "user", content: "SUMMARY", timestamp }],
  });
}

it("新会话、详情与列表返回当前窗口，改用小模型只影响对应会话", async () => {
  const first = await request("conversations", "POST", model);
  expect(first.contextUsage).toEqual({
    usedTokens: 0,
    contextWindow: 128_000,
    estimated: true,
    compactionCount: 0,
    lastCompactedAt: null,
    status: "idle",
    history: [],
  });
  const second = await request("conversations", "POST", model);
  const updated = await request(`conversations/${first.id}`, "PATCH", { modelId: "small" });
  expect(updated.contextUsage).toEqual({ ...first.contextUsage, contextWindow: 8_000 });
  expect((await request(`agent-sessions/${first.id}`)).contextUsage).toEqual(updated.contextUsage);
  expect(await request("conversations")).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: first.id, contextUsage: expect.objectContaining({ contextWindow: 8_000 }) }),
    expect.objectContaining({ id: second.id, contextUsage: expect.objectContaining({ contextWindow: 128_000 }) }),
  ]));
});

it("用最近一次有效模型读数加后续消息，不累计计费，换小窗口仍保留超额读数", async () => {
  const { summary, conversation } = await runtime.createConversation(model);
  const path = `conversations/${summary.id}`;
  await writeUser(conversation, "第一问");
  await writeAnswer(conversation, "一", 7_000);
  await writeUser(conversation, "第二问");
  await writeAnswer(conversation, "二", 9_000);
  expect((await request(path)).contextUsage.usedTokens).toBe(9_000);
  await writeUser(conversation, "1234567");
  expect((await request(path)).contextUsage.usedTokens).toBe(9_002);
  expect((await request("agent-sessions"))[0].contextUsage.usedTokens).toBe(9_002);
  expect((await request(path, "PATCH", { modelId: "small" })).contextUsage).toMatchObject({
    usedTokens: 9_002, contextWindow: 8_000,
  });
});

it("仅统计生效的摘要，重算保留原文而不沿用旧用量，按生效顺序返回历史", async () => {
  const { summary, conversation } = await runtime.createConversation(model);
  const other = await runtime.createConversation(model);
  const path = `conversations/${summary.id}`;
  await writeUser(conversation, "1234567");
  expect((await request(path)).contextUsage.usedTokens).toBe(2);
  const kept = await writeUser(conversation, "abc");
  await writeAnswer(conversation, "def", 700);
  await writeUser(other.conversation, "交错写入");
  const first = await writeSummary(conversation, kept, 1_000);
  expect((await request(path)).contextUsage.usedTokens).toBe(4);
  const next = await writeUser(conversation, "1234567");
  const second = await writeSummary(conversation, next, 2_000);
  const usage = (await request(path)).contextUsage;
  expect(usage).toMatchObject({
    compactionCount: 2,
    lastCompactedAt: "1970-01-01T00:00:02.000Z",
    usedTokens: 4,
    history: [
      { entryId: first, createdAt: "1970-01-01T00:00:01.000Z", beforeTokens: 700, afterTokens: 4 },
      { entryId: second, createdAt: "1970-01-01T00:00:02.000Z", beforeTokens: 6, afterTokens: 4 },
    ],
  });
  expect(JSON.stringify(usage)).not.toContain("SUMMARY");
  const list = await request("conversations");
  const { history, ...compact } = usage;
  expect(list.find((s: any) => s.id === summary.id).contextUsage).toEqual(compact);
  expect(list.find((s: any) => s.id === other.summary.id).contextUsage.compactionCount).toBe(0);
});

it("压缩保留完整聊天和原始推理记录，后续请求不再列出被摘要替换的原文，重置仍清空旧聊天", async () => {
  const { summary, conversation } = await runtime.createConversation(model);
  const path = `conversations/${summary.id}`;
  await writeUser(conversation, "早期问题");
  await writeAnswer(conversation, "早期回答", 1_000);
  const kept = await writeUser(conversation, "最近问题");
  await writeSummary(conversation, kept, Date.now());
  await writeAnswer(conversation, "压缩后回答", 100);
  const messages = await request(`${path}/messages`);
  expect(messages.map((message: any) => message.content)).toEqual([
    "早期问题", "早期回答", "最近问题", "压缩后回答",
  ]);
  expect(messages[1].trace.spans[0].data.input).toEqual([{ role: "user", content: "早期问题" }]);
  expect(messages[3].trace.spans[0].data.input).toEqual([{ role: "user", content: "最近问题" }]);
  expect((await request(path)).contextUsage.usedTokens).toBe(100);
  await conversation.reset(undefined, ctx);
  expect(await request(`${path}/messages`)).toEqual([]);
  expect((await request(path)).contextUsage).toMatchObject({ usedTokens: 0, compactionCount: 0, history: [] });
});

async function longConversation(tokens: number) {
  const { summary, conversation } = await runtime.createConversation(model);
  await writeUser(conversation, "保留在聊天中的早期原文");
  await writeUser(conversation, "x".repeat(120_000));
  await writeAnswer(conversation, "已完成", tokens);
  return { path: `conversations/${summary.id}`, conversation };
}

it("首条输入已溢出且没有可压缩历史时，提示切换模型并隐藏上游原文", async () => {
  const { summary } = await runtime.createConversation(model);
  const path = `conversations/${summary.id}`;
  faux.setResponses([
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "context_length_exceeded: private-input" }),
  ]);
  const result = await request(`${path}/submit`, "POST", { ...model, wait: true, content: "继续" });
  expect(result.status).toBe("unanswered");
  const { contextUsage } = await request(path);
  expect(contextUsage).toMatchObject({
    status: "blocked", error: expect.stringMatching(/超出.*窗口.*切换/), history: [],
  });
  expect(contextUsage.error).not.toContain("private-input");
});

it("模型溢出后压缩与生成都失败才阻塞，重试成功后解除，失败不计入历史", async () => {
  const { path } = await longConversation(50_000);
  faux.setResponses([
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "context_length_exceeded" }),
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "private-payload" }),
    fauxAssistantMessage("恢复成功"),
  ]);
  const submit = () => request(`${path}/submit`, "POST", { ...model, wait: true, content: "继续" });
  const first = await submit();
  expect(first.status).toBe("unanswered");
  expect(first.conversation.contextUsage).toMatchObject({
    status: "blocked", error: expect.stringMatching(/超出.*窗口.*压缩/), compactionCount: 0,
  });
  const detail = await request(path);
  expect(detail.contextUsage).toEqual(first.conversation.contextUsage);
  expect(JSON.stringify(detail)).not.toContain("private-payload");
  const second = await submit();
  expect(second.status).toBe("done");
  expect(second.conversation.contextUsage.status).toBe("idle");
  expect(second.conversation.contextUsage.error).toBeUndefined();
});

function delaySummary(
  summary: ReturnType<typeof fauxAssistantMessage>,
  replies = [fauxAssistantMessage("普通回复")],
) {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const reply: FauxResponseFactory = async ({ messages }) => {
    if (messages.some((msg) => msg.role === "user" && msg.content === "继续")) return replies.shift()!;
    await pending;
    return summary;
  };
  faux.setResponses(Array.from({ length: replies.length + 1 }, () => reply));
  return release;
}

it("工具调用后才结束的后台压缩失败仍可查，继续聊天不受阻且重置后清除", async () => {
  const { path, conversation } = await longConversation(96_000);
  const release = delaySummary(
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "secret-key" }),
    [fauxAssistantMessage(fauxToolCall("kb_search", { query: "资料" }), { stopReason: "toolUse" }), fauxAssistantMessage("普通回复")],
  );
  faux.appendResponses([fauxAssistantMessage("下一轮")]);
  const submit = () => request(`${path}/submit`, "POST", { ...model, wait: true, content: "继续" });
  try {
    const first = await submit();
    expect(first.status).toBe("done");
    expect(first.conversation.contextUsage.status).toBe("compacting");
  } finally {
    release();
  }
  await expect.poll(async () => (await request(path)).contextUsage.status).toBe("background_failed");
  const detail = await request(path);
  expect(detail.contextUsage).toMatchObject({ error: expect.stringMatching(/压缩/), history: [] });
  expect(JSON.stringify(detail)).not.toContain("secret-key");
  const second = await submit();
  expect(second.status).toBe("done");
  expect(second.conversation.contextUsage.status).toBe("background_failed");
  await conversation.reset(undefined, ctx);
  expect((await request(path)).contextUsage.status).toBe("idle");
});

it("普通回复已结束时重连事件流仍能收到后台压缩结束，快照和增量均不下发摘要正文", async () => {
  const { path } = await longConversation(96_000);
  const release = delaySummary(fauxAssistantMessage("PRIVATE_SUMMARY"));
  const events = `/api/${path}/events`;
  let snapshot: string;
  let deltas: string;
  try {
    await request(`${path}/submit`, "POST", { ...model, wait: true, content: "继续" });
    const stream = (await app.request(events)).body!.pipeThrough(new TextDecoderStream()).getReader();
    snapshot = (await stream.read()).value!;
    release();
    deltas = "";
    for (;;) {
      const chunk = await stream.read();
      if (chunk.done) break;
      deltas += chunk.value;
    }
  } finally {
    release();
  }
  expect(JSON.parse(snapshot.split("data: ")[1]).conversation.contextUsage.status).toBe("compacting");
  expect(deltas).toContain("event: compaction_end");
  expect(deltas).not.toContain("PRIVATE_SUMMARY");
  const refreshed = await request(path);
  expect(refreshed.contextUsage).toMatchObject({ status: "idle", compactionCount: 1 });
  expect((await (await app.request(events)).text()).includes("PRIVATE_SUMMARY")).toBe(false);
});

it("慢客户端积压后收到的替换快照与首帧使用相同结构，保留在途压缩", async () => {
  const { path, conversation } = await longConversation(96_000);
  const release = delaySummary(fauxAssistantMessage("PRIVATE_SUMMARY"));
  let response: Response;
  try {
    await request(`${path}/submit`, "POST", { ...model, wait: true, content: "继续" });
    response = await app.request(`/api/${path}/events`);
    // 暂缓读取，让事件堆积到引擎用快照代替增量。
    for (let i = 0; i < 120; i++) await writeUser(conversation, `排队消息 ${i}`);
  } finally {
    release();
  }
  const text = await response.text();
  const snapshots = text.split("\n").filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6))).filter((event) => event.type === "snapshot");
  expect(snapshots.length).toBeGreaterThan(1);
  for (const event of snapshots) {
    expect(event.snapshot?.compactions).toHaveLength(1);
  }
  expect(text).not.toContain("PRIVATE_SUMMARY");
});
