// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// 回归：AgenticChat 的页面状态（streamState / messages）没有按会话隔离。
// 1) A 会话流式进行中点开 B 会话，A 的「思考中 / 响应中」仍然渲染在 B 的会话里；
// 2) 回到 A 会话后，流式气泡每 1.5s 轮询一次就被重建（运行时给在飞消息的 id 是 Date.now()），
//    展开的 CoT 被重置为收起。
// 3) 工单 03：顶栏瘦身（无知识库/受控主机勾选与常驻胶囊栏）、联网搜索单行化，
//    输入框 `@` 提及浮层与增量激活 ID 解析。

const h = vi.hoisted(() => {
  const state = {
    sessions: [] as any[],
    messages: {} as Record<string, any[]>,
    kbs: [] as any[],
    hosts: [] as any[],
    queue: [] as any[],
    waiter: null as null | (() => void),
    done: false,
    streamCalls: [] as any[][],
    submitCalls: [] as Array<{ id: string; data: any }>,
    updateSessionCalls: [] as Array<{ id: string; data: any }>,
  };
  return {
    state,
    push(ev: any) {
      state.queue.push(ev);
      const w = state.waiter;
      state.waiter = null;
      w?.();
    },
    finish() {
      state.done = true;
      const w = state.waiter;
      state.waiter = null;
      w?.();
    },
    reset() {
      state.sessions = [];
      state.messages = {};
      state.kbs = [];
      state.hosts = [];
      state.queue = [];
      state.waiter = null;
      state.done = false;
      state.streamCalls = [];
      state.submitCalls = [];
      state.updateSessionCalls = [];
    },
  };
});

async function* fakeStream(): AsyncGenerator<any> {
  while (true) {
    if (h.state.queue.length === 0) {
      if (h.state.done) return;
      await new Promise<void>((resolve) => {
        h.state.waiter = resolve;
      });
      continue;
    }
    yield h.state.queue.shift();
  }
}

vi.mock("@/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../web/src/api.ts")>();
  return {
    ...actual,
    listAgentSessions: async () => h.state.sessions,
    listAvailableModels: async () => [],
    listKBs: async () => h.state.kbs,
    listHosts: async () => h.state.hosts,
    getSettings: async () => ({ llm_model: "faux", default_provider: "faux" }),
    getAgentMessages: async (id: string) => h.state.messages[id] ?? [],
    streamAgentChat: (...args: any[]) => {
      h.state.streamCalls.push(args);
      return fakeStream();
    },
    submitToConversation: async (id: string, data: any) => {
      h.state.submitCalls.push({ id, data });
      return { conversation: { id: "s1" }, submissionId: 1, status: "admitted" };
    },
    truncateAgentSession: async () => ({ session_id: "s1", deleted_count: 1 }),
    updateAgentSession: async (id: string, data: any) => {
      h.state.updateSessionCalls.push({ id, data });
      return { id, ...data };
    },
    respondHostApproval: async () => undefined,
  };
});

const { AgenticChat } = await import("../web/src/pages/AgenticChat.tsx");

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement;

function renderChat(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/agentic-chat/:sessionId" element={<AgenticChat />} />
            <Route path="/agentic-chat" element={<AgenticChat />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
}

/** 在 container 里找出第一个内容恰为 text 的最深元素。 */
function byText(text: string): HTMLElement | null {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let best: HTMLElement | null = null;
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.textContent?.trim() === text && node.parentElement) best = node.parentElement;
  }
  return best;
}

const flush = async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
};

async function waitForText(text: string, timeout = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const el = byText(text);
    if (el) return el;
    await flush();
  }
  throw new Error(`未找到文本: ${text}\n当前 DOM:\n${container.textContent}`);
}

const click = async (el: HTMLElement) => {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
};

/** 模拟真实键入：写入受控 textarea 的值并触发 React onChange。 */
async function typeInto(el: HTMLTextAreaElement | HTMLInputElement, value: string) {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function pressKey(el: HTMLElement, key: string) {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

async function submitMainForm() {
  const form = container.querySelector("form")!;
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await flush();
}

const mainTextarea = () => container.querySelector("textarea") as HTMLTextAreaElement;

function mentionPopover(): HTMLElement | null {
  return container.querySelector('[data-testid="mention-popover"]') as HTMLElement | null;
}

const sessions = [
  { id: "s1", title: "会话一", thinkingLevel: "medium", scope: null },
  { id: "s2", title: "会话二", thinkingLevel: "medium", scope: null },
];

const kbFixtures = [
  { id: "kb1", name: "运维手册", description: "服务器运维知识", type: "upload", created_at: "" },
  { id: "kb2", name: "产品文档", description: "产品说明", type: "upload", created_at: "" },
];

const hostFixtures = [
  {
    id: "h1",
    name: "Prod",
    host: "1.2.3.4",
    port: 22,
    username: "root",
    auth_type: "password",
    credential_set: true,
    description: "生产节点",
    tags: ["prod"],
    safe_mode: false,
    security_profile: "guarded",
    timeout_seconds: 30,
    status: "inactive",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  },
];

beforeEach(() => {
  h.reset();
  h.state.sessions = sessions;
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  vi.restoreAllMocks();
});

describe("AgenticChat 跨会话状态隔离", () => {
  it("A 会话流式进行中切到 B 会话时，不应继续显示 A 的思考与响应", async () => {
    h.state.messages = {
      s1: [{ id: "msg_1", session_id: "s1", role: "user", content: "A 的提问", created_at: "", sources: [] }],
      s2: [{ id: "msg_10", session_id: "s2", role: "user", content: "B 的提问", created_at: "", sources: [] }],
    };
    renderChat("/agentic-chat/s1");
    await waitForText("A 的提问");

    const textarea = mainTextarea();
    await typeInto(textarea, "继续");
    await submitMainForm();

    await act(async () => {
      h.push({ type: "init", session_id: "s1", user_message_id: "user_1" });
      h.push({ type: "thought_delta", delta: "A-思考中" });
      h.push({ type: "answer_delta", delta: "A-响应中" });
      await new Promise((r) => setTimeout(r, 0));
    });

    await waitForText("A-思考中");
    await waitForText("A-响应中");

    // 切到 B 会话
    await click(byText("会话二")!);
    await waitForText("B 的提问");

    expect(byText("A-思考中")).toBeNull();
    expect(byText("A-响应中")).toBeNull();
    expect(byText("助手正在思考与响应中，请稍候...")).toBeNull();
  });

  it("回到仍在运行的 A 会话后，过程总卡展开状态不应被轮询重建重置", async () => {
    h.state.messages = {
      s1: [{ id: "msg_1", session_id: "s1", role: "user", content: "A 的提问", created_at: "", sources: [] }],
    };
    // 与 runtime.formatTranscriptToMessages 一致：在飞消息用本轮 submission 作稳定 id，
    // 只有内容随时间增长，身份不变。
    let grow = 0;
    const api = await import("@/api");
    const getMessages = vi.spyOn(api, "getAgentMessages").mockImplementation(async (id: string) => {
      const base = h.state.messages[id] ?? [];
      grow += 1;
      return [
        ...base,
        {
          id: "inflight_7",
          session_id: id,
          role: "assistant",
          content: "",
          status: "streaming",
          created_at: "",
          sources: [],
          trace: {
            trace_id: "t",
            workflow_name: "pi-durable-agent",
            metadata: { thought: "A-思考中".repeat(grow) },
            spans: [],
            summary: { reasoning: "A-思考中".repeat(grow), total_tokens: 0 },
          },
        },
      ] as any;
    });

    renderChat("/agentic-chat/s1");
    // 在途消息的过程总卡默认展开，思维链文本立即可见
    const thinking = () => container.querySelector('[data-testid="process-thinking"]');
    const started = Date.now();
    while (!thinking() && Date.now() - started < 3000) await flush();
    expect(thinking()!.textContent).toContain("A-思考中");

    // 等待轮询把消息列表刷新至少两次（轮询间隔 1.5s）
    const pollStarted = Date.now();
    while (getMessages.mock.calls.length < 3 && Date.now() - pollStarted < 6000) {
      await flush();
    }
    expect(getMessages.mock.calls.length).toBeGreaterThanOrEqual(3);

    // 展开状态必须活过轮询刷新
    expect(thinking()!.textContent).toContain("A-思考中");

    // 用户手动收起后，轮询刷新不得把它自动重新展开
    await click(container.querySelector('[data-testid="process-card-toggle"]') as HTMLElement);
    expect(thinking()).toBeNull();
    const callsBefore = getMessages.mock.calls.length;
    const collapseStarted = Date.now();
    while (getMessages.mock.calls.length < callsBefore + 2 && Date.now() - collapseStarted < 6000) {
      await flush();
    }
    expect(getMessages.mock.calls.length).toBeGreaterThanOrEqual(callsBefore + 2);
    expect(thinking()).toBeNull();
  });

  it("发送消息后立即显示等待占位气泡，新会话路由跳转不闪空用户消息，且自动重试期间展示重试提示", async () => {
    // 初始在 /agentic-chat 新对话页，且后端 /messages 尚未落盘返回空数组
    h.state.messages = { s1: [] };
    renderChat("/agentic-chat");
    await waitForText("你好！我是 AI Agent 助手");

    const textarea = mainTextarea();
    await typeInto(textarea, "我的nas运行多久了");
    await submitMainForm();

    // 1. 尚未收到任何 SSE 事件时，用户气泡与助手等待占位气泡必须立即同时出现
    await waitForText("我的nas运行多久了");
    await waitForText("助手正在思考与响应中，请稍候...");

    // 2. 收到 init 事件跳转到 /agentic-chat/s1（此时 getAgentMessages('s1') 仍返回 []），用户消息与占位气泡不能闪空
    await act(async () => {
      h.push({ type: "init", session_id: "s1", user_message_id: "user_1" });
      await new Promise((r) => setTimeout(r, 0));
    });
    await flush();
    expect(byText("我的nas运行多久了")).not.toBeNull();
    expect(byText("助手正在思考与响应中，请稍候...")).not.toBeNull();

    // 3. 上游连接异常触发自动重试时，占位气泡内实时显示重试状态
    await act(async () => {
      h.push({ type: "retry_status", phase: "start", detail: "Connection error.", retry_attempt: 1 });
      await new Promise((r) => setTimeout(r, 0));
    });
    await waitForText("模型连接异常 (Connection error.)，正在自动重试 (第 1 次)...");

    // 4. 收到回答增量后，占位气泡被真实回答气泡替换
    await act(async () => {
      h.push({ type: "answer_delta", delta: "已连续运行 38 天。" });
      await new Promise((r) => setTimeout(r, 0));
    });
    await waitForText("已连续运行 38 天。");
    expect(byText("助手正在思考与响应中，请稍候...")).toBeNull();
    expect(byText("模型连接异常 (Connection error.)，正在自动重试 (第 1 次)...")).toBeNull();
  });
});

// ------------------------------------------------------------------
// 工单 03：顶栏瘦身与联网搜索单行化
// ------------------------------------------------------------------
describe("AgenticChat 顶栏瘦身与联网搜索开关", () => {
  it("顶栏已无知识库/受控主机勾选按钮、无会话挂载行与常驻已激活胶囊栏", async () => {
    h.state.kbs = kbFixtures;
    h.state.hosts = hostFixtures;
    h.state.sessions = [
      {
        id: "s1",
        title: "会话一",
        thinkingLevel: "medium",
        scope: {
          kbIds: ["kb1"],
          hostIds: ["h1"],
          hostDynamicGrants: [
            { id: "g1", hostId: "h1", signature: "systemctl restart *", createdAt: 1 },
          ],
          webSearch: false,
          subagentEnabled: true,
        },
      },
    ];
    h.state.messages = { s1: [] };
    renderChat("/agentic-chat/s1");
    await waitForText("你好！我是 AI Agent 助手");

    const text = container.textContent ?? "";
    expect(text).not.toContain("会话挂载");
    expect(text).not.toContain("已挂载");
    expect(text).not.toContain("动态授权生效");
    expect(text).not.toContain("清空动态授权");

    const buttons = [...container.querySelectorAll("button")].map((b) => b.textContent ?? "");
    expect(buttons.some((t) => t.includes("知识库"))).toBe(false);
    expect(buttons.some((t) => t.includes("受控主机"))).toBe(false);

    // 单会话安全画像收紧下拉框已彻底下线
    const selects = [...container.querySelectorAll("select")];
    expect(selects.some((s) => s.title.includes("收紧"))).toBe(false);
    expect(container.querySelector("select[title*='收紧']")).toBeNull();
  });

  it("联网搜索开关位于单行顶栏，点击仅 PATCH { scope: { webSearch } }", async () => {
    h.state.messages = { s1: [] };
    renderChat("/agentic-chat/s1");
    await waitForText("你好！我是 AI Agent 助手");

    const toggle = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("联网搜索"),
    ) as HTMLButtonElement | undefined;
    expect(toggle).toBeTruthy();

    await click(toggle!);
    await flush();

    expect(h.state.updateSessionCalls).toHaveLength(1);
    // 仅切换 webSearch，绝不回传覆盖式的 kbIds / hostIds。
    expect(h.state.updateSessionCalls[0]).toEqual({
      id: "s1",
      data: { scope: { webSearch: true } },
    });
  });
});

// ------------------------------------------------------------------
// 工单 03：@ 提及自动补全与增量激活 ID
// ------------------------------------------------------------------
describe("AgenticChat @ 提及浮层与增量激活", () => {
  beforeEach(() => {
    h.state.kbs = kbFixtures;
    h.state.hosts = hostFixtures;
    h.state.messages = { s1: [] };
  });

  it("键入 @ 弹出知识库/受控主机分组浮层，支持过滤、上下键与回车补全（不发送）", async () => {
    renderChat("/agentic-chat/s1");
    await waitForText("你好！我是 AI Agent 助手");

    const textarea = mainTextarea();
    await typeInto(textarea, "@");
    await flush();

    const popover = mentionPopover();
    expect(popover).toBeTruthy();
    expect(popover!.textContent).toContain("知识库");
    expect(popover!.textContent).toContain("受控主机");
    expect(popover!.textContent).toContain("运维手册");
    expect(popover!.textContent).toContain("产品文档");
    expect(popover!.textContent).toContain("Prod");

    // 大小写不敏感 + 名称/简介/标签过滤
    await typeInto(textarea, "@运维");
    await flush();
    expect(mentionPopover()!.textContent).toContain("运维手册");
    expect(mentionPopover()!.textContent).not.toContain("产品文档");
    expect(mentionPopover()!.textContent).not.toContain("Prod");

    await typeInto(textarea, "@prod");
    await flush();
    expect(mentionPopover()!.textContent).toContain("Prod");
    expect(mentionPopover()!.textContent).not.toContain("运维手册");

    // 无匹配项时给出轻量空状态
    await typeInto(textarea, "@zzzz");
    await flush();
    expect(mentionPopover()!.textContent).toContain("没有匹配");

    // 回到完整候选，下移一位后回车补全
    await typeInto(textarea, "@");
    await flush();
    await pressKey(textarea, "ArrowDown");
    await pressKey(textarea, "Enter");
    await flush();

    expect(textarea.value).toBe("@产品文档 ");
    // 浮层激活时回车只补全，绝不直接发送消息
    expect(h.state.streamCalls).toHaveLength(0);
    expect(mentionPopover()).toBeNull();
  });

  it("Escape 关闭浮层且不插入任何内容", async () => {
    renderChat("/agentic-chat/s1");
    await waitForText("你好！我是 AI Agent 助手");

    const textarea = mainTextarea();
    await typeInto(textarea, "@");
    await flush();
    expect(mentionPopover()).toBeTruthy();

    await pressKey(textarea, "Escape");
    await flush();
    expect(mentionPopover()).toBeNull();
    expect(textarea.value).toBe("@");
  });

  it("鼠标点击候选插入 @名称，发送时携带 activateHostIds 且不传覆盖式 kbIds/hostIds", async () => {
    renderChat("/agentic-chat/s1");
    await waitForText("你好！我是 AI Agent 助手");

    const textarea = mainTextarea();
    await typeInto(textarea, "@");
    await flush();

    const hostOption = container.querySelector(
      '[data-testid="mention-option-host-h1"]',
    ) as HTMLElement | null;
    expect(hostOption).toBeTruthy();
    await click(hostOption!);
    await flush();
    expect(textarea.value).toBe("@Prod ");

    await typeInto(textarea, "@Prod 看下当前负载");
    await flush();
    await submitMainForm();

    expect(h.state.streamCalls).toHaveLength(1);
    const options = h.state.streamCalls[0][3];
    expect(options.activateHostIds).toEqual(["h1"]);
    expect(options.activateKbIds).toBeUndefined();
    // 普通发送不再向 streamAgentChat 传递覆盖式 scope / kbIds / hostIds。
    expect(options.scope).toBeUndefined();
    expect(options).not.toHaveProperty("kbIds");
    expect(options).not.toHaveProperty("hostIds");
  });

  it("选中后在发送前用退格删掉 @名称，绝不误传该 ID", async () => {
    renderChat("/agentic-chat/s1");
    await waitForText("你好！我是 AI Agent 助手");

    const textarea = mainTextarea();
    await typeInto(textarea, "@");
    await flush();
    await click(container.querySelector('[data-testid="mention-option-kb-kb1"]') as HTMLElement);
    await flush();
    expect(textarea.value).toBe("@运维手册 ");

    // 发送前把 `@运维手册 ` 删掉
    await typeInto(textarea, "帮我看下备份策略");
    await flush();
    await submitMainForm();

    expect(h.state.streamCalls).toHaveLength(1);
    const options = h.state.streamCalls[0][3];
    expect(options.activateKbIds ?? []).toEqual([]);
    expect(options.activateHostIds ?? []).toEqual([]);
  });

  it("手动完整键入 @精确名称 也会被解析为增量激活 ID", async () => {
    renderChat("/agentic-chat/s1");
    await waitForText("你好！我是 AI Agent 助手");

    const textarea = mainTextarea();
    await typeInto(textarea, "查下 @运维手册 里的备份策略");
    await flush();
    await submitMainForm();

    expect(h.state.streamCalls).toHaveLength(1);
    expect(h.state.streamCalls[0][3].activateKbIds).toEqual(["kb1"]);
  });

  it("运行中插话纠偏同样携带 @ 解析出的增量激活 ID", async () => {
    renderChat("/agentic-chat/s1");
    await waitForText("你好！我是 AI Agent 助手");

    const textarea = mainTextarea();
    await typeInto(textarea, "开始巡检");
    await submitMainForm();
    await act(async () => {
      h.push({ type: "init", session_id: "s1", user_message_id: "user_1" });
      await new Promise((r) => setTimeout(r, 0));
    });
    await waitForText("助手正在思考与响应中，请稍候...");

    await typeInto(textarea, "@Prod 先别重启");
    await flush();

    const steerBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("插话纠偏"),
    ) as HTMLButtonElement | undefined;
    expect(steerBtn).toBeTruthy();
    await click(steerBtn!);
    await flush();

    const steerCall = h.state.submitCalls.find((c) => c.data?.whenBusy === "steer");
    expect(steerCall).toBeTruthy();
    expect(steerCall!.data.activateHostIds).toEqual(["h1"]);
    expect(steerCall!.data.activateKbIds).toBeUndefined();
  });

  it("历史消息编辑重发框同样支持 @ 浮层并携带增量激活 ID", async () => {
    h.state.messages = {
      s1: [{ id: "msg_1", session_id: "s1", role: "user", content: "旧提问", created_at: "", sources: [] }],
    };
    renderChat("/agentic-chat/s1");
    await waitForText("旧提问");

    const editBtn = container.querySelector('button[title="编辑"]') as HTMLElement | null;
    expect(editBtn).toBeTruthy();
    await click(editBtn!);
    await flush();

    const editArea = [...container.querySelectorAll("textarea")].find(
      (t) => t.value === "旧提问",
    ) as HTMLTextAreaElement | undefined;
    expect(editArea).toBeTruthy();

    await typeInto(editArea!, "@");
    await flush();
    expect(mentionPopover()).toBeTruthy();
    expect(mentionPopover()!.textContent).toContain("运维手册");

    await typeInto(editArea!, "@Prod 重新巡检");
    await flush();

    const sendBtn = [...container.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "发送",
    ) as HTMLButtonElement | undefined;
    expect(sendBtn).toBeTruthy();
    await click(sendBtn!);
    await flush();

    expect(h.state.streamCalls).toHaveLength(1);
    expect(h.state.streamCalls[0][3].activateHostIds).toEqual(["h1"]);
  });

  it("存在 prod 与 prod-db 两台主机时，@prod-db 按最长匹配只激活 prod-db，不误激活 prod", async () => {
    h.state.hosts = [
      { ...hostFixtures[0], id: "h1", name: "prod" },
      { ...hostFixtures[0], id: "h2", name: "prod-db", description: "研发数据库", tags: ["db"] },
    ];
    renderChat("/agentic-chat/s1");
    await waitForText("你好！我是 AI Agent 助手");

    const textarea = mainTextarea();
    await typeInto(textarea, "@prod-db 看下数据库负载");
    await flush();
    await submitMainForm();

    expect(h.state.streamCalls).toHaveLength(1);
    const options = h.state.streamCalls[0][3];
    expect(options.activateHostIds).toEqual(["h2"]);
  });

  it("邮箱 ops@prod.com 不会被误识别为主机 prod 的提及", async () => {
    h.state.hosts = [{ ...hostFixtures[0], id: "h1", name: "prod" }];
    renderChat("/agentic-chat/s1");
    await waitForText("你好！我是 AI Agent 助手");

    const textarea = mainTextarea();
    await typeInto(textarea, "请联系 ops@prod.com 排查");
    await flush();
    await submitMainForm();

    expect(h.state.streamCalls).toHaveLength(1);
    const options = h.state.streamCalls[0][3];
    expect(options.activateHostIds ?? []).toEqual([]);
  });

  it("@不存在词 无任何候选时按 Enter 不拦截，关闭空浮层并正常发送消息", async () => {
    renderChat("/agentic-chat/s1");
    await waitForText("你好！我是 AI Agent 助手");

    const textarea = mainTextarea();
    await typeInto(textarea, "@不存在词");
    await flush();
    expect(mentionPopover()).toBeTruthy();
    expect(mentionPopover()!.textContent).toContain("没有匹配");

    await pressKey(textarea, "Enter");
    await flush();

    expect(mentionPopover()).toBeNull();
    expect(h.state.streamCalls).toHaveLength(1);
    expect(h.state.streamCalls[0][0]).toBe("@不存在词");
  });
});
