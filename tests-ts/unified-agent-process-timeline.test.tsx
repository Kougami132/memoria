// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { MemoriaAgentRuntime } from "../src/agent/runtime.ts";
import { AppDatabase } from "../src/db/database.ts";
import { createApp } from "../src/server/app.ts";
import { AgenticChat } from "../web/src/pages/AgenticChat.tsx";
import {
  expandAllRounds,
  expandRound,
  segmentDividers,
} from "./helpers/agentic-chat-harness.tsx";

// 工单 02：Web「思考与执行过程」统一时序折叠卡片 —— 全栈 JSDOM 集成测试。
// 唯一接缝：`globalThis.fetch` 直连内存 `createApp(runtime).request`（真实 HTTP + SSE），
// 底层只替换外部模型网络边界（fauxProvider）与 SSH 传输边界（hostRunner）。

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const ROUND1_THOUGHT = "第一轮：需要先看运行时间。";
const ROUND2_THOUGHT = "第二轮：再确认一下负载情况。";
const ROUND3_THOUGHT = "第三轮：信息齐了，可以给出结论。";
const INTERMEDIATE_TEXT = "我先在受控主机上确认一下运行状态。";
const FINAL_REPLY_TEXT = "主机已连续运行三十八天，负载一切正常。";

interface Gate {
  started: boolean;
  wait: Promise<void>;
  release: () => void;
}

function makeGate(): Gate {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    started: false,
    wait,
    release: () => release(),
  };
}

interface Harness {
  db: AppDatabase;
  faux: ReturnType<typeof fauxProvider>;
  runtime: MemoriaAgentRuntime;
  host: any;
  gates: Gate[];
  writeText: ReturnType<typeof vi.fn>;
}

let container: HTMLDivElement;
let root: Root | null = null;
let activeHarness: Harness | null = null;
let restoreFetch: (() => void) | null = null;

async function setup(
  options: {
    hostSecurityProfile?: "autonomous" | "guarded" | "observe_only";
    gates?: number;
    tokensPerSecond?: number;
  } = {},
): Promise<Harness> {
  const db = new AppDatabase(":memory:");
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "faux-reasoner", name: "Faux Reasoner", reasoning: true }],
    ...(options.tokensPerSecond
      ? { tokensPerSecond: options.tokensPerSecond, tokenSize: { min: 2, max: 4 } }
      : {}),
  });
  const gates = Array.from({ length: options.gates ?? 0 }, () => makeGate());
  let executions = 0;
  const runtime = await MemoriaAgentRuntime.create({
    db,
    customProviders: [faux.provider],
    hostRunner: async (host: any, command: string) => {
      const gate = gates[executions++];
      if (gate) {
        gate.started = true;
        await gate.wait;
      }
      return { exitCode: 0, stdout: `[${host.name}] OK: ${command}`, stderr: "" };
    },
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
    security_profile: options.hostSecurityProfile ?? "autonomous",
  });

  const origFetch = globalThis.fetch;
  globalThis.fetch = ((input: any, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    // jsdom 的 AbortSignal 不是 Node undici 的 AbortSignal 实例，桥接时去掉 signal。
    const { signal: _signal, ...rest } = init ?? {};
    return app.request(url, rest);
  }) as any;
  restoreFetch = () => {
    globalThis.fetch = origFetch;
  };

  Element.prototype.scrollIntoView = vi.fn();
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

  activeHarness = { db, faux, runtime, host, gates, writeText };
  return activeHarness;
}

function mount(path: string) {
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

function unmount() {
  act(() => root?.unmount());
  root = null;
  container?.remove();
}

afterEach(async () => {
  unmount();
  restoreFetch?.();
  restoreFetch = null;
  const harness = activeHarness;
  activeHarness = null;
  if (harness) {
    // 用例失败时可能有工具被闸门挂住：先放行，避免 runtime.close() 无限等待。
    for (const gate of harness.gates) gate.release();
    await harness.runtime.close();
  }
  vi.restoreAllMocks();
});

const flush = async (ms = 0) => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
};

async function waitFor(check: () => boolean, timeout = 8000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (check()) return true;
    await flush(15);
  }
  return check();
}

function byText(text: string): HTMLElement | null {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let best: HTMLElement | null = null;
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.textContent?.trim() === text && node.parentElement) best = node.parentElement;
  }
  return best;
}

const click = async (el: HTMLElement | null) => {
  expect(el).toBeTruthy();
  await act(async () => {
    el!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
};

async function typeInto(el: HTMLTextAreaElement | HTMLInputElement, value: string) {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submitMainForm() {
  const form = container.querySelector("form")!;
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await flush();
}

const processCard = () =>
  container.querySelector('[data-testid="process-card"]') as HTMLElement | null;

/** 只取过程总卡内的顶层分段（不含子智能体工具卡内部的嵌套分段）。 */
const processSegments = () =>
  [
    ...(processCard()?.querySelectorAll(
      '[data-testid="process-card-body"] > [data-testid="process-segment"]',
    ) ?? []),
  ] as HTMLElement[];

const processLayers = (segment: HTMLElement) =>
  [
    ...segment.querySelectorAll(
      '[data-testid="process-thinking"], [data-testid="process-mid-text"], [data-testid="process-tool"]',
    ),
  ]
    .filter((el) => el.closest('[data-testid="process-segment"]') === segment)
    .map((el) => el.getAttribute("data-testid"));

const answerBubbles = () =>
  [...container.querySelectorAll('[data-testid="assistant-answer"]')] as HTMLElement[];
const answerBubble = () => {
  const bubbles = answerBubbles();
  return bubbles[bubbles.length - 1] ?? null;
};

const errorBanners = () =>
  [...container.querySelectorAll('[data-testid="assistant-error"]')] as HTMLElement[];

const approvalCard = () =>
  container.querySelector('[data-testid="approval-card"]') as HTMLElement | null;

const buttonByText = (text: string) =>
  ([...container.querySelectorAll("button")].find((b) =>
    b.textContent?.includes(text),
  ) ?? null) as HTMLElement | null;

async function startNewConversation(prompt: string) {
  mount("/agentic-chat");
  // 等设置查询落地（顶栏主题化模型选择器已切到 faux），否则发送时会带上过时的 default 渠道。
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

describe("Web 插话", () => {
  const log = () => container.querySelector('[role="log"]')!.textContent!;

  async function steer(text: string) {
    await typeInto(container.querySelector("textarea")!, text);
    await click(buttonByText("插话纠偏"));
  }

  async function checkingHost() {
    const h = await setup({ gates: 1 });
    h.faux.setResponses([
      fauxAssistantMessage([
        fauxText(INTERMEDIATE_TEXT),
        fauxToolCall("host_exec", { host_id: h.host.id, command: "uptime" }, { id: "uptime" }),
      ], { stopReason: "toolUse" }),
      fauxAssistantMessage(FINAL_REPLY_TEXT),
    ]);
    await startNewConversation("@istore 检查主机");
    expect(await waitFor(() => log().includes("工具执行中") && !!answerBubble())).toBe(true);
    return h;
  }

  it("01 插话立即出现在当前回复下方", async () => {
    await checkingHost();
    await steer("再看一下负载");
    expect(log()).toMatch(/检查主机.*运行状态。.*再看一下负载/s);
  });

  it("02 插话还未进入上下文时显示等待处理", async () => {
    await checkingHost();
    await steer("只看磁盘");
    expect(log()).toMatch(/只看磁盘.*等待处理/s);
  });

  it("03 首段内容到达之前按回车，标明插话并省去空回复占位", async () => {
    const h = await setup({ gates: 1 });
    const { summary } = await h.runtime.createConversation({ title: "设备" });
    const gate = makeGate();
    h.faux.setResponses([async () => {
      await h.gates[0].wait;
      return fauxAssistantMessage("收到");
    }, fauxAssistantMessage(FINAL_REPLY_TEXT)]);
    const request = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const response = await request(input, init);
      if (String(input).endsWith("/events")) await gate.wait;
      return response;
    };
    mount(`/agentic-chat/${summary.id}`);
    expect(await waitFor(() => Boolean(byText("设备") && buttonByText("Faux Reasoner")))).toBe(true);
    const composer = container.querySelector("textarea")!;
    await typeInto(composer, "开始巡检");
    await submitMainForm();
    try {
      await typeInto(composer, "仅看负载");
      await act(async () => {
        composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      expect(log()).toMatch(/开始巡检.*仅看负载.*插话.*等待处理/s);
      expect(log()).not.toContain("助手正在思考与响应中");
    } finally {
      await act(async () => {
        gate.release();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  });

  async function duringTools(withText = true, otherSession = false) {
    const h = await setup({ gates: 2 });
    if (otherSession) await h.runtime.createConversation({ title: "另一会话" });
    const { summary } = await h.runtime.createConversation({ title: "运行检查" });
    h.faux.setResponses([
      ...[ROUND1_THOUGHT, ROUND2_THOUGHT].map((thought, i) =>
        fauxAssistantMessage([
          fauxThinking(thought),
          ...(i === 0 && withText ? [fauxText(INTERMEDIATE_TEXT)] : []),
          fauxToolCall("host_exec", { host_id: h.host.id, command: "uptime" }, { id: `check_${i}` }),
        ], { stopReason: "toolUse" }),
      ),
      fauxAssistantMessage(FINAL_REPLY_TEXT),
    ]);
    const path = `/agentic-chat/${summary.id}`;
    mount(path);
    expect(await waitFor(() => Boolean(byText("运行检查") && buttonByText("Faux Reasoner")))).toBe(true);
    await typeInto(container.querySelector("textarea")!, "@istore 看看主机");
    await submitMainForm();
    expect(await waitFor(() => log().includes(ROUND1_THOUGHT) && log().includes("工具执行中"))).toBe(true);
    return { h, path };
  }

  it("04 两条同文插话按各自的处理进度移除等待提示", async () => {
    const { h } = await duringTools();
    await steer("再核实一次");
    await steer("再核实一次");
    expect(log().match(/等待处理/g)).toHaveLength(2);
    h.gates[0].release();
    expect(await waitFor(() => log().includes(ROUND2_THOUGHT))).toBe(true);
    expect(log().match(/等待处理/g)).toHaveLength(1);
    expect(log().match(/再核实一次/g)).toHaveLength(2);
  });

  async function afterFirstSteerPlaced() {
    const { h } = await duringTools();
    await steer("核对最近负载");
    h.gates[0].release();
    expect(await waitFor(() => log().includes(ROUND2_THOUGHT))).toBe(true);
    return h;
  }

  it("05 开始处理插话时，旧过程卡收起，新过程卡在插话下方展开", async () => {
    await afterFirstSteerPlaced();
    expect(log()).toMatch(/思考与执行过程.*核对最近负载.*思考与执行过程/s);
    expect(log()).not.toContain(ROUND1_THOUGHT);
    expect(log().match(/思考与执行过程/g)).toHaveLength(2);
  });

  it("06 插话生效后，前一段的正文留在插话上方，直至回答结束", async () => {
    const h = await afterFirstSteerPlaced();
    expect(log()).toMatch(/运行状态。.*核对最近负载/s);
    h.gates[1].release();
    expect(await waitFor(() =>
      answerBubble()?.textContent === FINAL_REPLY_TEXT && !container.querySelector('button[title="停止生成"]'),
    )).toBe(true);
    expect(answerBubbles().map((el) => el.textContent)).toEqual([FINAL_REPLY_TEXT]);
  });

  it("07 插话前的中途说明仍不能作为最终回答复制", async () => {
    await afterFirstSteerPlaced();
    // 此时只有最初的提问和插话能复制。
    expect(container.querySelectorAll('[role="log"] button[title="复制"]')).toHaveLength(2);
  });

  it("08 只有工具过程时，刷新后原过程卡和两条待处理插话都还在", async () => {
    const { path } = await duringTools(false);
    await steer("核对本周");
    await steer("只看白天");
    unmount();
    mount(path);
    expect(await waitFor(() => log().includes(ROUND1_THOUGHT))).toBe(true);
    expect(log()).toMatch(/思考与执行过程.*工具执行中.*核对本周.*等待处理.*只看白天.*等待处理/s);
  });

  it("09 重开会话后，队尾还有插话时也能跟进处理进度", async () => {
    const { h, path } = await duringTools(false);
    await steer("核对本周");
    await steer("只看白天");
    unmount();
    mount(path);
    expect(await waitFor(() => log().includes("只看白天"))).toBe(true);
    h.gates[0].release();
    expect(await waitFor(() => log().includes(ROUND2_THOUGHT), 5000)).toBe(true);
    expect(log().match(/等待处理/g)).toHaveLength(1);
    expect(log()).toMatch(/核对本周.*思考与执行过程.*只看白天.*等待处理/s);
  });

  it("10 切回会话时慢到的旧消息列表不能覆盖新插话", async () => {
    await duringTools(true, true);
    await click(byText("另一会话"));
    expect(await waitFor(() => log().includes("你好！我是 AI Agent 助手"))).toBe(true);
    // 重新打开该会话后，首次读取消息的请求比当前流慢。
    const request = globalThis.fetch;
    const gate = makeGate();
    globalThis.fetch = async (input, init) => {
      const response = await request(input, init);
      if (String(input).endsWith("/messages") && !gate.started) {
        gate.started = true;
        await gate.wait;
      }
      return response;
    };
    try {
      await click(byText("运行检查"));
      expect(await waitFor(() => log().includes(ROUND1_THOUGHT))).toBe(true);
      await waitFor(() => gate.started);
      await steer("核对本周");
    } finally {
      await act(async () => {
        gate.release();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    expect(await waitFor(() => log().includes("看看主机"))).toBe(true);
    expect(log()).toMatch(/运行状态。.*核对本周.*等待处理/s);
  });

  async function steerDuringSentence() {
    const h = await setup({ tokensPerSecond: 7 });
    const { summary } = await h.runtime.createConversation({ title: "设备" });
    const first = "我先检查磁盘的使用情况，列出剩余空间不足的分区，逐个核对挂载点，然后检查内存和系统负载。";
    const next = "好的，只检查磁盘，其他项目跳过。我会列出每个挂载点的可用空间。";
    h.faux.setResponses([fauxAssistantMessage(first), fauxAssistantMessage(next)]);
    const path = `/agentic-chat/${summary.id}`;
    mount(path);
    expect(await waitFor(() => Boolean(byText("设备") && buttonByText("Faux Reasoner")))).toBe(true);
    await typeInto(container.querySelector("textarea")!, "检查服务器");
    await submitMainForm();
    expect(await waitFor(() => !!answerBubble()?.textContent)).toBe(true);
    expect(answerBubble()!.textContent!.length).toBeLessThan(first.length);
    await steer("只要磁盘");
    return { first, next, path };
  }

  it("11 半句时插话，原句在上面写完，下一次回答自动接在插话下面", async () => {
    const { first, next } = await steerDuringSentence();
    expect(log()).toContain("等待处理");
    expect(await waitFor(() => answerBubble()?.textContent === next)).toBe(true);
    expect(answerBubbles().map((el) => el.textContent)).toEqual([first, next]);
    expect(log()).toMatch(/系统负载。.*只要磁盘.*好的，只检查磁盘/s);
  });

  it("12 停止由插话开启的新回答，只回退新提问", async () => {
    const { first, path } = await steerDuringSentence();
    expect(await waitFor(() => answerBubbles().length === 2)).toBe(true);
    // 停止后会先乐观更新。等服务端响应后，再重开同一页核对保留的记录。
    const request = globalThis.fetch;
    const finished = makeGate();
    globalThis.fetch = async (input, init) => {
      const response = await request(input, init);
      if (String(input).endsWith("/abort")) finished.release();
      return response;
    };
    await click(container.querySelector('button[title="停止生成"]'));
    await act(async () => finished.wait);
    await flush();
    expect(container.querySelector("textarea")!.value).toBe("只要磁盘");
    unmount();
    mount(path);
    expect(await waitFor(() => answerBubble()?.textContent === first)).toBe(true);
    expect(log()).not.toContain("只要磁盘");
  });

  it("13 插话提交失败时撤下等待提示并保留文字供重试", async () => {
    await checkingHost();
    const request = globalThis.fetch;
    globalThis.fetch = (input, init) => String(input).endsWith("/submit")
      ? Promise.resolve(new Response("无法提交", { status: 503 }))
      : request(input, init);
    await steer("核对本周");
    expect(log()).not.toContain("等待处理");
    expect(container.textContent).toContain("插话发送失败");
    expect(container.querySelector("textarea")!.value).toBe("核对本周");
  });

  it("14 运行中排队追问和插话能区分，追问不会被标作插话", async () => {
    await checkingHost();
    await typeInto(container.querySelector("textarea")!, "下一次再查磁盘");
    await click(buttonByText("排队追问"));
    await steer("本次只看负载");
    expect(log()).toMatch(/下一次再查磁盘.*排队追问.*等待处理.*本次只看负载.*等待处理/s);
  });

  it("15 事件流接入时插话已启动新回答，停止后仍保留首问和已完成的回答", async () => {
    const h = await setup({ tokensPerSecond: 5 });
    const { summary } = await h.runtime.createConversation({ title: "设备" });
    const path = `/agentic-chat/${summary.id}`;
    const events = makeGate();
    const model = makeGate();
    const nextStarted = makeGate();
    const aborted = makeGate();
    h.faux.setResponses([
      async () => {
        await model.wait;
        return fauxAssistantMessage("首问已完成。");
      },
      () => {
        nextStarted.release();
        return fauxAssistantMessage("正在检查磁盘的使用情况，我会列出每一个挂载点的可用空间，请稍候。");
      },
    ]);
    const request = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      // 在订阅建立前暂停，让首帧快照直接落在第二次回答中。
      if (String(input).endsWith("/events")) await events.wait;
      const response = await request(input, init);
      if (String(input).endsWith("/abort")) aborted.release();
      return response;
    };
    mount(path);
    expect(await waitFor(() => Boolean(byText("设备") && buttonByText("Faux Reasoner")))).toBe(true);
    await typeInto(container.querySelector("textarea")!, "检查服务器");
    await submitMainForm();
    try {
      await steer("只要磁盘");
      expect(log()).toContain("等待处理");
      model.release();
      await nextStarted.wait;
    } finally {
      model.release();
      events.release();
    }
    expect(await waitFor(() => !!answerBubble()?.textContent?.startsWith("正在"))).toBe(true);
    const during = log();
    await click(container.querySelector('button[title="停止生成"]'));
    await act(async () => aborted.wait);
    await flush();
    const draft = container.querySelector("textarea")!.value;
    unmount();
    mount(path);
    expect(await waitFor(() => log().includes("首问已完成。"), 2500)).toBe(true);
    expect(log()).not.toContain("只要磁盘");
    expect(draft).toBe("只要磁盘");
    expect(during).toMatch(/首问已完成。.*只要磁盘.*正在/s);
    expect(during).not.toContain("等待处理");
  });

  it("16 插话提交到达前原回答刚好结束，仍保留插话并继续显示新回答", async () => {
    const { h, path } = await duringTools();
    const request = globalThis.fetch;
    const slow = makeGate();
    globalThis.fetch = async (input, init) => {
      if (String(input).endsWith("/submit")) {
        slow.started = true;
        await slow.wait;
      }
      return request(input, init);
    };
    try {
      await steer("还想看一次负载");
      expect(log()).toMatch(/还想看一次负载.*等待处理/s);
      expect(slow.started).toBe(true);
      h.gates[0].release();
      h.gates[1].release();
      expect(
        await waitFor(
          () =>
            log().includes(FINAL_REPLY_TEXT) &&
            Boolean(container.querySelector('[data-testid="assistant-action-bar"]')),
        ),
      ).toBe(true);
      expect(log()).toContain("还想看一次负载");
      h.faux.setResponses([fauxAssistantMessage("新的负载信息已经准备好")]);
    } finally {
      await act(async () => {
        slow.release();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    expect(await waitFor(() => log().includes("新的负载信息已经准备好"), 4000)).toBe(true);
    expect(log()).toMatch(/还想看一次负载.*新的负载信息已经准备好/s);
    expect(log()).not.toContain("等待处理");
    unmount();
    mount(path);
    expect(await waitFor(() => log().includes("新的负载信息已经准备好"))).toBe(true);
  });

  it("17 插话生效时单次历史读取失败，仍移除等待提示并继续显示后续回答", async () => {
    const { h, path } = await duringTools();
    await steer("看看夜间负载");
    const request = globalThis.fetch;
    let failedOnce = false;
    globalThis.fetch = async (input, init) => {
      if (String(input).endsWith("/messages") && !failedOnce) {
        failedOnce = true;
        return new Response(JSON.stringify({ detail: "单次历史读取失败" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      }
      return request(input, init);
    };
    h.gates[0].release();
    expect(await waitFor(() => h.gates[1].started && failedOnce)).toBe(true);
    expect(await waitFor(() => log().includes(ROUND2_THOUGHT))).toBe(true);
    expect(log()).not.toContain("等待处理");
    expect(log()).toMatch(/看看夜间负载.*思考与执行过程/s);
    h.gates[1].release();
    expect(await waitFor(() => log().includes(FINAL_REPLY_TEXT), 4000)).toBe(true);
    unmount();
    mount(path);
    expect(await waitFor(() => log().includes(FINAL_REPLY_TEXT))).toBe(true);
  });

  it("18 上下文压缩阻断且仍有待处理插话时显示恢复操作，重试不会重复提交插话", async () => {
    const h = await setup({ gates: 1 });
    const { summary } = await h.runtime.createConversation({ title: "设备" });
    const path = `/agentic-chat/${summary.id}`;
    h.faux.setResponses([
      async () => {
        await h.gates[0].wait;
        return fauxAssistantMessage("", {
          stopReason: "error",
          errorMessage: "Your input exceeds the context window",
        });
      },
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "insufficient_quota: upstream model unavailable",
      }),
    ]);
    mount(path);
    expect(await waitFor(() => Boolean(byText("设备") && buttonByText("Faux Reasoner")))).toBe(true);
    await typeInto(container.querySelector("textarea")!, "检查服务器");
    await submitMainForm();
    await steer("只要磁盘");
    expect(log()).toContain("等待处理");
    h.gates[0].release();
    expect(await waitFor(() => !container.querySelector('button[title="停止生成"]'), 3000)).toBe(true);
    unmount();
    mount(path);
    expect(
      await waitFor(
        () =>
          Boolean(container.querySelector('button[aria-label^="上下文占用"]')) &&
          log().includes("只要磁盘"),
      ),
    ).toBe(true);
    await click(container.querySelector('button[aria-label^="上下文占用"]'));
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain("压缩失败，生成已中断");
    expect(container.querySelector('button[title="停止生成"]')).toBeNull();
    expect(log()).toContain("等待处理");
    expect(log()).toContain("切换模型");
    expect(buttonByText("重试")).toBeTruthy();

    h.faux.setResponses([fauxAssistantMessage("恢复后只检查磁盘")]);
    await click(buttonByText("重试"));
    expect(await waitFor(() => log().includes("恢复后只检查磁盘"), 4000)).toBe(true);
    expect(log().match(/只要磁盘/g)).toHaveLength(1);
  });

  it("19 发送插话后切换会话，提交失败时切回原会话仍保留失败提示和原文", async () => {
    await duringTools(true, true);
    const request = globalThis.fetch;
    const slow = makeGate();
    globalThis.fetch = async (input, init) => {
      if (String(input).endsWith("/submit")) {
        slow.started = true;
        await slow.wait;
        return new Response("服务临时不可用", { status: 503 });
      }
      return request(input, init);
    };
    try {
      await steer("核实昨晚情况");
      expect(log()).toContain("等待处理");
      expect(slow.started).toBe(true);
      await click(byText("另一会话"));
      expect(await waitFor(() => log().includes("你好！我是 AI Agent 助手"))).toBe(true);
    } finally {
      await act(async () => {
        slow.release();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    expect(container.querySelector("textarea")!.value).toBe("");
    expect(container.textContent).not.toContain("插话发送失败");
    await click(byText("运行检查"));
    expect(await waitFor(() => log().includes("看看主机"))).toBe(true);
    expect(log()).not.toContain("等待处理");
    expect(container.textContent).toContain("插话发送失败");
    expect(container.querySelector("textarea")!.value).toBe("核实昨晚情况");
  });

  it("20 插话生效后保留前一段正文的缩进代码块格式", async () => {
    const h = await setup({ gates: 2 });
    h.faux.setResponses([
      ...[ROUND1_THOUGHT, ROUND2_THOUGHT].map((thought, i) =>
        fauxAssistantMessage(
          [
            fauxThinking(thought),
            ...(i === 0 ? [fauxText("    ls -lh")] : []),
            fauxToolCall("host_exec", { host_id: h.host.id, command: "uptime" }, { id: `cmd_${i}` }),
          ],
          { stopReason: "toolUse" },
        ),
      ),
      fauxAssistantMessage(FINAL_REPLY_TEXT),
    ]);
    await startNewConversation("@istore 检查主机");
    expect(
      await waitFor(() => log().includes("工具执行中") && Boolean(answerBubble()?.querySelector("pre code"))),
    ).toBe(true);
    await steer("还是核对最近负载");
    h.gates[0].release();
    expect(await waitFor(() => log().includes(ROUND2_THOUGHT))).toBe(true);
    expect(answerBubble()?.querySelector("pre code")?.textContent ?? "").toContain("ls -lh");
  });
});

describe("工单 02：统一「思考与执行过程」时序折叠卡片", () => {
  it("三轮工具循环：流式期间过程卡展开且主气泡保留最新文本，完成后自动收起并可按 3 段贯通分隔核验四层元素", async () => {
    const h = await setup({ gates: 2 });
    h.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxThinking(ROUND1_THOUGHT),
          fauxText(INTERMEDIATE_TEXT),
          fauxToolCall("host_exec", { host_id: h.host.id, command: "uptime" }, { id: "call_r1" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxThinking(ROUND2_THOUGHT),
          fauxToolCall(
            "host_exec",
            { host_id: h.host.id, command: "cat /proc/loadavg" },
            { id: "call_r2" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxThinking(ROUND3_THOUGHT), fauxText(FINAL_REPLY_TEXT)]),
    ]);

    await startNewConversation("@istore 检查主机状态");

    // 1) 第 1 轮工具执行中：过程总卡默认展开，第 1 段按思考 → 中途文本 → 工具子卡片排列，主气泡实时显示 INTERMEDIATE_TEXT
    expect(await waitFor(() => h.gates[0].started, 12000)).toBe(true);
    expect(
      await waitFor(() => {
        const segment = processSegments()[0];
        return Boolean(
          segment &&
            segment.textContent?.includes(ROUND1_THOUGHT) &&
            segment.textContent?.includes(INTERMEDIATE_TEXT) &&
            segment.textContent?.includes("远程执行受控命令"),
        );
      }, 8000),
    ).toBe(true);
    expect(processCard()!.textContent).toContain("思考与执行过程");
    expect(processLayers(processSegments()[0])).toEqual([
      "process-thinking",
      "process-mid-text",
      "process-tool",
    ]);
    expect(answerBubble()!.textContent).toContain(INTERMEDIATE_TEXT);
    expect(container.textContent).not.toContain("模型思考过程 (CoT)");
    expect(container.textContent).not.toContain("执行轨迹与工具调用");
    expect(container.textContent).not.toContain("LLM 推理与决策");

    // 2) 第 2 轮仅思考 + 工具（无中途文本）：主气泡继续保留 INTERMEDIATE_TEXT 不清空
    h.gates[0].release();
    expect(await waitFor(() => h.gates[1].started, 12000)).toBe(true);
    expect(
      await waitFor(() => {
        const segments = processSegments();
        return (
          segments.length === 2 &&
          Boolean(segments[1].textContent?.includes(ROUND2_THOUGHT)) &&
          Boolean(segments[1].querySelector('[data-testid="process-tool"]'))
        );
      }, 8000),
    ).toBe(true);
    expect(processSegments()[1].querySelector('[data-testid="process-mid-text"]')).toBeNull();
    expect(answerBubble()!.textContent).toContain(INTERMEDIATE_TEXT);

    // 3) 第 3 轮吐最终回复：完成后过程总卡自动收起为单行摘要顶栏，主气泡只留 FINAL_REPLY_TEXT
    h.gates[1].release();
    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return (
          bubbles.length === 1 &&
          Boolean(bubbles[0].textContent?.includes(FINAL_REPLY_TEXT)) &&
          processSegments().length === 0
        );
      }, 20000),
    ).toBe(true);

    const bubble = answerBubble()!;
    expect(bubble.textContent).toContain(FINAL_REPLY_TEXT);
    expect(bubble.textContent).not.toContain(INTERMEDIATE_TEXT);

    const card = processCard()!;
    expect(card.textContent).toContain("思考与执行过程");
    expect(card.textContent).toContain("tokens");
    expect(card.querySelector('[data-testid="process-card-body"]')).toBeNull();

    // 手动点开：3 段 + 2 条贯通卡片左右边缘的 1px 分隔线
    await click(card.querySelector('[data-testid="process-card-toggle"]') as HTMLElement);
    const segments = processSegments();
    expect(segments).toHaveLength(3);
    const dividers = segmentDividers(card);
    expect(dividers).toHaveLength(2);
    const body = card.querySelector('[data-testid="process-card-body"]') as HTMLElement;
    expect(body.className).not.toMatch(/\bpx-|\bp-/);
    for (const divider of dividers) {
      expect(divider.parentElement).toBe(body);
      expect(divider.className).toContain("border-t");
    }

    // 已结束回答重开时每轮默认只留一行摘要，按用户路径逐轮点开后再核对四层元素
    await expandRound(segments[0]);
    await expandRound(segments[1]);
    await expandRound(segments[2]);
    // 第 1 段：元信息 → 左竖线思考 → Markdown 中途文本 → 工具子卡片
    expect(processLayers(segments[0])).toEqual([
      "process-thinking",
      "process-mid-text",
      "process-tool",
    ]);
    expect(segments[0].textContent).toContain(ROUND1_THOUGHT);
    expect(segments[0].textContent).toContain(INTERMEDIATE_TEXT);
    expect(segments[0].textContent).toContain("远程执行受控命令");
    // 第 2 段：无空白文本块，思考后直接接工具子卡片
    expect(processLayers(segments[1])).toEqual(["process-thinking", "process-tool"]);
    expect(segments[1].textContent).toContain(ROUND2_THOUGHT);
    // 第 3 段：只展示元信息与最终轮思考，绝不重复渲染最终回复
    expect(processLayers(segments[2])).toEqual(["process-thinking"]);
    expect(segments[2].textContent).toContain(ROUND3_THOUGHT);
    expect(segments[2].textContent).not.toContain(FINAL_REPLY_TEXT);
    expect(card.textContent).not.toContain(FINAL_REPLY_TEXT);

    // 查看上下文：默认收起，点开后原地展开该轮原始输入上下文与 Token 明细
    const contextToggle = segments[0].querySelector(
      '[data-testid="process-context-toggle"]',
    ) as HTMLElement;
    expect(contextToggle.textContent).toContain("查看上下文");
    expect(segments[0].querySelector('[data-testid="process-context-drawer"]')).toBeNull();
    await click(contextToggle);
    const drawer = segments[0].querySelector('[data-testid="process-context-drawer"]') as HTMLElement;
    expect(drawer.textContent).toContain("输入 (Prompt)");
    expect(drawer.textContent).toContain("输出 (Completion)");
    expect(drawer.textContent).toContain("检查主机状态");
    expect(container.textContent).not.toContain("LLM 推理与决策");

    // 工具子卡片可原地展开入参与输出
    const toolCard = segments[0].querySelector('[data-testid="process-tool"]') as HTMLElement;
    await click(toolCard.querySelector('[data-testid="process-tool-header"]') as HTMLElement);
    expect(toolCard.textContent).toContain("OK: uptime");
  });

  it("第 1 轮流式吐字阶段：过渡文本先实时渲染在底部主气泡，toolCall 到达后归档进过程卡且主气泡保留", async () => {
    const h = await setup({ gates: 1, tokensPerSecond: 6 });
    const STREAMED_INTERMEDIATE_TEXT =
      "我先在受控主机上确认一下运行状态，然后再逐项核对磁盘占用与负载水位。";
    h.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxThinking(ROUND1_THOUGHT),
          fauxText(STREAMED_INTERMEDIATE_TEXT),
          fauxToolCall("host_exec", { host_id: h.host.id, command: "uptime" }, { id: "call_live_r1" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxThinking(ROUND3_THOUGHT), fauxText(FINAL_REPLY_TEXT)]),
    ]);

    await startNewConversation("@istore 检查主机状态");

    // 1) toolCall 尚未到达前：过渡文本实时渲染在底部主气泡，过程卡内尚未出现 process-mid-text
    let sawStreamedBubble = false;
    expect(
      await waitFor(() => {
        const bubble = answerBubble();
        const segment = processSegments()[0];
        if (!bubble || !segment) return false;
        const shown = (bubble.textContent || "").trim();
        if (shown.length === 0 || !STREAMED_INTERMEDIATE_TEXT.startsWith(shown)) return false;
        if (segment.querySelector('[data-testid="process-mid-text"]')) return false;
        sawStreamedBubble = true;
        return true;
      }, 15000),
    ).toBe(true);
    expect(sawStreamedBubble).toBe(true);

    // 2) toolCall 到达（工具执行中）：过渡文本立即归档进第 1 段的 process-mid-text，主气泡依然保留
    expect(await waitFor(() => h.gates[0].started, 15000)).toBe(true);
    expect(
      await waitFor(() => {
        const segment = processSegments()[0];
        return Boolean(
          segment &&
            segment
              .querySelector('[data-testid="process-mid-text"]')
              ?.textContent?.includes(STREAMED_INTERMEDIATE_TEXT) &&
            answerBubble()?.textContent?.includes(STREAMED_INTERMEDIATE_TEXT),
        );
      }, 8000),
    ).toBe(true);
    expect(processLayers(processSegments()[0])).toEqual([
      "process-thinking",
      "process-mid-text",
      "process-tool",
    ]);

    // 3) 流式阶段无 summary 时，Token 徽章悬停提示按可见 spans 累加出输入/输出明细
    const tokenBadge = processCard()!.querySelector('[title^="Prompt:"]') as HTMLElement | null;
    expect(tokenBadge).toBeTruthy();
    expect(tokenBadge!.getAttribute("title")).toMatch(/^Prompt: \d+, Completion: \d+$/);

    h.gates[0].release();
    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return (
          bubbles.length === 1 &&
          Boolean(bubbles[0].textContent?.includes(FINAL_REPLY_TEXT)) &&
          processSegments().length === 0
        );
      }, 25000),
    ).toBe(true);
    expect(answerBubble()!.textContent).not.toContain(STREAMED_INTERMEDIATE_TEXT);
  });

  it("delegate_subagent：子智能体内部轨迹复用同一套按请求分段的统一过程视图", async () => {
    const h = await setup();
    const kb = h.db.createKB({ name: "架构文档库", description: "系统架构" });
    await h.runtime.pipeline.ingest({
      kbId: kb.id,
      filename: "redis-ha.md",
      contentBuffer: Buffer.from("Redis 哨兵模式故障转移超时时间默认为 30 秒。"),
      source: "upload",
    });
    h.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxThinking("委派子智能体检索 Redis 哨兵配置"),
          fauxToolCall(
            "delegate_subagent",
            { task: "检索 Redis 哨兵故障转移超时时间" },
            { id: "call_sub" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxThinking("子智能体思考：先查知识库"),
          fauxText("子智能体中途说明：正在检索知识库。"),
          fauxToolCall("kb_search", { query: "Redis 哨兵 故障转移 超时" }, { id: "sub_call_kb" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([
        fauxThinking("子智能体收尾思考"),
        fauxText("子智能体结论：默认超时为 30 秒。"),
      ]),
      fauxAssistantMessage([
        fauxThinking("父智能体收尾思考"),
        fauxText("父智能体最终回复：Redis 哨兵默认故障转移超时为 30 秒。"),
      ]),
    ]);

    await startNewConversation("@架构文档库 Redis 哨兵故障转移超时是多久？");

    const finalReply = "父智能体最终回复：Redis 哨兵默认故障转移超时为 30 秒。";
    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return (
          bubbles.length === 1 &&
          Boolean(bubbles[0].textContent?.includes(finalReply)) &&
          processSegments().length === 0
        );
      }, 25000),
    ).toBe(true);

    const card = processCard()!;
    await click(card.querySelector('[data-testid="process-card-toggle"]') as HTMLElement);
    // 父会话末段不重复渲染最终回复正文
    expect(card.textContent).not.toContain(finalReply);

    // 父级第 1 轮默认只留一行摘要，点开后才能进入委派出的子智能体轨迹
    await expandRound(processSegments()[0]);
    const subTool = [...card.querySelectorAll('[data-testid="process-tool"]')].find((el) =>
      el.textContent?.includes("委派子智能体深入处理"),
    ) as HTMLElement | undefined;
    expect(subTool).toBeTruthy();
    await click(subTool!.querySelector('[data-testid="process-tool-header"]') as HTMLElement);

    const nested = [...subTool!.querySelectorAll('[data-testid="process-segment"]')] as HTMLElement[];
    expect(nested).toHaveLength(2);
    expect(segmentDividers(subTool!)).toHaveLength(1);
    // 已完成的子智能体轨迹同样默认每轮各留一行摘要，点开后核对思考 + 中途文本 + 子工具卡片
    await expandRound(nested[0]);
    await expandRound(nested[1]);
    expect(nested[0].textContent).toContain("子智能体思考：先查知识库");
    expect(nested[0].textContent).toContain("子智能体中途说明：正在检索知识库。");
    expect(
      nested[0].querySelector('[data-testid="process-tool"]')!.textContent,
    ).toContain("检索知识库内容");
    // 子智能体收尾分段的思考与结论文本都完整可见（区别于主会话顶层末段）
    expect(nested[1].textContent).toContain("子智能体收尾思考");
    expect(nested[1].textContent).toContain("子智能体结论：默认超时为 30 秒。");
    expect(
      nested[0].querySelector('[data-testid="process-context-toggle"]')?.textContent,
    ).toContain("查看上下文");
    expect(container.textContent).not.toContain("LLM 推理与决策");

    // 子会话检索到的引用来源汇总回父消息的参考依据
    const sourcesToggle = buttonByText("参考依据");
    expect(sourcesToggle).toBeTruthy();
    await click(sourcesToggle);
    expect(container.textContent).toContain("redis-ha.md");
  });

  it("纯单轮直答：完成后保留默认收起的单行过程顶栏，点开总卡与唯一轮次可查看 Token 与原始输入上下文", async () => {
    const h = await setup();
    h.faux.setResponses([fauxAssistantMessage([fauxText(FINAL_REPLY_TEXT)])]);

    await startNewConversation("主机运行多久了");

    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return bubbles.length === 1 && Boolean(bubbles[0].textContent?.includes(FINAL_REPLY_TEXT));
      }, 20000),
    ).toBe(true);

    const card = processCard()!;
    expect(card).toBeTruthy();
    expect(card.textContent).toContain("思考与执行过程");
    expect(card.querySelector('[data-testid="process-card-body"]')).toBeNull();

    await click(card.querySelector('[data-testid="process-card-toggle"]') as HTMLElement);
    const segments = processSegments();
    expect(segments).toHaveLength(1);
    // 已结束总卡里的唯一轮次同样默认收起，点击标题后才展开详情
    await expandRound(segments[0]);
    expect(segments[0].textContent).toContain("tokens");
    expect(segments[0].querySelector('[data-testid="process-thinking"]')).toBeNull();
    expect(segments[0].querySelector('[data-testid="process-mid-text"]')).toBeNull();
    expect(segments[0].textContent).not.toContain(FINAL_REPLY_TEXT);

    await click(segments[0].querySelector('[data-testid="process-context-toggle"]') as HTMLElement);
    const drawer = segments[0].querySelector('[data-testid="process-context-drawer"]') as HTMLElement;
    expect(drawer.textContent).toContain("输入 (Prompt)");
    expect(drawer.textContent).toContain("主机运行多久了");
  });

  it("中途失败：主气泡只展示错误提示，绝不把中途文本冒充最终回复，过程卡仍保留首轮分段", async () => {
    const h = await setup();
    const kb = h.db.createKB({ name: "架构文档库", description: "系统架构" });
    await h.runtime.pipeline.ingest({
      kbId: kb.id,
      filename: "redis-ha.md",
      contentBuffer: Buffer.from("Redis 哨兵模式故障转移超时时间默认为 30 秒。"),
      source: "upload",
    });
    h.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxThinking(ROUND1_THOUGHT),
          fauxText(INTERMEDIATE_TEXT),
          fauxToolCall("kb_search", { query: "Redis 哨兵 故障转移 超时" }, { id: "call_kb_f1" }),
          fauxToolCall("host_exec", { host_id: h.host.id, command: "uptime" }, { id: "call_f1" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage: "insufficient_quota: upstream model unavailable",
      }),
    ]);

    await startNewConversation("@架构文档库 @istore 检查主机状态");

    expect(await waitFor(() => errorBanners().length > 0, 20000)).toBe(true);
    expect(errorBanners().every((el) => !el.textContent?.includes(INTERMEDIATE_TEXT))).toBe(true);
    expect(answerBubbles().every((el) => !el.textContent?.includes(INTERMEDIATE_TEXT))).toBe(true);
    // 失败消息已落定：不提供把报错文本当最终回复复制的入口
    expect(container.querySelector('[data-testid="assistant-action-bar"]')).toBeNull();

    const cards = [...container.querySelectorAll('[data-testid="process-card"]')] as HTMLElement[];
    expect(cards.length).toBeGreaterThan(0);
    for (const card of cards) {
      if (!card.querySelector('[data-testid="process-card-body"]')) {
        await click(card.querySelector('[data-testid="process-card-toggle"]') as HTMLElement);
      }
      // 失败回答已落定：每轮默认收起为一行标题，点开后核对首轮思考与中途文本
      await expandAllRounds(card);
    }
    const archived = cards.filter(
      (card) =>
        card.textContent?.includes(ROUND1_THOUGHT) &&
        card.textContent?.includes(INTERMEDIATE_TEXT) &&
        card.textContent?.includes("远程执行受控命令"),
    );
    expect(archived.length).toBeGreaterThan(0);
    // 展开后也不得有已落定消息的残留「生成中」状态
    expect(container.textContent).not.toContain("生成中");
    // 错误事件后已切到后端落盘的失败消息（含首轮参考依据），而非停留在在途流式态
    expect(await waitFor(() => Boolean(buttonByText("参考依据")), 8000)).toBe(true);
    expect(errorBanners()).toHaveLength(1);
    const sourcesToggle = buttonByText("参考依据");
    await click(sourcesToggle);
    expect(container.textContent).toContain("redis-ha.md");
  });

  it("复制按钮严格只写入落定后的最终回复正文", async () => {
    const h = await setup();
    h.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxThinking(ROUND1_THOUGHT),
          fauxText(INTERMEDIATE_TEXT),
          fauxToolCall("host_exec", { host_id: h.host.id, command: "uptime" }, { id: "call_c1" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxThinking(ROUND3_THOUGHT), fauxText(FINAL_REPLY_TEXT)]),
    ]);

    await startNewConversation("@istore 检查主机状态");

    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return bubbles.length === 1 && Boolean(bubbles[0].textContent?.includes(FINAL_REPLY_TEXT));
      }, 20000),
    ).toBe(true);

    const copyButtons = [...container.querySelectorAll('button[title="复制"]')] as HTMLElement[];
    expect(copyButtons.length).toBeGreaterThan(0);
    await click(copyButtons[copyButtons.length - 1]);
    expect(h.writeText).toHaveBeenCalledTimes(1);
    expect(h.writeText).toHaveBeenCalledWith(FINAL_REPLY_TEXT);
  });

  it("待审批卡片位于过程总卡外部下方：手动折叠过程卡仍可审批并继续完成任务，完成后自动收起", async () => {
    const h = await setup({ hostSecurityProfile: "guarded" });
    h.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxThinking(ROUND1_THOUGHT),
          fauxText(INTERMEDIATE_TEXT),
          fauxToolCall(
            "host_exec",
            { host_id: h.host.id, command: "systemctl restart nginx" },
            { id: "call_a1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxThinking(ROUND3_THOUGHT), fauxText(FINAL_REPLY_TEXT)]),
    ]);

    await startNewConversation("@istore 重启 nginx");

    expect(await waitFor(() => Boolean(approvalCard()), 15000)).toBe(true);
    expect(
      await waitFor(() => Boolean(processCard()?.textContent?.includes(INTERMEDIATE_TEXT)), 8000),
    ).toBe(true);
    const card = processCard()!;
    const approval = approvalCard()!;
    expect(card.contains(approval)).toBe(false);
    expect(card.compareDocumentPosition(approval) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // 手动折叠过程总卡：审批卡片与三态按钮依然完整可见可点
    await click(card.querySelector('[data-testid="process-card-toggle"]') as HTMLElement);
    expect(processSegments()).toHaveLength(0);
    expect(approvalCard()).toBeTruthy();
    expect(buttonByText("允许本次")).toBeTruthy();
    expect(buttonByText("拒绝执行")).toBeTruthy();
    // 待审批挂起态未落定：底部操作栏不渲染（不提供复制中途文本的入口）
    expect(container.querySelector('[data-testid="assistant-action-bar"]')).toBeNull();

    await click(buttonByText("允许本次"));
    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return (
          bubbles.length === 1 &&
          Boolean(bubbles[0].textContent?.includes(FINAL_REPLY_TEXT)) &&
          processSegments().length === 0
        );
      }, 25000),
    ).toBe(true);
    expect(container.textContent).toContain("思考与执行过程");

    // 落定后才出现底部操作栏，且复制的是最终回复正文
    const actionBar = container.querySelector('[data-testid="assistant-action-bar"]') as HTMLElement;
    expect(actionBar).toBeTruthy();
    await click(actionBar.querySelector('button[title="复制"]') as HTMLElement);
    expect(h.writeText).toHaveBeenCalledWith(FINAL_REPLY_TEXT);
  });

  it("在途刷新重连：轮询得到的在途消息过程卡默认展开、主气泡显示最新非空文本，放行完成后自动收起", async () => {
    const h = await setup({ hostSecurityProfile: "guarded" });
    h.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxThinking(ROUND1_THOUGHT),
          fauxText(INTERMEDIATE_TEXT),
          fauxToolCall(
            "host_exec",
            { host_id: h.host.id, command: "systemctl restart nginx" },
            { id: "call_p1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxThinking(ROUND3_THOUGHT), fauxText(FINAL_REPLY_TEXT)]),
    ]);

    await startNewConversation("@istore 重启 nginx");
    expect(await waitFor(() => Boolean(approvalCard()), 15000)).toBe(true);

    // 模拟浏览器刷新：卸载后只靠 /messages 轮询重新挂载
    const sessionId = h.db.listConversations()[0].id;
    unmount();
    mount(`/agentic-chat/${sessionId}`);

    expect(await waitFor(() => Boolean(approvalCard()), 15000)).toBe(true);
    expect(await waitFor(() => processSegments().length === 1, 8000)).toBe(true);
    expect(processCard()!.querySelector('[data-testid="process-card-body"]')).toBeTruthy();
    expect(processSegments()[0].textContent).toContain(ROUND1_THOUGHT);
    expect(processSegments()[0].textContent).toContain(INTERMEDIATE_TEXT);
    expect(processSegments()[0].querySelector('[data-testid="process-tool"]')).toBeTruthy();
    expect(answerBubble()!.textContent).toContain(INTERMEDIATE_TEXT);
    // 轮询恢复的待审批在途消息也不渲染底部操作栏
    expect(container.querySelector('[data-testid="assistant-action-bar"]')).toBeNull();

    await click(buttonByText("允许本次"));
    expect(
      await waitFor(() => {
        const bubbles = answerBubbles();
        return (
          bubbles.length === 1 &&
          Boolean(bubbles[0].textContent?.includes(FINAL_REPLY_TEXT)) &&
          processSegments().length === 0
        );
      }, 25000),
    ).toBe(true);
    expect(processCard()!.textContent).toContain("思考与执行过程");

    const actionBar = container.querySelector('[data-testid="assistant-action-bar"]') as HTMLElement;
    expect(actionBar).toBeTruthy();
    await click(actionBar.querySelector('button[title="复制"]') as HTMLElement);
    expect(h.writeText).toHaveBeenCalledWith(FINAL_REPLY_TEXT);
  });
});
