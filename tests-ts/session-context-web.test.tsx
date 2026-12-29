// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ContextUsage } from "../shared/context-usage.ts";
import {
  buttonByText, cleanupHarness, click, clickByVisibleText, container, flush, messageLog, mount, submitMainForm,
  typeInto, waitFor,
} from "./helpers/agentic-chat-harness.tsx";

const usage: ContextUsage = {
  usedTokens: 32_000, contextWindow: 128_000, estimated: true,
  compactionCount: 0, lastCompactedAt: null, status: "idle",
};
const primary = {
  id: "s1", title: "调研", modelProvider: "local", modelId: "wide", contextUsage: usage,
};
const secondary = {
  id: "s2", title: "诊断", modelProvider: "local", modelId: "small",
  contextUsage: { ...usage, usedTokens: 14_400, contextWindow: 16_000 },
};
const models = [
  { provider: "local", providerName: "本地", modelId: "wide", name: "wide", contextWindow: 128_000 },
  { provider: "local", providerName: "本地", modelId: "small", name: "small", contextWindow: 16_000 },
];

type RequestHandler = (url: string, init?: RequestInit) => Response | undefined | Promise<Response | undefined>;

function openChat(handle?: RequestHandler) {
  const sessions = [primary, secondary, { id: "s3", title: "旧会话" }];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const response = await handle?.(url, init);
    if (response) return response;
    if (url === "/api/settings") return Response.json({ default_provider: "local", llm_model: "wide" });
    if (url === "/api/conversations") return Response.json(sessions);
    const session = sessions.find((row) => url === `/api/conversations/${row.id}`);
    return Response.json(session ?? []);
  });
  mount("/agentic-chat/s1");
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(async () => {
  await cleanupHarness();
  vi.unstubAllGlobals();
});

it("列表按各自窗口展示占用，输入区和明细随会话切换，旧会话不沿用上一条读数", async () => {
  openChat();
  expect(await waitFor(() => container.textContent!.includes("调研"))).toBe(true);
  expect([...container.querySelectorAll('[role="meter"]')].map((el) => el.getAttribute("aria-valuenow")))
    .toEqual(["25", "90"]);
  await click(buttonByText("25%"));
  const details = container.querySelector('[role="dialog"]')!.textContent!;
  for (const text of ["上下文占用", "25%", "估算", "32,000", "128,000", "剩余", "96,000", "wide", "自动压缩", "0 次"]) {
    expect(details).toContain(text);
  }
  await clickByVisibleText("诊断");
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  await click(buttonByText("90%"));
  expect(container.querySelector('[role="dialog"]')!.textContent).toContain("14,400");
  await clickByVisibleText("旧会话");
  expect(container.querySelector("form")!.textContent).not.toContain("%");
});

it("刷新后按条目顺序在原文间标记生效的压缩，详情中可展开全部记录", async () => {
  const history = [
    { entryId: 23, createdAt: "2026-07-14T03:00:00Z", beforeTokens: 98_000, afterTokens: 13_000 },
    { entryId: 100, createdAt: "2026-07-14T04:30:00Z", beforeTokens: 99_000, afterTokens: 21_000 },
  ];
  openChat((url) => {
    if (url === "/api/conversations/s1/messages") return Response.json([
      { id: "msg_11", entry_id: 11, session_id: "s1", role: "user", content: "初始问题" },
      { id: "msg_90", entry_id: 90, session_id: "s1", role: "assistant", content: "早期回答" },
    ]);
    if (url === "/api/conversations/s1") return Response.json({
      ...primary, contextUsage: { ...usage, compactionCount: 2, lastCompactedAt: history[1].createdAt, history },
    });
  });
  expect(await waitFor(() => messageLog()!.textContent!.includes("早期回答"))).toBe(true);
  expect(messageLog()!.textContent).toMatch(/初始问题.*上下文已压缩.*98,000 → 13,000.*早期回答.*99,000 → 21,000/);
  await click(buttonByText("25%"));
  const panel = container.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(panel.textContent).toContain("2 次");
  expect(panel.querySelector("time")?.dateTime).toBe(history[1].createdAt);
  await clickByVisibleText("压缩记录", panel);
  expect(panel.textContent).toMatch(/98,000 → 13,000.*99,000 → 21,000/);
});

it("切换小窗口时即使保存尚未完成也按新容量计算超额占用和剩余", async () => {
  const patch = Promise.withResolvers<Response>();
  openChat((url, init) => {
    if (url === "/api/models/available") return Response.json(models);
    if (init?.method === "PATCH") return patch.promise;
  });
  expect(await waitFor(() => Boolean(buttonByText("25%")))).toBe(true);
  await click(container.querySelector('[title="选择会话模型"]'));
  await clickByVisibleText("small", document.body);
  await click(buttonByText("200%"));
  const panel = container.querySelector('[role="dialog"]')!;
  expect(panel.textContent).toContain("small");
  expect(panel.textContent).toContain("16,000");
  expect(panel.textContent).toContain("剩余可用0");
  patch.resolve(Response.json({ ...primary, modelId: "small", contextUsage: { ...usage, contextWindow: 16_000 } }));
});

it("压缩提示随事件出现，生成结束后可继续发送，并自动刷新延迟生效的压缩", async () => {
  let push!: (type: string) => void;
  const stream = new ReadableStream({
    start(controller) {
      push = (type) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type })}\n\n`));
    },
  });
  let current = primary;
  openChat((url) => {
    if (url === "/api/conversations/s1/submit") return Response.json({ conversation: primary, submissionId: 5 });
    if (url === "/api/conversations/s1/events") return new Response(stream);
    if (url === "/api/conversations/s1") return Response.json(current);
  });
  expect(await waitFor(() => Boolean(buttonByText("25%")))).toBe(true);
  await typeInto(container.querySelector("textarea")!, "继续");
  await submitMainForm();
  push("compaction_start");
  const busy = () => messageLog()!.textContent!.includes("正在压缩上下文");
  expect(await waitFor(busy, 1000)).toBe(true);

  current = { ...primary, contextUsage: { ...usage, status: "compacting" } };
  push("run_end");
  expect(await waitFor(() => Boolean(container.querySelector('[title="发送消息"]')))).toBe(true);
  await typeInto(container.querySelector("textarea")!, "新问题");
  expect(container.querySelector<HTMLButtonElement>('[title="发送消息"]')!.disabled).toBe(false);
  expect(busy()).toBe(true);
  let visibleAtBottom = "";
  Element.prototype.scrollIntoView = function () {
    if (messageLog()?.contains(this)) visibleAtBottom = messageLog()!.textContent!;
  };
  const record = { entryId: 10, createdAt: "2026-07-14T03:00:00Z", beforeTokens: 98_000, afterTokens: 12_800 };
  current = { ...primary, contextUsage: {
    ...usage, usedTokens: 12_800, compactionCount: 1, lastCompactedAt: record.createdAt, history: [record],
  } };
  expect(await waitFor(() => Boolean(buttonByText("10%")), 4000)).toBe(true);
  expect(busy()).toBe(false);
  expect(visibleAtBottom).toContain("98,000 → 12,800");
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  expect(container.querySelector("textarea")!.value).toBe("新问题");
});

it("并发发送时，先前会话的压缩和结束事件不改变当前会话的状态和停止操作", async () => {
  const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  let currentSignal: AbortSignal | undefined;
  openChat((url, init) => {
    for (const session of [primary, secondary]) {
      const path = `/api/conversations/${session.id}`;
      if (url === `${path}/submit`) return Response.json({ conversation: session, submissionId: 5 });
      if (url === `${path}/events`) {
        if (session === secondary) currentSignal = init?.signal ?? undefined;
        return new Response(new ReadableStream({ start(controller) { streams.set(session.id, controller); } }));
      }
    }
  });
  expect(await waitFor(() => Boolean(buttonByText("25%")))).toBe(true);
  await typeInto(container.querySelector("textarea")!, "第一项");
  await submitMainForm();
  await clickByVisibleText("诊断");
  await typeInto(container.querySelector("textarea")!, "第二项");
  await submitMainForm();
  const send = async (type: string) => {
    streams.get("s1")!.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type })}\n\n`));
    await flush();
  };
  await send("compaction_start");
  expect(messageLog()!.textContent).not.toContain("正在压缩上下文");
  await send("run_end");
  await click(container.querySelector('[title="停止生成"]'));
  expect(currentSignal?.aborted).toBe(true);
  expect(container.querySelector("textarea")!.value).toBe("第二项");
});

it("后台失败仅在占用详情提示，不打断聊天或产生压缩成功记录", async () => {
  const error = "摘要服务暂时不可用";
  let failed = false;
  openChat((url) => {
    if (url === "/api/conversations/s1/submit") return Response.json({ conversation: primary, submissionId: 5 });
    if (url === "/api/conversations/s1/events") {
      failed = true;
      return new Response(
        'data: {"type":"snapshot","snapshot":{"run":{},"compactions":[{}]}}\n\n' +
        'data: {"type":"compaction_end"}\n\ndata: {"type":"run_end"}\n\n',
      );
    }
    if (url === "/api/conversations/s1" && failed) return Response.json({
      ...primary, contextUsage: { ...usage, status: "background_failed", error },
    });
  });
  expect(await waitFor(() => Boolean(buttonByText("25%")))).toBe(true);
  await typeInto(container.querySelector("textarea")!, "下一项");
  await submitMainForm();
  expect(container.textContent).not.toContain(error);
  expect(messageLog()!.textContent).not.toContain("上下文已压缩");
  await click(buttonByText("25%"));
  const panel = container.querySelector('[role="dialog"]')!;
  expect(panel.textContent).toContain("后台压缩失败");
  expect(panel.textContent).toContain(error);
  expect(messageLog()!.textContent).not.toContain(error);
  expect(buttonByText("重试")).toBeNull();
});

it("压缩阻断生成时显示原因，允许换模型重试且不截断历史", async () => {
  const prompt = "继续诊断";
  const error = "摘要无法生成，已用完可用窗口";
  const submissions: { modelId: string; content: string }[] = [];
  const writes: string[] = [];
  openChat((url, init) => {
    if (init?.method === "POST") writes.push(url);
    if (url === "/api/models/available") return Response.json(models);
    if (url === "/api/conversations/s1/submit") {
      submissions.push(JSON.parse(String(init?.body)));
      return Response.json({ conversation: primary, submissionId: submissions.length });
    }
    if (url === "/api/conversations/s1/events") return new Response(submissions.length === 1
      ? 'data: {"type":"task_failed","message":"生成失败"}\n\n'
      : 'data: {"type":"run_end"}\n\n');
    if (url === "/api/conversations/s1/messages") return Response.json([
      { id: "msg_11", entry_id: 11, session_id: "s1", role: "user", content: "原始记录" },
      ...(submissions.length ? [
        { id: "msg_13", entry_id: 13, session_id: "s1", role: "user", content: prompt },
        { id: "msg_14", entry_id: 14, session_id: "s1", role: "assistant", status: "failed", content: "context_length_exceeded" },
      ] : []),
      ...(submissions.length === 2 ? [
        { id: "msg_15", entry_id: 15, session_id: "s1", role: "assistant", content: "已恢复" },
      ] : []),
    ]);
    if (url === "/api/conversations/s1" && submissions.length === 1) return Response.json({
      ...primary, contextUsage: { ...usage, status: "blocked", error },
    });
  });
  expect(await waitFor(() => Boolean(buttonByText("25%")))).toBe(true);
  await typeInto(container.querySelector("textarea")!, prompt);
  await submitMainForm();
  expect(await waitFor(() => messageLog()!.textContent!.includes(error), 1000)).toBe(true);
  expect(messageLog()!.textContent).not.toContain("context_length_exceeded");
  await click(buttonByText("切换模型"));
  await clickByVisibleText("small", document.body);
  await click(buttonByText("重试"));
  expect(await waitFor(() => messageLog()!.textContent!.includes("已恢复"))).toBe(true);
  expect(submissions[1]).toMatchObject({ modelId: "small", content: prompt });
  expect(writes).toEqual(["/api/conversations/s1/submit", "/api/conversations/s1/submit"]);
  expect(messageLog()!.textContent).toContain("原始记录");
  expect(messageLog()!.textContent).not.toContain(error);
});

it("刷新后恢复的在途回答落定时更新占用，切走后列表保留最新读数", async () => {
  let running = true;
  openChat((url) => {
    if (url === "/api/conversations/s1/messages") return Response.json([
      { id: "msg_11", entry_id: 11, session_id: "s1", role: "user", content: "继续诊断" },
      { id: "msg_14", entry_id: 14, session_id: "s1", role: "assistant", status: running ? "streaming" : "completed", content: running ? "" : "诊断完成" },
    ]);
    if (url === "/api/conversations/s1" && !running) return Response.json({
      ...primary, contextUsage: { ...usage, usedTokens: 64_000 },
    });
  });
  expect(await waitFor(() => Boolean(buttonByText("25%")) && messageLog()!.textContent!.includes("继续诊断"))).toBe(true);
  running = false;
  expect(await waitFor(() => messageLog()!.textContent!.includes("诊断完成"))).toBe(true);
  expect(await waitFor(() => Boolean(buttonByText("50%")), 1000)).toBe(true);
  await clickByVisibleText("诊断");
  expect(container.querySelector('[aria-label="调研 上下文占用"]')?.getAttribute("aria-valuenow")).toBe("50");
});

it("列表和输入区均按下次发送的模型计算，显式切换只影响对应会话", async () => {
  const second = { ...secondary, contextUsage: { ...secondary.contextUsage, usedTokens: 64_000 } };
  openChat((url, init) => {
    if (url === "/api/models/available") return Response.json(models);
    if (url === "/api/conversations") return Response.json([primary, second]);
    if (url === "/api/conversations/s2") return Response.json(second);
    if (init?.method === "PATCH") return Response.json({ ...primary, modelId: "small", contextUsage: { ...usage, contextWindow: 16_000 } });
  });
  expect(await waitFor(() => Boolean(buttonByText("25%")))).toBe(true);
  await click(container.querySelector('[title="选择会话模型"]'));
  await clickByVisibleText("small", document.body);
  expect(buttonByText("200%")).toBeTruthy();
  expect(container.querySelector('[aria-label="诊断 上下文占用"]')?.getAttribute("aria-valuenow")).toBe("50");
  await clickByVisibleText("诊断");
  expect(container.querySelector('[aria-label="调研 上下文占用"]')?.getAttribute("aria-valuetext")).toContain("200%");
  expect(buttonByText("50%")).toBeTruthy();
  expect(container.querySelector('[title="选择会话模型"]')!.textContent).toContain("wide");
  await clickByVisibleText("调研");
  expect(buttonByText("200%")).toBeTruthy();
});
