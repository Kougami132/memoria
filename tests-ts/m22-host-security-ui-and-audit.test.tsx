// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as settingsConstants from "../web/src/pages/settings/constants";
import { RECOMMENDED_HOST_DANGEROUS_PATTERNS } from "../web/src/pages/settings/constants";
import {
  CHANNEL_LABEL,
  CHANNEL_LABEL_LONG,
  HOST_PROFILES,
  PROFILE_LABEL,
  PROFILE_RISK_MATRIX,
  RISK_TIER_LABEL,
  RISK_TIER_META,
  RISK_TIER_ORDER,
  channelLabel,
  channelLabelLong,
} from "../web/src/lib/host-security";

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// 所有组件共用的可控 mock 状态：每个用例在 beforeEach 里重置。
const h = vi.hoisted(() => ({
  hosts: [] as any[],
  sessions: [] as any[],
  messages: [] as any[],
  hostAudits: [] as any[],
  settings: {} as any,
  qqSettings: {} as any,
  createHost: [] as any[],
  updateHost: [] as any[],
  updateAgentSession: [] as any[],
  updateSettings: [] as any[],
  updateQQSettings: [] as any[],
  respond: [] as any[],
  auditParams: [] as any[],
  clearHostAudits: [] as any[],
  stream: [] as any[],
  streamWaiter: null as null | (() => void),
}));

vi.mock("@/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../web/src/api.ts")>();
  const emptyStats = { total: 0, auto_allowed: 0, approved: 0, blocked: 0 };
  return {
    ...actual,
    listHosts: async () => h.hosts,
    listAgentSessions: async () => h.sessions,
    listAvailableModels: async () => [],
    listKBs: async () => [],
    getSettings: async () => h.settings,
    getAgentMessages: async () => h.messages,
    getQQSettings: async () => h.qqSettings,
    getQQStatus: async () => ({ status: "disabled", last_error: null }),
    createHost: async (data: any) => {
      h.createHost.push(data);
      return { ...data, id: "h_new" };
    },
    updateHost: async (id: string, data: any) => {
      h.updateHost.push({ id, data });
      return { ...data, id };
    },
    testHostConnection: async () => ({ ok: true, status: "active", latency_ms: 3 }),
    updateAgentSession: async (id: string, data: any) => {
      h.updateAgentSession.push({ id, data });
      return { ...data, id };
    },
    updateSettings: async (data: any) => {
      h.updateSettings.push(data);
      return { ...h.settings, ...data };
    },
    updateQQSettings: async (data: any) => {
      h.updateQQSettings.push(data);
      return { ...h.qqSettings, ...data };
    },
    respondHostApproval: async (id: string, payload: any) => {
      h.respond.push({ id, payload });
      return { id, status: "approved", command: "", host_id: "h1" };
    },
    streamAgentChat: async function* () {
      while (true) {
        if (h.stream.length === 0) {
          await new Promise<void>((r) => {
            h.streamWaiter = r;
          });
          continue;
        }
        const next = h.stream.shift();
        if (next.type === "__end__") return;
        yield next;
      }
    },
    logsApi: {
      ...actual.logsApi,
      getQQBotStatus: async () => ({ status: "disabled", last_error: null, stats: emptyStats }),
      listQQBotEvents: async () => ({ items: [], limit: 100, offset: 0, stats: emptyStats }),
      clearQQBotEvents: async () => undefined,
      getSystemLogs: async () => ({ status: "ok", file_exists: false, total: 0, items: [] }),
      listHostAudits: async (params: any) => {
        h.auditParams.push(params ?? {});
        const items = h.hostAudits;
        return {
          items,
          total: items.length,
          stats: { total: items.length, auto_allowed: 0, approved: 1, blocked: 1 },
          limit: 200,
          offset: 0,
        };
      },
      clearHostAudits: async (hostId?: string) => {
        h.clearHostAudits.push(hostId);
        return undefined;
      },
    },
  };
});

const { default: Hosts } = await import("../web/src/pages/Hosts.tsx");
const { default: GeneralSettingsTab } = await import("../web/src/pages/settings/GeneralSettingsTab.tsx");
const { default: HostAgentTab } = await import("../web/src/pages/settings/HostAgentTab.tsx");
const { default: QQBotTab } = await import("../web/src/pages/settings/QQBotTab.tsx");
const { AgenticChat } = await import("../web/src/pages/AgenticChat.tsx");
const { default: Logs } = await import("../web/src/pages/Logs.tsx");

let root: Root | null = null;
let container: HTMLDivElement;
let client: QueryClient;

const flush = async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
};

function renderAt(ui: React.ReactNode, entry: string) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[entry]}>{ui}</MemoryRouter>
      </QueryClientProvider>,
    );
  });
}

function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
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

function buttonByText(text: string): HTMLButtonElement | null {
  return ([...container.querySelectorAll("button")].find((b) =>
    b.textContent?.includes(text),
  ) as HTMLButtonElement) ?? null;
}

function click(el: Element | null) {
  if (!el) throw new Error("click target not found");
  el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
}

async function waitFor(predicate: () => boolean, timeout = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (predicate()) return true;
    await flush();
  }
  return false;
}

function pushEvent(ev: any) {
  h.stream.push(ev);
  const w = h.streamWaiter;
  h.streamWaiter = null;
  w?.();
}

function makeHost(over: Partial<any> = {}) {
  return {
    id: "h1",
    name: "Prod",
    host: "1.2.3.4",
    port: 22,
    username: "root",
    auth_type: "password",
    credential_set: true,
    description: "",
    tags: [],
    safe_mode: false,
    security_mode: "ask_confirmation",
    security_profile: "guarded",
    timeout_seconds: 30,
    status: "inactive",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

beforeEach(() => {
  h.hosts = [];
  h.sessions = [];
  h.messages = [];
  h.hostAudits = [];
  h.settings = {};
  h.qqSettings = {};
  h.createHost = [];
  h.updateHost = [];
  h.updateAgentSession = [];
  h.updateSettings = [];
  h.updateQQSettings = [];
  h.respond = [];
  h.auditParams = [];
  h.clearHostAudits = [];
  h.stream = [];
  h.streamWaiter = null;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  Element.prototype.scrollIntoView = vi.fn();
  (window as any).confirm = vi.fn(() => true);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  vi.restoreAllMocks();
});

// ------------------------------------------------------------------
// 全站统一安全元数据
// ------------------------------------------------------------------
describe("web/src/lib/host-security.ts 全站唯一安全元数据", () => {
  it("三档画像 / 三级风险 / 3×3 阶梯矩阵与统一中文名", () => {
    expect(HOST_PROFILES).toEqual(["observe_only", "guarded", "autonomous"]);
    expect(HOST_PROFILES.map((p) => PROFILE_LABEL[p])).toEqual([
      "只读观测",
      "标准受控",
      "全权自治",
    ]);

    expect(RISK_TIER_ORDER).toEqual(["observe", "mutate", "forbidden"]);
    expect(Object.keys(RISK_TIER_META).sort()).toEqual(["forbidden", "mutate", "observe"]);
    expect(RISK_TIER_ORDER.map((t) => RISK_TIER_META[t].label)).toEqual([
      "只读查询",
      "变更操作",
      "红线禁令",
    ]);
    expect(RISK_TIER_ORDER.map((t) => RISK_TIER_LABEL[t])).toEqual([
      "只读查询",
      "变更操作",
      "红线禁令",
    ]);

    expect(PROFILE_RISK_MATRIX).toEqual({
      observe_only: { observe: "allow", mutate: "deny", forbidden: "deny" },
      guarded: { observe: "allow", mutate: "ask", forbidden: "deny" },
      autonomous: { observe: "allow", mutate: "allow", forbidden: "deny" },
    });

    // 全局敏感路径守卫清单已彻底下线
    expect("RECOMMENDED_HOST_SENSITIVE_PATHS" in settingsConstants).toBe(false);
  });

  it("通道标签支持 web / qq_private / mcp，历史未知通道字符串原样兜底", () => {
    expect(Object.keys(CHANNEL_LABEL).sort()).toEqual(["mcp", "qq_private", "web"]);
    expect(Object.keys(CHANNEL_LABEL_LONG).sort()).toEqual(["mcp", "qq_private", "web"]);
    expect(CHANNEL_LABEL_LONG.web).toBe("Web 控制台");
    expect(CHANNEL_LABEL_LONG.qq_private).toBe("QQ 私聊");
    expect(CHANNEL_LABEL.mcp).toBe("MCP");
    expect(CHANNEL_LABEL_LONG.mcp).toBe("MCP 通道");
    expect(channelLabel("web")).toBe("Web");
    expect(channelLabelLong("qq_private")).toBe("QQ 私聊");
    expect(channelLabel("mcp")).toBe("MCP");
    expect(channelLabelLong("mcp")).toBe("MCP 通道");
    // 存量审计行可能残留已下线的 openai_api，必须原样兜底而非抛错 / 显示 undefined
    expect(channelLabel("openai_api")).toBe("openai_api");
    expect(channelLabelLong("openai_api")).toBe("openai_api");
    expect(channelLabelLong(null)).toBe("");
  });
});

// ------------------------------------------------------------------
// Hosts.tsx
// ------------------------------------------------------------------
describe("Hosts.tsx 极简主机表单与安全画像", () => {
  it("主机列表说明 Windows 通过测试连接识别系统，添加时提示使用实际登录账户", async () => {
    renderAt(
      <Routes>
        <Route path="/hosts" element={<Hosts />} />
      </Routes>,
      "/hosts",
    );
    await flush();
    expect(container.textContent).toMatch(/Windows.*测试连接.*识别/);
    click(buttonByText("添加主机"));
    await flush();
    expect(container.querySelector("form")?.textContent).toMatch(/Windows.*登录账户/);
  });

  it("仅并排 3 张画像卡片，无 default_cwd / writable_paths / 高级折叠区", async () => {
    renderAt(
      <Routes>
        <Route path="/hosts" element={<Hosts />} />
      </Routes>,
      "/hosts",
    );
    await flush();
    click(buttonByText("添加主机"));
    await flush();

    // 三档画像卡片全部渲染，四档旧命名彻底消失
    for (const label of ["只读观测", "标准受控", "全权自治"]) {
      expect(container.textContent).toContain(label);
    }
    for (const removed of ["运维免批", "沙箱自治"]) {
      expect(container.textContent).not.toContain(removed);
    }

    // 目录与单机规则配置彻底移除
    const text = container.textContent ?? "";
    for (const removed of [
      "默认工作目录",
      "default_cwd",
      "允许常规写入目录",
      "writable_paths",
      "sensitive_paths",
      "custom_rules",
      "高级设置",
      "单机自定义通配规则",
      "单机附加敏感路径",
    ]) {
      expect(text).not.toContain(removed);
    }
    expect(container.querySelector('input[placeholder="/var/www 或 /srv/app"]')).toBeNull();
    expect(container.querySelector('input[placeholder="输入目录后回车，例：/tmp、/var/www"]')).toBeNull();
    // 联动复选框随写入目录一并移除
    expect(container.querySelector('form input[type="checkbox"]')).toBeNull();
    // 表单不再重复渲染 3×3 矩阵表
    expect(container.querySelector("form table")).toBeNull();

    // 命令超时独立整洁排版，「允许接入通道」随 /v1 通道一并下线
    const runtimeGrid = container.querySelector(
      '[data-testid="host-runtime-grid"]',
    ) as HTMLElement | null;
    expect(runtimeGrid).toBeTruthy();
    expect(runtimeGrid!.textContent).toContain("命令超时（秒）");
    expect(runtimeGrid!.textContent).not.toContain("允许接入通道");
    const formText = container.textContent ?? "";
    for (const removed of ["允许接入通道", "外部 /v1", "openai_api"]) {
      expect(formText).not.toContain(removed);
    }
    expect(container.querySelector('input[type="checkbox"]')).toBeNull();
  });

  it("默认选中标准受控，提交载荷不含已下线目录与单机规则字段", async () => {
    renderAt(
      <Routes>
        <Route path="/hosts" element={<Hosts />} />
      </Routes>,
      "/hosts",
    );
    await flush();
    click(buttonByText("添加主机"));
    await flush();

    setNativeValue(
      container.querySelector('input[placeholder="例如：生产服务器 / 数据库节点 01"]') as HTMLInputElement,
      "生产节点",
    );
    setNativeValue(
      container.querySelector('input[placeholder="192.168.1.100 或 server.example.com"]') as HTMLInputElement,
      "10.9.9.9",
    );
    setNativeValue(
      container.querySelector('input[placeholder="root / ubuntu / debian"]') as HTMLInputElement,
      "ops",
    );
    await flush();

    click(container.querySelector('form button[type="submit"]') as HTMLButtonElement);
    await flush();

    expect(h.createHost).toHaveLength(1);
    const payload = h.createHost[0];
    expect(payload.security_profile).toBe("guarded");
    expect(payload).not.toHaveProperty("default_cwd");
    expect(payload).not.toHaveProperty("writable_paths");
    expect(payload).not.toHaveProperty("sensitive_paths");
    expect(payload).not.toHaveProperty("custom_rules");
    expect(payload).not.toHaveProperty("allowed_channels");
  });

  it("选择全权自治 / 自定义超时后随提交上报，载荷不含已下线的允许接入通道", async () => {
    renderAt(
      <Routes>
        <Route path="/hosts" element={<Hosts />} />
      </Routes>,
      "/hosts",
    );
    await flush();
    click(buttonByText("添加主机"));
    await flush();

    setNativeValue(
      container.querySelector('input[placeholder="例如：生产服务器 / 数据库节点 01"]') as HTMLInputElement,
      "生产节点",
    );
    setNativeValue(
      container.querySelector('input[placeholder="192.168.1.100 或 server.example.com"]') as HTMLInputElement,
      "10.9.9.9",
    );
    setNativeValue(
      container.querySelector('input[placeholder="root / ubuntu / debian"]') as HTMLInputElement,
      "ops",
    );
    const autoCard = [...container.querySelectorAll("div")].find(
      (d) => d.className.includes("cursor-pointer") && d.textContent?.includes("全权自治"),
    );
    click(autoCard ?? null);
    setNativeValue(
      container.querySelector('input[type="number"][min="5"]') as HTMLInputElement,
      "120",
    );
    await flush();

    click(container.querySelector('form button[type="submit"]') as HTMLButtonElement);
    await flush();

    expect(h.createHost).toHaveLength(1);
    const payload = h.createHost[0];
    expect(payload.security_profile).toBe("autonomous");
    expect(payload.safe_mode).toBe(false);
    expect(payload).not.toHaveProperty("allowed_channels");
    expect(payload.timeout_seconds).toBe(120);
  });

  it("主机卡片不再展示默认目录 / 写入目录与接入通道徽章，画像徽章用统一中文名", async () => {
    h.hosts = [makeHost()];
    renderAt(
      <Routes>
        <Route path="/hosts" element={<Hosts />} />
      </Routes>,
      "/hosts",
    );
    expect(await waitFor(() => Boolean(byText("Prod")))).toBe(true);

    const text = container.textContent ?? "";
    expect(text).not.toContain("默认目录");
    expect(text).not.toContain("写入目录");
    expect(text).not.toContain("允许接入通道");
    expect(text).not.toContain("外部 /v1");
    // 主机卡片不再有通道徽章（Web / QQ 私聊徽章）
    expect(text).not.toContain("QQ 私聊");
    expect(text).toContain("标准受控");
    expect(text).toContain("超时:");
  });

  it("主机卡片「审计记录」按钮跳转 /logs?tab=hosts&host_id=...", async () => {
    h.hosts = [makeHost()];
    function LogsProbe() {
      const location = useLocation();
      return <div data-testid="logs-probe">{`${location.pathname}${location.search}`}</div>;
    }
    renderAt(
      <Routes>
        <Route path="/hosts" element={<Hosts />} />
        <Route path="/logs" element={<LogsProbe />} />
      </Routes>,
      "/hosts",
    );

    expect(await waitFor(() => Boolean(byText("审计记录")))).toBe(true);
    click(buttonByText("审计记录"));
    await flush();

    const probe = container.querySelector('[data-testid="logs-probe"]');
    expect(probe?.textContent).toBe("/logs?tab=hosts&host_id=h1");
  });
});

// ------------------------------------------------------------------
// GeneralSettingsTab.tsx
// ------------------------------------------------------------------
describe("GeneralSettingsTab.tsx 已下线外部 API 访问凭据", () => {
  it("不渲染外部 API 访问凭据卡片，保存时仅提交系统通用提示词", async () => {
    h.settings = { system_prompt: "你是 Memoria 助手", llm_model: "faux" };
    renderAt(<GeneralSettingsTab settings={h.settings} />, "/");
    await flush();

    const text = container.textContent ?? "";
    for (const removed of [
      "外部 API 访问凭据",
      "External API Security",
      "Bearer Token",
      "external_api_token",
      "/v1/chat/completions",
      "生成随机高强度 Token",
      "复制 cURL 请求示例",
    ]) {
      expect(text).not.toContain(removed);
    }
    expect(text).toContain("系统通用提示词");
    expect(text).toContain("系统数据迁移与冷备份");
    // 副标题同步收敛
    expect(text).toContain("系统通用提示词与全量数据冷备份");
    expect(text).not.toContain("外部 API 接入安全鉴权");

    setNativeValue(container.querySelector("textarea") as HTMLTextAreaElement, "新的通用提示词");
    await flush();
    click(buttonByText("保存"));
    await flush();

    expect(h.updateSettings).toHaveLength(1);
    expect(h.updateSettings[0]).toEqual({ system_prompt: "新的通用提示词" });
  });
});

// ------------------------------------------------------------------
// HostAgentTab.tsx
// ------------------------------------------------------------------
describe("HostAgentTab.tsx 主机安全策略 3×3 矩阵与单一黑名单编辑器", () => {
  it("页面主标题为「主机安全策略」，展示 3×3 矩阵与典型命令范围，无敏感路径清单", async () => {
    renderAt(<HostAgentTab settings={{}} />, "/");
    await flush();

    const text = container.textContent ?? "";
    expect(text).toContain("主机安全策略");
    expect(text).not.toContain("主机运维设置");
    expect(text).not.toContain("HostAgent)");
    // 全局敏感路径守卫清单卡片已删除
    expect(text).not.toContain("全局敏感路径守卫清单");
    expect(text).not.toContain("host_sensitive_paths");

    const table = container.querySelector("table") as HTMLTableElement | null;
    expect(table).toBeTruthy();
    const headCells = [...table!.querySelectorAll("thead th")].map((th) =>
      (th.textContent ?? "").trim(),
    );
    expect(headCells).toEqual([
      "安全画像 \\ 风险等级",
      "只读查询 (observe)",
      "变更操作 (mutate)",
      "红线禁令 (forbidden)",
    ]);

    const rows = [...table!.querySelectorAll("tbody tr")];
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => (r.querySelector("td")?.textContent ?? "").trim())).toEqual([
      expect.stringContaining("只读观测"),
      expect.stringContaining("标准受控"),
      expect.stringContaining("全权自治"),
    ]);
    // 3×3 裁决：只读三档全放行；变更仅全权自治放行；红线一律拒绝
    const verdicts = rows.map((r) =>
      [...r.querySelectorAll("td")]
        .slice(1)
        .map((td) => (td.textContent ?? "").trim()),
    );
    expect(verdicts).toEqual([
      ["放行", "拒绝", "拒绝"],
      ["放行", "审批", "拒绝"],
      ["放行", "放行", "拒绝"],
    ]);

    // 三级指令风险典型命令范围说明
    expect(text).toContain("ls / ps / 查看日志与配置");
    expect(text).toContain("服务与容器启停重启 / 写改删文件 / 装包 / 脚本");
    expect(text).toContain("rm -rf / / mkfs / 写块设备 / 关机重启");

    // 只剩一个编辑器（全局红线黑名单）
    expect(container.querySelectorAll("textarea")).toHaveLength(1);
    expect(text).toContain("全局红线正则黑名单");
  });

  it("加载既有红线、恢复推荐规则并仅提交 host_dangerous_patterns", async () => {
    h.settings = {
      host_dangerous_patterns: JSON.stringify(["custom-danger-1"]),
    };
    renderAt(<HostAgentTab settings={h.settings} />, "/");
    await flush();

    let textareas = [...container.querySelectorAll("textarea")] as HTMLTextAreaElement[];
    expect(textareas).toHaveLength(1);
    expect(textareas[0].value).toContain("custom-danger-1");

    const resetButtons = [...container.querySelectorAll("button")].filter((b) =>
      b.textContent?.includes("恢复推荐规则"),
    );
    expect(resetButtons).toHaveLength(1);
    await act(async () => {
      click(resetButtons[0]);
    });
    await flush();

    textareas = [...container.querySelectorAll("textarea")] as HTMLTextAreaElement[];
    expect(textareas[0].value).toBe(RECOMMENDED_HOST_DANGEROUS_PATTERNS.join("\n"));

    setNativeValue(textareas[0], "custom-rule-x");
    await flush();
    click(buttonByText("保存"));
    await flush();

    expect(h.updateSettings).toHaveLength(1);
    expect(h.updateSettings[0]).toEqual({ host_dangerous_patterns: ["custom-rule-x"] });
  });
});

// ------------------------------------------------------------------
// QQBotTab.tsx
// ------------------------------------------------------------------
describe("QQBotTab.tsx 纯私聊（无群聊残留）", () => {
  it("不渲染任何群聊开关/群白名单，且保存载荷不含 group_* 字段", async () => {
    h.qqSettings = {
      enabled: "true",
      app_id: "123",
      client_secret: "",
      c2c_enabled: "true",
      user_allowlist: "[]",
      allow_unlisted_users: "false",
      max_queue_size: "32",
      run_timeout_seconds: "300",
    };
    renderAt(<QQBotTab qqSettings={h.qqSettings} />, "/");
    await flush();

    const text = container.textContent ?? "";
    expect(text).toContain("QQ Bot 私聊通道设置");
    expect(text).toContain("启用私聊 (C2C)");
    for (const forbidden of ["群白名单", "群聊开关", "允许群", "群号", "群审批"]) {
      expect(text).not.toContain(forbidden);
    }
    // 没有任何输入控件提到群
    for (const el of [...container.querySelectorAll("input,textarea")]) {
      expect((el.getAttribute("placeholder") ?? "").includes("群")).toBe(false);
    }

    click(buttonByText("保存"));
    await flush();
    expect(h.updateQQSettings).toHaveLength(1);
    const payload = h.updateQQSettings[0];
    expect(Object.keys(payload).some((k) => k.startsWith("group"))).toBe(false);
    expect(payload.c2c_enabled).toBe(true);
    expect(Array.isArray(payload.user_allowlist)).toBe(true);
  });
});

// ------------------------------------------------------------------
// AgenticChat.tsx
// ------------------------------------------------------------------
function startStream() {
  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  act(() => {
    setNativeValue(textarea, "巡检主机");
  });
  act(() => {
    textarea.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

function makeSession(over: Partial<any> = {}) {
  return {
    id: "s1",
    title: "会话一",
    thinkingLevel: "medium",
    scope: {
      kbIds: [],
      hostIds: ["h1"],
      hostDynamicGrants: [],
      webSearch: false,
      subagentEnabled: true,
    },
    ...over,
  };
}

describe("AgenticChat.tsx 会话权限收紧下线与审批卡片", () => {
  it("已激活主机也不渲染常驻胶囊栏 / 收紧下拉框 / 动态授权底栏", async () => {
    h.settings = { llm_model: "faux", default_provider: "faux" };
    h.hosts = [makeHost({ security_profile: "guarded" })];
    h.sessions = [
      makeSession({
        scope: {
          kbIds: [],
          hostIds: ["h1"],
          hostDynamicGrants: [
            { id: "g1", hostId: "h1", signature: "systemctl restart *", createdAt: 1 },
          ],
          webSearch: false,
          subagentEnabled: true,
        },
      }),
    ];
    h.messages = [];
    renderAt(
      <Routes>
        <Route path="/agentic-chat/:sessionId" element={<AgenticChat />} />
      </Routes>,
      "/agentic-chat/s1",
    );
    await flush();
    await flush();

    const text = container.textContent ?? "";
    expect(text).not.toContain("会话挂载");
    expect(text).not.toContain("已挂载");
    expect(text).not.toContain("动态授权生效");
    expect(text).not.toContain("清空动态授权");
    expect(text).not.toContain("上限 标准受控");
    expect(text).not.toContain("收紧为");

    const selects = [...container.querySelectorAll("select")];
    expect(selects.some((s) => [...s.options].some((o) => o.textContent?.includes("收紧为")))).toBe(
      false,
    );
    const buttons = [...container.querySelectorAll("button")].map((b) => b.textContent ?? "");
    expect(buttons.some((t) => t.includes("受控主机"))).toBe(false);
    expect(buttons.some((t) => t.includes("知识库"))).toBe(false);
  });

  it("审批卡片展示风险等级 / 三态按钮，拒绝原因正确回传且无跨目录警告条", async () => {
    h.settings = { llm_model: "faux", default_provider: "faux" };
    h.hosts = [makeHost({ security_profile: "guarded" })];
    h.sessions = [makeSession()];
    h.messages = [];
    renderAt(
      <Routes>
        <Route path="/agentic-chat/:sessionId" element={<AgenticChat />} />
      </Routes>,
      "/agentic-chat/s1",
    );
    await flush();

    startStream();
    await act(async () => {
      pushEvent({ type: "init", session_id: "s1", message_id: "msg_1", user_message_id: "user_1" });
      pushEvent({
        type: "approval_required",
        approval_id: "appr_reject",
        tool_call_id: "call_r",
        host_id: "h1",
        host_name: "Prod",
        command: "systemctl restart nginx",
        risk_tier: "mutate",
        action_signature: "systemctl restart *",
      });
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(await waitFor(() => Boolean(byText("主机操作执行审批请求")))).toBe(true);
    expect(container.textContent).toContain("风险等级：变更操作");
    expect(container.textContent).not.toContain("跨出工作目录");
    expect(container.textContent).not.toContain("允许写入目录");
    expect(container.textContent).toContain("本会话允许「systemctl restart *」");
    expect(container.textContent).toContain("允许本次");
    expect(container.textContent).toContain("拒绝执行");

    const reasonInput = container.querySelector(
      'input[placeholder="拒绝执行时可填写原因或替代指示（选填）"]',
    ) as HTMLInputElement;
    setNativeValue(reasonInput, "先导出线程栈");
    await flush();
    click(buttonByText("拒绝执行"));
    await flush();

    expect(h.respond).toEqual([
      { id: "appr_reject", payload: { decision: "reject", reason: "先导出线程栈" } },
    ]);
  });

  it("历史 risk_tier（operate / sensitive_read）在审批卡上优雅回退为三级标签", async () => {
    h.settings = { llm_model: "faux", default_provider: "faux" };
    h.hosts = [makeHost({ security_profile: "guarded" })];
    h.sessions = [makeSession()];
    h.messages = [];
    renderAt(
      <Routes>
        <Route path="/agentic-chat/:sessionId" element={<AgenticChat />} />
      </Routes>,
      "/agentic-chat/s1",
    );
    await flush();

    startStream();
    await act(async () => {
      pushEvent({ type: "init", session_id: "s1", message_id: "msg_1", user_message_id: "user_1" });
      pushEvent({
        type: "approval_required",
        approval_id: "appr_legacy_operate",
        tool_call_id: "call_lo",
        host_id: "h1",
        host_name: "Prod",
        command: "systemctl restart nginx",
        risk_tier: "operate",
      });
      pushEvent({
        type: "approval_required",
        approval_id: "appr_legacy_sensitive",
        tool_call_id: "call_ls",
        host_id: "h1",
        host_name: "Prod",
        command: "cat .env",
        risk_tier: "sensitive_read",
      });
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(await waitFor(() => Boolean(byText("主机操作执行审批请求")))).toBe(true);
    expect(container.textContent).toContain("风险等级：变更操作");
    expect(container.textContent).toContain("风险等级：只读查询");
    expect(container.textContent).not.toContain("风险等级：operate");
    expect(container.textContent).not.toContain("风险等级：sensitive_read");
    expect(container.textContent).not.toContain("风险等级：观测");
  });

  it("允许本次回传布尔、本会话允许回传 approve_session 三态载荷", async () => {
    h.settings = { llm_model: "faux", default_provider: "faux" };
    h.hosts = [makeHost({ security_profile: "guarded" })];
    h.sessions = [makeSession()];
    h.messages = [];
    renderAt(
      <Routes>
        <Route path="/agentic-chat/:sessionId" element={<AgenticChat />} />
      </Routes>,
      "/agentic-chat/s1",
    );
    await flush();

    startStream();
    await act(async () => {
      pushEvent({ type: "init", session_id: "s1", message_id: "msg_1", user_message_id: "user_1" });
      pushEvent({
        type: "approval_required",
        approval_id: "appr_once",
        tool_call_id: "call_a",
        host_id: "h1",
        host_name: "Prod",
        command: "systemctl restart nginx",
        risk_tier: "mutate",
        action_signature: "systemctl restart *",
      });
      pushEvent({
        type: "approval_required",
        approval_id: "appr_session",
        tool_call_id: "call_b",
        host_id: "h1",
        host_name: "Prod",
        command: "systemctl restart redis",
        risk_tier: "mutate",
        action_signature: "systemctl restart *",
      });
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(await waitFor(() => Boolean(byText("主机操作执行审批请求")))).toBe(true);
    await waitFor(() => container.querySelectorAll('button').length > 0);

    // 允许本次（第一张卡）
    click(buttonByText("允许本次"));
    await flush();
    // 本会话允许（第二张卡）
    const sessionBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("本会话允许"),
    );
    click(sessionBtn ?? null);
    await flush();

    expect(h.respond).toEqual(
      expect.arrayContaining([
        { id: "appr_once", payload: true },
        { id: "appr_session", payload: { decision: "approve_session" } },
      ]),
    );
  });
});

// ------------------------------------------------------------------
// Logs.tsx
// ------------------------------------------------------------------
describe("Logs.tsx 主机审计 Tab 与深链接", () => {
  it("默认激活主机审计 Tab，无「调用日志」入口，通道筛选不含外部 /v1", async () => {
    h.hosts = [makeHost()];
    renderAt(
      <Routes>
        <Route path="/logs" element={<Logs />} />
      </Routes>,
      "/logs",
    );
    await flush();
    await flush();

    for (const tab of ["主机审计", "QQBot 监控", "系统日志"]) {
      expect(byText(tab)).toBeTruthy();
    }
    expect(byText("调用日志")).toBeNull();
    // 默认落在主机审计面板
    expect(container.textContent).toContain("清空主机审计");
    expect(container.textContent).not.toContain("外部 API 交互记录");

    const channelSelect = [...container.querySelectorAll("select")].find((s) =>
      [...s.options].some((o) => (o.textContent ?? "").trim() === "全部通道"),
    ) as HTMLSelectElement;
    expect(channelSelect).toBeTruthy();
    expect([...channelSelect.options].map((o) => (o.textContent ?? "").trim())).toEqual([
      "全部通道",
      "Web 控制台",
      "QQ 私聊",
      "MCP 通道",
    ]);
    expect(channelSelect.querySelector('option[value="openai_api"]')).toBeNull();
    expect(container.textContent).not.toContain("外部 /v1");
  });

  it("支持 ?tab=qqbot 与 ?tab=system 深链接切换", async () => {
    renderAt(
      <Routes>
        <Route path="/logs" element={<Logs />} />
      </Routes>,
      "/logs?tab=qqbot",
    );
    await flush();
    await flush();
    expect(container.textContent).toContain("暂无 QQBot 审计流水");

    act(() => root?.unmount());
    container.remove();

    renderAt(
      <Routes>
        <Route path="/logs" element={<Logs />} />
      </Routes>,
      "/logs?tab=system",
    );
    await flush();
    await flush();
    expect(container.textContent).toContain("暂无匹配的系统运行日志");
  });

  it("主机审计三级风险筛选器与统一风险徽章（含历史 operate 回退）", async () => {
    h.hosts = [makeHost()];
    h.hostAudits = [
      {
        id: "audit_1",
        timestamp: "2026-01-02T03:04:05.000Z",
        session_id: "s1",
        channel: "web",
        host_id: "h1",
        host_name: "Prod",
        tool_name: "host_exec",
        command: "systemctl restart nginx",
        risk_tier: "operate",
        effective_profile: "ops_trusted",
        verdict: "approved",
        approval_id: "appr_1",
        reject_reason: null,
        exit_code: 0,
        duration_ms: 12,
        output_preview: "DB_PASSWORD=[REDACTED]\n[REDACTED PRIVATE KEY]",
      },
    ];
    renderAt(
      <Routes>
        <Route path="/logs" element={<Logs />} />
      </Routes>,
      "/logs?tab=hosts&host_id=h1",
    );
    await flush();
    await flush();

    // 三个 Tab 存在，「调用日志 (invocations)」已彻底下线
    for (const tab of ["主机审计", "QQBot 监控", "系统日志"]) {
      expect(byText(tab)).toBeTruthy();
    }
    expect(byText("调用日志")).toBeNull();
    expect(container.textContent).not.toContain("invocations");

    // 风险等级筛选同步为三级
    const riskSelect = [...container.querySelectorAll("select")].find((s) =>
      [...s.options].some((o) => o.textContent?.trim() === "全部风险"),
    ) as HTMLSelectElement;
    expect(riskSelect).toBeTruthy();
    expect([...riskSelect.options].map((o) => (o.textContent ?? "").trim())).toEqual([
      "全部风险",
      "只读查询 (observe)",
      "变更操作 (mutate)",
      "红线禁令 (forbidden)",
    ]);

    // 深链接自动带 host_id 筛选（首次挂载可能先以空筛选拉取，随后由 ?host_id= 触发重取）
    expect(await waitFor(() => h.auditParams.some((p) => p.host_id === "h1"))).toBe(true);
    // 审计行渲染，历史 operate 风险等级回退为「变更操作」
    expect(await waitFor(() => Boolean(byText("systemctl restart nginx")))).toBe(true);
    const auditRow = [...container.querySelectorAll("tr")].find((r) =>
      r.textContent?.includes("systemctl restart nginx"),
    );
    expect(auditRow?.textContent).toContain("变更操作");
    expect(auditRow?.textContent).not.toContain("operate");

    // 点击行展开，展示脱敏输出预览
    click(auditRow ?? null);
    await flush();
    expect(container.textContent).toContain("脱敏输出预览：");
    expect(container.textContent).toContain("DB_PASSWORD=[REDACTED]");
    expect(container.textContent).toContain("[REDACTED PRIVATE KEY]");

    // 清空该主机审计
    const clearBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("清空该主机审计"),
    );
    click(clearBtn ?? null);
    await flush();
    expect(h.clearHostAudits).toContain("h1");
  });
});

// ------------------------------------------------------------------
// QQBot 风险标签历史值归一化
// ------------------------------------------------------------------
describe("QQBot riskTierLabel 历史风险归一化", () => {
  it("sensitive_read / 大写 OBSERVE / 空值映射只读查询，operate 映射变更操作", async () => {
    const { riskTierLabel } = await import("../src/qqbot/service.ts");
    expect(riskTierLabel("sensitive_read")).toBe("只读查询");
    expect(riskTierLabel("OBSERVE")).toBe("只读查询");
    expect(riskTierLabel("")).toBe("只读查询");
    expect(riskTierLabel(null)).toBe("只读查询");
    expect(riskTierLabel(undefined)).toBe("只读查询");
    expect(riskTierLabel("operate")).toBe("变更操作");
    expect(riskTierLabel("MUTATE")).toBe("变更操作");
    expect(riskTierLabel("forbidden")).toBe("红线禁令");
  });
});
