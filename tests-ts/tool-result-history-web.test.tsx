// @vitest-environment jsdom
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, expect, it, vi } from "vitest";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoriaAgentRuntime } from "../src/agent/runtime.ts";
import { AppDatabase } from "../src/db/database.ts";
import { createApp } from "../src/server/app.ts";
import {
  answerBubbles,
  cleanupHarness,
  click,
  clickByVisibleText,
  container,
  expandAllRounds,
  mount,
  openProcessCard,
  processCard,
  submitMainForm,
  trackHarnessResources,
  typeInto,
  waitFor,
} from "./helpers/agentic-chat-harness.tsx";

// 工单 06：Web 历史回放与实时轨迹对齐实际模型输入。
// 唯一接缝：真实 HTTP + SSE（createApp(runtime)），只替换外部模型与 SSH 传输边界。

const RAW_MARK = "B".repeat(95_000);
const FINAL_ANSWER = "诊断完成：已定位关键线索。";

async function setup() {
  const db = new AppDatabase(":memory:");
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "faux-reasoner", name: "Faux Reasoner", reasoning: true, contextWindow: 256_000, maxTokens: 32_000 }],
  });
  const runtime = await MemoriaAgentRuntime.create({
    db,
    customProviders: [faux.provider],
    toolResultDir: mkdtempSync(join(tmpdir(), "memoria-web-")),
    hostRunner: async () => ({ exitCode: 1, stdout: `失败输出${"F".repeat(12_000)}失败结尾`, stderr: "" }),
  });
  db.setSetting("default_provider", "faux");
  db.setSetting("llm_model", "faux-reasoner");
  const app = createApp(runtime);
  const host = runtime.hostManager.createHost({
    name: "istore",
    host: "10.0.0.1",
    username: "root",
    auth_type: "password",
    credential: "secret",
    security_profile: "autonomous",
  });
  const kb = db.createKB({ name: "资料库" });
  const big = await runtime.pipeline.ingest({
    kbId: kb.id,
    filename: "big.md",
    contentBuffer: Buffer.from(`大结果开头${RAW_MARK}大结果结尾`),
  });
  const mid = await runtime.pipeline.ingest({
    kbId: kb.id,
    filename: "mid.md",
    contentBuffer: Buffer.from(`中结果${"M".repeat(70_000)}中结尾`),
  });
  const small = await runtime.pipeline.ingest({
    kbId: kb.id,
    filename: "small.md",
    contentBuffer: Buffer.from(`小结果${"S".repeat(60_000)}小结尾`),
  });
  const origFetch = globalThis.fetch;
  globalThis.fetch = ((input: any, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const { signal: _signal, ...rest } = init ?? {};
    return app.request(url, rest);
  }) as any;
  Element.prototype.scrollIntoView = vi.fn();
  trackHarnessResources({
    runtime,
    restoreFetch: () => {
      globalThis.fetch = origFetch;
    },
  });
  return { runtime, faux, app, host, kb, big: big.doc_id, mid: mid.doc_id, small: small.doc_id };
}

afterEach(async () => {
  await cleanupHarness();
});

function toolCards(): HTMLElement[] {
  return [...container.querySelectorAll('[data-testid="process-tool"]')] as HTMLElement[];
}

async function openAllToolDetails() {
  await openProcessCard();
  await expandAllRounds();
  for (const card of toolCards()) {
    const header = card.querySelector('[data-testid="process-tool-header"]') as HTMLElement | null;
    if (header) await click(header);
  }
}

/** 打开既有会话（保留其已激活的资源作用域）并从页面提交一条提问。 */
async function openConversationAndSubmit(sessionId: string, prompt: string) {
  mount(`/agentic-chat/${sessionId}`);
  expect(
    await waitFor(
      () =>
        container
          .querySelector('[data-testid="model-selector-trigger"]')
          ?.getAttribute("data-value") === "faux::faux-reasoner",
      10000,
    ),
  ).toBe(true);
  await typeInto(container.querySelector("textarea")!, prompt);
  await submitMainForm();
}

it("整轮卸载后实时与刷新后的执行轨迹都展示预览而不是原始输出，最终回答保持不变", async () => {
  const h = await setup();
  const conversation = await h.runtime.createConversation({
    modelProvider: "faux",
    modelId: "faux-reasoner",
    scope: { kbIds: [h.kb.id], hostIds: [h.host.id] },
  });
  h.faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall("kb_read", { doc_id: h.big, max_chars: 95_000 }),
        fauxToolCall("kb_read", { doc_id: h.mid, max_chars: 70_000 }),
        fauxToolCall("kb_read", { doc_id: h.small, max_chars: 60_000 }),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage(FINAL_ANSWER),
  ]);
  await openConversationAndSubmit(conversation.summary.id, "排查日志");
  expect(
    await waitFor(() => Boolean(answerBubbles()[0]?.textContent?.includes(FINAL_ANSWER)), 20000),
  ).toBe(true);

  await openAllToolDetails();
  const cards = toolCards();
  expect(cards).toHaveLength(3);
  const rendered = cards.map((card) => card.textContent ?? "").join("\n");
  // 最大的那条显示卸载预览与回读说明，原始正文不出现在轨迹里。
  expect(rendered).toContain("[工具结果已卸载]");
  expect(rendered).toContain("read_tool_result(path=");
  expect(rendered).not.toContain(RAW_MARK);
  // 工具状态为已完成。
  expect(rendered).toContain("已完成");
  // 最终回答只包含模型回答文本。
  expect(answerBubbles()[0].textContent).toContain(FINAL_ANSWER);
  expect(answerBubbles()[0].textContent).not.toContain("[工具结果已卸载]");

  // 刷新（重新挂载会话页面）后展示与实时一致。
  const sessionId = conversation.summary.id;
  mount(`/agentic-chat/${sessionId}`);
  expect(
    await waitFor(() => Boolean(answerBubbles()[0]?.textContent?.includes(FINAL_ANSWER)), 20000),
  ).toBe(true);
  await openAllToolDetails();
  const refreshedCards = toolCards();
  expect(refreshedCards).toHaveLength(3);
  const refreshedText = refreshedCards.map((card) => card.textContent ?? "").join("\n");
  expect(refreshedText).toContain("[工具结果已卸载]");
  expect(refreshedText).not.toContain(RAW_MARK);
  expect(refreshedText).toContain("已完成");
});

it("会话切换与压缩后的历史展示仍与模型输入一致", async () => {
  const h = await setup();
  const conversation = await h.runtime.createConversation({
    title: "排查会话",
    modelProvider: "faux",
    modelId: "faux-reasoner",
    scope: { kbIds: [h.kb.id], hostIds: [h.host.id] },
  });
  const other = await h.runtime.createConversation({
    title: "另一会话",
    modelProvider: "faux",
    modelId: "faux-reasoner",
    scope: { kbIds: [h.kb.id] },
  });
  h.faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall("kb_read", { doc_id: h.big, max_chars: 95_000 }),
        fauxToolCall("kb_read", { doc_id: h.mid, max_chars: 70_000 }),
        fauxToolCall("kb_read", { doc_id: h.small, max_chars: 60_000 }),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage(FINAL_ANSWER),
    fauxAssistantMessage("另一段回答"),
    fauxAssistantMessage("压缩摘要"),
  ]);
  await openConversationAndSubmit(conversation.summary.id, "排查日志");
  expect(
    await waitFor(() => Boolean(answerBubbles()[0]?.textContent?.includes(FINAL_ANSWER)), 20000),
  ).toBe(true);

  // 另一会话已有一段已完成对话，供会话切换使用。
  const otherRun = await other.conversation.submit({ type: "input", content: "另一个问题" }, BACKGROUND_CONTEXT);
  await otherRun.wait(BACKGROUND_CONTEXT);

  // 会话切换：先切到另一会话，再切回来，轨迹仍展示预览而不是原始输出。
  await clickByVisibleText("另一会话");
  expect(
    await waitFor(() => Boolean(answerBubbles()[0]?.textContent?.includes("另一段回答")), 20000),
  ).toBe(true);
  expect(container.textContent ?? "").not.toContain(RAW_MARK);
  await clickByVisibleText("排查会话");
  expect(
    await waitFor(() => Boolean(answerBubbles()[0]?.textContent?.includes(FINAL_ANSWER)), 20000),
  ).toBe(true);
  await openAllToolDetails();
  const switched = toolCards();
  expect(switched).toHaveLength(3);
  const switchedText = switched.map((card) => card.textContent ?? "").join("\n");
  expect(switchedText).toContain("[工具结果已卸载]");
  expect(switchedText).not.toContain(RAW_MARK);
  expect(switchedText).toContain("已完成");

  // 压缩后重新打开页面：轨迹仍按有效内容展示，原始输出不出现在模型输入里。
  const compactTask = await conversation.conversation.compact(undefined, BACKGROUND_CONTEXT);
  await h.runtime.harness.waitForTask(compactTask, BACKGROUND_CONTEXT);
  mount(`/agentic-chat/${conversation.summary.id}`);
  expect(
    await waitFor(() => Boolean(answerBubbles()[0]?.textContent?.includes(FINAL_ANSWER)), 20000),
  ).toBe(true);
  await openAllToolDetails();
  const compactedText = toolCards()
    .map((card) => card.textContent ?? "")
    .join("\n");
  expect(compactedText).not.toContain(RAW_MARK);
  expect(compactedText).toContain("[工具结果已卸载]");
  expect(container.textContent ?? "").not.toContain(RAW_MARK);
});

it("失败的工具结果显示失败状态并保留卸载预览", async () => {
  const h = await setup();
  const conversation = await h.runtime.createConversation({
    modelProvider: "faux",
    modelId: "faux-reasoner",
    scope: { hostIds: [h.host.id] },
  });
  h.faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall("host_exec", { host_id: h.host.id, command: "cat /missing.log" }),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("命令失败，已确认日志文件不存在。"),
  ]);
  await openConversationAndSubmit(conversation.summary.id, "检查主机日志");
  expect(
    await waitFor(
      () => Boolean(answerBubbles()[0]?.textContent?.includes("命令失败")),
      20000,
    ),
  ).toBe(true);
  await openAllToolDetails();
  const cards = toolCards();
  expect(cards).toHaveLength(1);
  const text = cards[0].textContent ?? "";
  expect(text).toContain("失败");
  expect(text).toContain("[工具结果已卸载]");
  expect(text).not.toContain("F".repeat(2_000));
});
