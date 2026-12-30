import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type FauxProviderHandle,
  type FauxResponseStep,
} from "@earendil-works/pi-ai/providers/faux";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoriaAgentRuntime } from "../src/agent/runtime.ts";
import { AppDatabase } from "../src/db/database.ts";
import { createApp } from "../src/server/app.ts";

/** 逐条渲染发往上游模型的上下文消息（system 段落合并 content 与 sections）。 */
function messageText(message: any): string {
  if (message?.role === "system") {
    const sections = message.sections
      ? Object.values(message.sections).filter(Boolean).join("\n\n")
      : "";
    const content = typeof message.content === "string" ? message.content : "";
    return [content, sections as string].filter(Boolean).join("\n\n");
  }
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block: any) => {
        if (typeof block?.text === "string") return block.text;
        if (typeof block?.thinking === "string") return block.thinking;
        return JSON.stringify(block);
      })
      .join("\n");
  }
  return "";
}

function transcriptText(context: any): string {
  return (context?.messages ?? []).map((m: any) => `${m.role}:\n${messageText(m)}`).join("\n\n");
}

/** 重放 transcript 中的 system 消息，得到本次请求真正可用的工具名列表。 */
function transcriptTools(context: any): string[] {
  const names: string[] = [];
  for (const message of context?.messages ?? []) {
    if (message?.role !== "system") continue;
    for (const tool of message.toolsAdded ?? []) {
      if (typeof tool?.name === "string") names.push(tool.name);
    }
    for (const tool of message.toolsRemoved ?? []) {
      const index = names.indexOf(String(tool?.name));
      if (index >= 0) names.splice(index, 1);
    }
  }
  return names;
}

interface Step {
  prompt: string;
  tools: string[];
}

interface Scenario {
  db: AppDatabase;
  faux: FauxProviderHandle;
  runtime: MemoriaAgentRuntime;
  app: ReturnType<typeof createApp>;
  executed: string[];
  steps: Step[];
}

/** 记录每次发往上游模型的系统提示词与工具集。 */
function captureStep(steps: Step[], respond: () => any): FauxResponseStep {
  return ((context: any) => {
    steps.push({ prompt: transcriptText(context), tools: transcriptTools(context) });
    return respond();
  }) as FauxResponseStep;
}

async function createScenario(): Promise<Scenario> {
  const db = new AppDatabase(":memory:");
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "faux-reasoner", name: "Faux Reasoner", reasoning: true }],
  });
  const executed: string[] = [];
  const runtime = await MemoriaAgentRuntime.create({
    db,
    customProviders: [faux.provider],
    hostRunner: async (host, cmd) => {
      executed.push(cmd);
      return { exitCode: 0, stdout: `[${host.name}] OK: ${cmd}`, stderr: "" };
    },
  });
  db.setSetting("default_provider", "faux");
  db.setSetting("llm_model", "faux-reasoner");
  return { db, faux, runtime, app: createApp(runtime), executed, steps: [] };
}

async function waitIdle(scenario: Scenario, durableId: number): Promise<void> {
  const conv = await scenario.runtime.harness.conversation(durableId as any, BACKGROUND_CONTEXT);
  await conv!.waitForIdle(BACKGROUND_CONTEXT);
}

async function submit(
  scenario: Scenario,
  body: Record<string, unknown>,
  conversationId = "new",
): Promise<{ id: string; durableId: number }> {
  const res = await scenario.app.request(`/api/conversations/${conversationId}/submit`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ modelProvider: "faux", modelId: "faux-reasoner", ...body }),
  });
  expect(res.status).toBe(200);
  const parsed = (await res.json()) as any;
  return parsed.conversation as { id: string; durableId: number };
}

function toolOutputs(msgs: Awaited<ReturnType<MemoriaAgentRuntime["getConversationMessages"]>>): string[] {
  return (msgs ?? [])
    .flatMap((m) => m.trace?.spans ?? [])
    .filter((s) => s.type === "tool")
    .map((s) => String((s.data as any)?.output ?? ""));
}

const HEAVY_TOOLS = ["kb_search", "kb_read", "host_exec", "host_read_log"];
const DISCOVERY_TOOLS = [
  "activate_host",
  "activate_knowledge_base",
  "delegate_subagent",
  "list_hosts",
  "list_knowledge_bases",
  // ADR-0016：受限结果回读工具在主、子会话共有的基础扩展上，不预注任何资源实例。
  "read_tool_result",
];

describe("工单01：Level 0 零预注", () => {
  let scenario: Scenario;

  beforeEach(async () => {
    scenario = await createScenario();
  });

  afterEach(async () => {
    await scenario?.runtime.close();
  });

  it("新建会话普通提问时系统提示词不含任何实例，工具集只有主会话发现/激活工具", async () => {
    const kb = scenario.db.createKB({ name: "运维手册", description: "Nginx 排障指南" });
    const host = scenario.runtime.hostManager.createHost({
      name: "hk-edge-01",
      host: "203.0.113.77",
      port: 22222,
      username: "deploy_user_xyz",
      description: "香港边缘节点",
      tags: ["edge", "hk"],
      security_profile: "guarded",
    });

    scenario.faux.setResponses([
      captureStep(scenario.steps, () => fauxAssistantMessage([fauxText("你好，有什么可以帮你？")])),
    ]);

    const conv = await submit(scenario, { content: "帮我写一个快速排序" });
    await waitIdle(scenario, conv.durableId);

    expect(scenario.steps).toHaveLength(1);
    const { prompt, tools } = scenario.steps[0];

    // 系统提示词保持零实例知情：无切片、无名称、无连接标识。
    expect(prompt).not.toContain("<knowledge_bases>");
    expect(prompt).not.toContain("<controlled_hosts>");
    expect(prompt).not.toContain("运维手册");
    expect(prompt).not.toContain("hk-edge-01");
    expect(prompt).not.toContain("203.0.113.77");
    expect(prompt).not.toContain(kb.id);
    expect(prompt).not.toContain(host.id);
    // 发现扩展本身必须常驻主会话。
    expect(prompt).toContain("<resource_discovery>");

    // 工具集只有轻量目录发现与激活工具 + 子智能体委派。
    expect([...tools].sort()).toEqual(DISCOVERY_TOOLS);
    for (const heavy of HEAVY_TOOLS) {
      expect(tools).not.toContain(heavy);
    }

    const scope = scenario.runtime.db.getConversation(conv.id)!.scope;
    expect(scope.kbIds).toEqual([]);
    expect(scope.hostIds).toEqual([]);
  });
});

describe("工单01：list_* 目录发现与严格确认", () => {
  let scenario: Scenario;

  beforeEach(async () => {
    scenario = await createScenario();
  });

  afterEach(async () => {
    await scenario?.runtime.close();
  });

  it("list_hosts 仅输出脱敏目录（无 IP / 端口 / 用户名 / 代理地址），并重申未点名严禁激活", async () => {
    const host = scenario.runtime.hostManager.createHost({
      name: "hk-edge-01",
      host: "203.0.113.77",
      port: 22222,
      username: "deploy_user_xyz",
      description: "香港边缘节点",
      tags: ["edge", "hk"],
      security_profile: "guarded",
      proxy_url: "socks5h://proxyuser:proxypass@proxy.example.net:1080",
    });

    scenario.faux.setResponses([
      captureStep(scenario.steps, () =>
        fauxAssistantMessage([fauxToolCall("list_hosts", {}, { id: "list_1" })], {
          stopReason: "toolUse",
        }),
      ),
      captureStep(scenario.steps, () => fauxAssistantMessage([fauxText("请确认你要操作哪台主机。")])),
    ]);

    const conv = await submit(scenario, { content: "帮我看看我的机器" });
    await waitIdle(scenario, conv.durableId);

    const output = toolOutputs(await scenario.runtime.getConversationMessages(conv.id)).join("\n");
    expect(output).toContain(host.id);
    expect(output).toContain("hk-edge-01");
    expect(output).toContain("香港边缘节点");
    expect(output).toContain("edge");
    expect(output).toContain("securityProfile=guarded");
    expect(output).toContain("禁止自动激活");

    // ADR-0011：连接标识绝不出现在模型上下文里。
    for (const secret of ["203.0.113.77", "22222", "deploy_user_xyz", "proxy.example.net", "proxypass"]) {
      expect(output).not.toContain(secret);
      expect(scenario.steps[1].prompt).not.toContain(secret);
    }

    // 仅列目录、未点名 => 不得解锁执行工具，也不得写入作用域。
    expect(scenario.steps[1].tools).not.toContain("host_exec");
    expect(scenario.steps[1].prompt).not.toContain("<controlled_hosts>");
    expect(scenario.runtime.db.getConversation(conv.id)!.scope.hostIds).toEqual([]);
  });

  it("目录为空时明确告知，且知识库目录同样重申禁止自动激活", async () => {
    scenario.faux.setResponses([
      captureStep(scenario.steps, () =>
        fauxAssistantMessage([fauxToolCall("list_knowledge_bases", {}, { id: "list_kb_empty" })], {
          stopReason: "toolUse",
        }),
      ),
      captureStep(scenario.steps, () =>
        fauxAssistantMessage([fauxToolCall("list_hosts", {}, { id: "list_host_empty" })], {
          stopReason: "toolUse",
        }),
      ),
      captureStep(scenario.steps, () => fauxAssistantMessage([fauxText("目前还没有可用资源。")])),
    ]);

    const conv = await submit(scenario, { content: "查一下我的知识库" });
    await waitIdle(scenario, conv.durableId);

    const outputs = toolOutputs(await scenario.runtime.getConversationMessages(conv.id)).join("\n");
    expect(outputs).toContain("尚未创建任何知识库");
    expect(outputs).toContain("尚未登记任何受控主机");
  });
});

describe("工单01：同轮动态激活与多轮驻留", () => {
  let scenario: Scenario;

  beforeEach(async () => {
    scenario = await createScenario();
  });

  afterEach(async () => {
    await scenario?.runtime.close();
  });

  it("自然语言指名主机：list_hosts -> activate_host -> host_exec 同轮解锁并持续驻留", async () => {
    const host = scenario.runtime.hostManager.createHost({
      name: "hk-edge-01",
      host: "203.0.113.77",
      username: "deploy_user_xyz",
      description: "香港边缘节点",
      security_profile: "guarded",
    });

    scenario.faux.setResponses([
      captureStep(scenario.steps, () =>
        fauxAssistantMessage([fauxToolCall("list_hosts", {}, { id: "h_list" })], { stopReason: "toolUse" }),
      ),
      captureStep(scenario.steps, () =>
        fauxAssistantMessage(
          [fauxToolCall("activate_host", { host_ids: [host.id] }, { id: "h_act" })],
          { stopReason: "toolUse" },
        ),
      ),
      captureStep(scenario.steps, () =>
        fauxAssistantMessage(
          [fauxToolCall("host_exec", { host_id: host.id, command: "uptime" }, { id: "h_exec" })],
          { stopReason: "toolUse" },
        ),
      ),
      captureStep(scenario.steps, () => fauxAssistantMessage([fauxText("hk-edge-01 负载正常。")])),
    ]);

    const conv = await submit(scenario, { content: "帮我在 hk-edge-01 上看看负载" });
    await waitIdle(scenario, conv.durableId);

    // 激活前的请求不得暴露执行工具。
    expect(scenario.steps[0].tools).not.toContain("host_exec");
    expect(scenario.steps[1].tools).not.toContain("host_exec");
    // 同轮下一步立即注入切片并解锁 host_exec / host_read_log。
    expect(scenario.steps[2].prompt).toContain("<controlled_hosts>");
    expect(scenario.steps[2].prompt).toContain(`- [${host.id}] hk-edge-01 (securityProfile=guarded)`);
    expect(scenario.steps[2].tools).toContain("host_exec");
    expect(scenario.steps[2].tools).toContain("host_read_log");
    expect(scenario.steps[2].prompt).not.toContain("203.0.113.77");
    expect(scenario.executed.some((cmd) => cmd.includes("uptime"))).toBe(true);

    const scope = scenario.runtime.db.getConversation(conv.id)!.scope;
    expect(scope.hostIds).toEqual([host.id]);
    const audits = scenario.db.listHostAuditLogs({ hostId: host.id });
    expect(audits.items.some((a) => a.channel === "web" && a.verdict === "auto_allowed")).toBe(true);

    // 下一轮普通追问：无需二次激活即已驻留。
    scenario.steps.length = 0;
    scenario.faux.setResponses([
      captureStep(scenario.steps, () =>
        fauxAssistantMessage(
          [fauxToolCall("host_read_log", { host_id: host.id, path: "/var/log/nginx/error.log" }, { id: "h_log" })],
          { stopReason: "toolUse" },
        ),
      ),
      captureStep(scenario.steps, () => fauxAssistantMessage([fauxText("日志没有异常。")])),
    ]);
    await submit(scenario, { content: "好，继续看下日志" }, conv.id);
    await waitIdle(scenario, conv.durableId);

    expect(scenario.steps[0].prompt).toContain("<controlled_hosts>");
    expect(scenario.steps[0].tools).toContain("host_read_log");
    expect(scenario.executed.some((cmd) => cmd.includes("tail -n"))).toBe(true);
    expect(scenario.runtime.db.getConversation(conv.id)!.scope.hostIds).toEqual([host.id]);
  });

  it("自然语言指名知识库：list_knowledge_bases -> activate_knowledge_base -> kb_search 同轮解锁并驻留", async () => {
    const kb = scenario.db.createKB({ name: "运维手册", description: "Nginx 排障指南" });
    await scenario.runtime.pipeline.ingest({
      kbId: kb.id,
      filename: "nginx.md",
      contentBuffer: Buffer.from("Nginx 502 Bad Gateway 通常是上游 PHP-FPM 进程池耗尽导致。", "utf8"),
    });

    scenario.faux.setResponses([
      captureStep(scenario.steps, () =>
        fauxAssistantMessage([fauxToolCall("list_knowledge_bases", {}, { id: "kb_list" })], {
          stopReason: "toolUse",
        }),
      ),
      captureStep(scenario.steps, () =>
        fauxAssistantMessage(
          [fauxToolCall("activate_knowledge_base", { kb_ids: [kb.id] }, { id: "kb_act" })],
          { stopReason: "toolUse" },
        ),
      ),
      captureStep(scenario.steps, () =>
        fauxAssistantMessage([fauxToolCall("kb_search", { query: "502" }, { id: "kb_search_1" })], {
          stopReason: "toolUse",
        }),
      ),
      captureStep(scenario.steps, () => fauxAssistantMessage([fauxText("502 一般是 PHP-FPM 进程池耗尽。")])),
    ]);

    const conv = await submit(scenario, { content: "查下运维手册里的 502 排障记录" });
    await waitIdle(scenario, conv.durableId);

    expect(scenario.steps[0].tools).not.toContain("kb_search");
    expect(scenario.steps[1].tools).not.toContain("kb_search");
    expect(scenario.steps[2].prompt).toContain("<knowledge_bases>");
    expect(scenario.steps[2].prompt).toContain("运维手册");
    expect(scenario.steps[2].tools).toContain("kb_search");
    expect(scenario.steps[2].tools).toContain("kb_read");

    const outputs = toolOutputs(await scenario.runtime.getConversationMessages(conv.id)).join("\n");
    expect(outputs).toContain("PHP-FPM");

    const scope = scenario.runtime.db.getConversation(conv.id)!.scope;
    expect(scope.kbIds).toEqual([kb.id]);

    // 下一轮追问仍驻留。
    scenario.steps.length = 0;
    scenario.faux.setResponses([
      captureStep(scenario.steps, () => fauxAssistantMessage([fauxText("已按手册结论回答。")])),
    ]);
    await submit(scenario, { content: "那怎么缓解？" }, conv.id);
    await waitIdle(scenario, conv.durableId);
    expect(scenario.steps[0].prompt).toContain("<knowledge_bases>");
    expect(scenario.steps[0].tools).toContain("kb_search");
  });
});

describe("工单01：Web @ 直达激活与增量合并保护", () => {
  let scenario: Scenario;

  beforeEach(async () => {
    scenario = await createScenario();
  });

  afterEach(async () => {
    await scenario?.runtime.close();
  });

  it("activateKbIds / activateHostIds 首轮即直达激活，后续轮次不覆盖已激活资源", async () => {
    const kb = scenario.db.createKB({ name: "运维手册", description: "Nginx 排障指南" });
    await scenario.runtime.pipeline.ingest({
      kbId: kb.id,
      filename: "nginx.md",
      contentBuffer: Buffer.from("Nginx 502 Bad Gateway 通常是上游 PHP-FPM 进程池耗尽导致。", "utf8"),
    });
    const host = scenario.runtime.hostManager.createHost({
      name: "hk-edge-01",
      host: "203.0.113.77",
      username: "deploy_user_xyz",
      security_profile: "autonomous",
    });

    scenario.faux.setResponses([
      captureStep(scenario.steps, () => fauxAssistantMessage([fauxText("已准备就绪。")])),
    ]);

    const conv = await submit(scenario, {
      content: "@运维手册 @hk-edge-01 帮我一起排查",
      activateKbIds: [kb.id],
      activateHostIds: [host.id],
    });
    await waitIdle(scenario, conv.durableId);

    // 首轮请求无需 list_* / activate_* 即已挂载切片与执行工具。
    expect(scenario.steps[0].prompt).toContain("<knowledge_bases>");
    expect(scenario.steps[0].prompt).toContain("<controlled_hosts>");
    expect(scenario.steps[0].tools).toContain("kb_search");
    expect(scenario.steps[0].tools).toContain("host_exec");
    // 直达激活只花一次上游请求，没有额外的目录查询/激活回合。
    expect(scenario.steps).toHaveLength(1);
    const firstTurnTools = (await scenario.runtime.getConversationMessages(conv.id))!
      .flatMap((m) => m.trace?.spans ?? [])
      .filter((s) => s.type === "tool")
      .map((s) => s.name);
    for (const discoveryTool of [
      "list_knowledge_bases",
      "activate_knowledge_base",
      "list_hosts",
      "activate_host",
    ]) {
      expect(firstTurnTools).not.toContain(discoveryTool);
    }

    // 伪造一条会话动态授权，验证后续仅切 webSearch 时不会丢失。
    const grant = {
      id: "g1",
      hostId: host.id,
      signature: "systemctl restart *",
      createdAt: Date.now(),
    };
    const current = scenario.runtime.db.getConversation(conv.id)!;
    scenario.db.updateConversationMeta(conv.id, {
      scope: { ...current.scope, hostDynamicGrants: [grant] },
    });

    // 第 2 轮：不传 activate*，仅切换 webSearch。
    scenario.steps.length = 0;
    scenario.faux.setResponses([
      captureStep(scenario.steps, () => fauxAssistantMessage([fauxText("继续。")])),
    ]);
    await submit(scenario, { content: "继续", scope: { webSearch: true } }, conv.id);
    await waitIdle(scenario, conv.durableId);

    expect(scenario.steps[0].tools).toContain("kb_search");
    expect(scenario.steps[0].tools).toContain("host_exec");
    expect(scenario.steps[0].tools).toContain("web_search");
    expect(scenario.steps[0].prompt).toContain("<controlled_hosts>");

    const merged = scenario.runtime.db.getConversation(conv.id)!.scope;
    expect(merged.kbIds).toEqual([kb.id]);
    expect(merged.hostIds).toEqual([host.id]);
    expect(merged.webSearch).toBe(true);
    expect(merged.hostDynamicGrants?.map((g) => g.signature)).toEqual(["systemctl restart *"]);

    // 第 3 轮：普通追问（无 scope、无 activate*）同样不得清空。
    scenario.steps.length = 0;
    scenario.faux.setResponses([
      captureStep(scenario.steps, () => fauxAssistantMessage([fauxText("仍然在。")])),
    ]);
    await submit(scenario, { content: "好，继续看下日志" }, conv.id);
    await waitIdle(scenario, conv.durableId);

    expect(scenario.steps[0].tools).toContain("host_exec");
    expect(scenario.steps[0].tools).toContain("kb_search");
    const persisted = scenario.runtime.db.getConversation(conv.id)!.scope;
    expect(persisted.kbIds).toEqual([kb.id]);
    expect(persisted.hostIds).toEqual([host.id]);
  });

  it("过滤数据库中不存在的激活 ID，不写入作用域", async () => {
    scenario.faux.setResponses([
      captureStep(scenario.steps, () => fauxAssistantMessage([fauxText("收到。")])),
    ]);
    const conv = await submit(scenario, {
      content: "你好",
      activateKbIds: ["kb_missing"],
      activateHostIds: ["host_missing"],
    });
    await waitIdle(scenario, conv.durableId);

    const scope = scenario.runtime.db.getConversation(conv.id)!.scope;
    expect(scope.kbIds).toEqual([]);
    expect(scope.hostIds).toEqual([]);
    expect(scenario.steps[0].tools).not.toContain("kb_search");
    expect(scenario.steps[0].tools).not.toContain("host_exec");
  });
});

describe("工单01：Subagent 发现/激活工具隔离", () => {
  let scenario: Scenario;

  beforeEach(async () => {
    scenario = await createScenario();
  });

  afterEach(async () => {
    await scenario?.runtime.close();
  });

  it("子会话不暴露 list_* / activate_*，只继承父会话已激活的 kb_* / host_*", async () => {
    const kb = scenario.db.createKB({ name: "运维手册", description: "Nginx 排障指南" });
    await scenario.runtime.pipeline.ingest({
      kbId: kb.id,
      filename: "nginx.md",
      contentBuffer: Buffer.from("Nginx 502 Bad Gateway 通常是上游 PHP-FPM 进程池耗尽导致。", "utf8"),
    });
    const host = scenario.runtime.hostManager.createHost({
      name: "hk-edge-01",
      host: "203.0.113.77",
      username: "deploy_user_xyz",
      security_profile: "guarded",
    });

    scenario.faux.setResponses([
      captureStep(scenario.steps, () =>
        fauxAssistantMessage(
          [fauxToolCall("delegate_subagent", { task: "深度分析 502 与主机负载" }, { id: "sub_1" })],
          { stopReason: "toolUse" },
        ),
      ),
      // 子会话的请求（第 2 次上游调用）
      captureStep(scenario.steps, () => fauxAssistantMessage([fauxText("子智能体结论：进程池不足。")])),
      // 父会话汇总
      captureStep(scenario.steps, () => fauxAssistantMessage([fauxText("汇总：进程池不足。")])),
    ]);

    const conv = await submit(scenario, {
      content: "深度排查一下",
      activateKbIds: [kb.id],
      activateHostIds: [host.id],
    });
    await waitIdle(scenario, conv.durableId);

    expect(scenario.steps).toHaveLength(3);
    const child = scenario.steps[1];
    for (const discoveryTool of [
      "list_knowledge_bases",
      "activate_knowledge_base",
      "list_hosts",
      "activate_host",
    ]) {
      expect(child.tools).not.toContain(discoveryTool);
    }
    expect(child.tools).not.toContain("delegate_subagent");
    expect(child.tools).toContain("kb_search");
    expect(child.tools).toContain("host_exec");
    expect(child.prompt).toContain("<knowledge_bases>");
    expect(child.prompt).toContain("<controlled_hosts>");
  });
});

describe("工单01：通道下线与主机通道收敛", () => {
  let scenario: Scenario;

  beforeEach(async () => {
    scenario = await createScenario();
  });

  afterEach(async () => {
    await scenario?.runtime.close();
  });

  it("/v1/models、/v1/chat/completions 与 /api/logs/invocations 一律 404", async () => {
    expect((await scenario.app.request("/v1/models")).status).toBe(404);
    expect(
      (
        await scenario.app.request("/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "memoria-agent", messages: [{ role: "user", content: "hi" }] }),
        })
      ).status,
    ).toBe(404);
    expect((await scenario.app.request("/api/logs/invocations")).status).toBe(404);
    expect((await scenario.app.request("/api/logs/invocations", { method: "DELETE" })).status).toBe(404);

    // 设置页不再暴露 external_api_token。
    const settings = (await (await scenario.app.request("/api/settings")).json()) as any;
    expect(settings).not.toHaveProperty("external_api_token");
  });

  it("主机不再受通道限制：web 与 qq 私聊激活后一致可用并记录来源通道", async () => {
    const host = scenario.runtime.hostManager.createHost({
      name: "hk-edge-01",
      host: "203.0.113.77",
      username: "deploy_user_xyz",
      security_profile: "autonomous",
    });

    scenario.faux.setResponses([
      captureStep(scenario.steps, () =>
        fauxAssistantMessage(
          [fauxToolCall("host_exec", { host_id: host.id, command: "uptime" }, { id: "web_exec" })],
          { stopReason: "toolUse" },
        ),
      ),
      captureStep(scenario.steps, () => fauxAssistantMessage([fauxText("web 完成。")])),
    ]);
    const webConv = await submit(scenario, { content: "看负载", activateHostIds: [host.id] });
    await waitIdle(scenario, webConv.durableId);
    expect(scenario.executed.some((cmd) => cmd.includes("uptime"))).toBe(true);

    scenario.executed.length = 0;
    scenario.faux.setResponses([
      captureStep(scenario.steps, () =>
        fauxAssistantMessage(
          [fauxToolCall("host_exec", { host_id: host.id, command: "uptime" }, { id: "qq_exec" })],
          { stopReason: "toolUse" },
        ),
      ),
      captureStep(scenario.steps, () => fauxAssistantMessage([fauxText("qq 完成。")])),
    ]);
    const qq = await scenario.runtime.submitMessage({
      conversationId: "qq_c2c_openid_xyz",
      content: "看负载",
      channel: "qq",
      activateHostIds: [host.id],
    });
    await waitIdle(scenario, Number(qq.summary.durableId));
    expect(scenario.executed.some((cmd) => cmd.includes("uptime"))).toBe(true);

    const audits = scenario.db.listHostAuditLogs({ hostId: host.id });
    expect(audits.items.some((a) => a.channel === "web" && a.verdict === "auto_allowed")).toBe(true);
    expect(audits.items.some((a) => a.channel === "qq_private" && a.verdict === "auto_allowed")).toBe(true);
    expect(audits.items.some((a) => a.verdict === "blocked_channel")).toBe(false);
  });

  it("guarded 主机在 qq 私聊通道按画像走审批而非通道阻断", async () => {
    const host = scenario.runtime.hostManager.createHost({
      name: "qq-guarded",
      host: "203.0.113.78",
      username: "ops",
      security_profile: "guarded",
    });

    scenario.faux.setResponses([
      captureStep(scenario.steps, () =>
        fauxAssistantMessage(
          [fauxToolCall("host_exec", { host_id: host.id, command: "systemctl restart nginx" }, { id: "qq_ask" })],
          { stopReason: "toolUse" },
        ),
      ),
      captureStep(scenario.steps, () => fauxAssistantMessage([fauxText("已重启。")])),
    ]);

    const qq = await scenario.runtime.submitMessage({
      conversationId: "qq_c2c_openid_ask",
      content: "重启 nginx",
      channel: "qq",
      activateHostIds: [host.id],
    });

    let approvalId = "";
    for (let i = 0; i < 100; i++) {
      const pending = scenario.runtime.hostManager.approvalManager.listPendingApprovals(qq.summary.id);
      if (pending.length > 0) {
        approvalId = pending[0].id;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(approvalId).toMatch(/^appr_/);

    await scenario.runtime.respondHostApproval(approvalId, { decision: "approve_once" });
    await waitIdle(scenario, Number(qq.summary.durableId));

    expect(scenario.executed.some((cmd) => cmd.includes("systemctl restart nginx"))).toBe(true);
    const audits = scenario.db.listHostAuditLogs({ hostId: host.id });
    expect(audits.items.some((a) => a.verdict === "approved" && a.channel === "qq_private")).toBe(true);
    expect(audits.items.some((a) => a.verdict === "blocked_channel")).toBe(false);
  });
});

describe("工单02：存量会话 discovery 补齐与 submitMessage 严格并集保护", () => {
  let scenario: Scenario;

  beforeEach(async () => {
    scenario = await createScenario();
  });

  afterEach(async () => {
    await scenario?.runtime.close();
  });

  it("升级前创建的存量主会话即便本轮未换模型且未传 scope，也会自动补齐 discovery 扩展", async () => {
    const created = await scenario.runtime.createConversation({ title: "存量会话" });
    const handle = await scenario.runtime.harness.conversation(
      created.summary.durableId as any,
      BACKGROUND_CONTEXT,
    );
    // 模拟升级前：只挂了 base + subagent，缺少主会话 discovery 扩展。
    await handle!.configure(
      {
        extensions: [
          scenario.runtime.extensionsBundle.base,
          scenario.runtime.extensionsBundle.subagent,
        ],
      },
      BACKGROUND_CONTEXT,
    );

    scenario.faux.setResponses([
      captureStep(scenario.steps, () => fauxAssistantMessage([fauxText("你好。")])),
    ]);
    await scenario.runtime.submitMessage({
      conversationId: created.summary.id,
      content: "你好",
      modelProvider: "faux",
      modelId: "faux-reasoner",
    });
    await waitIdle(scenario, Number(created.summary.durableId));

    expect(scenario.steps).toHaveLength(1);
    expect(scenario.steps[0].tools).toContain("list_hosts");
    expect(scenario.steps[0].tools).toContain("activate_host");
    expect(scenario.steps[0].prompt).toContain("<resource_discovery>");
  });

  it("submitMessage 收到显式空数组 scope 时仍与会话已激活资源取并集，绝不覆盖", async () => {
    const host = scenario.runtime.hostManager.createHost({
      name: "hk-edge-01",
      host: "203.0.113.77",
      username: "deploy_user_xyz",
      security_profile: "autonomous",
    });

    scenario.faux.setResponses([
      captureStep(scenario.steps, () => fauxAssistantMessage([fauxText("已激活。")])),
    ]);
    const conv = await submit(scenario, { content: "开始", activateHostIds: [host.id] });
    await waitIdle(scenario, conv.durableId);
    expect(scenario.runtime.db.getConversation(conv.id)!.scope.hostIds).toEqual([host.id]);

    // 第 2 轮刻意传入空数组 scope（模拟前端未感知已激活资源）：必须取并集而非清空。
    scenario.steps.length = 0;
    scenario.faux.setResponses([
      captureStep(scenario.steps, () => fauxAssistantMessage([fauxText("继续。")])),
    ]);
    await submit(
      scenario,
      { content: "继续", scope: { kbIds: [], hostIds: [], webSearch: true } },
      conv.id,
    );
    await waitIdle(scenario, conv.durableId);

    const scope = scenario.runtime.db.getConversation(conv.id)!.scope;
    expect(scope.hostIds).toEqual([host.id]);
    expect(scope.webSearch).toBe(true);
    expect(scenario.steps[0].tools).toContain("host_exec");
    expect(scenario.steps[0].prompt).toContain("<controlled_hosts>");
  });
});

describe("工单01：activate_* 空或混合无效 ID 严格报错", () => {
  let scenario: Scenario;

  beforeEach(async () => {
    scenario = await createScenario();
  });

  afterEach(async () => {
    await scenario?.runtime.close();
  });

  it("activate_host 混合有效与无效 ID 时整体报错且不执行部分激活", async () => {
    const host = scenario.runtime.hostManager.createHost({
      name: "hk-edge-01",
      host: "203.0.113.77",
      username: "deploy_user_xyz",
      security_profile: "autonomous",
    });

    scenario.faux.setResponses([
      captureStep(scenario.steps, () =>
        fauxAssistantMessage([fauxToolCall("list_hosts", {}, { id: "list_mix" })], {
          stopReason: "toolUse",
        }),
      ),
      captureStep(scenario.steps, () =>
        fauxAssistantMessage(
          [fauxToolCall("activate_host", { host_ids: [host.id, "bad_host"] }, { id: "act_mix" })],
          { stopReason: "toolUse" },
        ),
      ),
      captureStep(scenario.steps, () => fauxAssistantMessage([fauxText("未激活任何主机。")])),
    ]);

    const conv = await submit(scenario, { content: "激活主机" });
    await waitIdle(scenario, conv.durableId);

    expect(scenario.runtime.db.getConversation(conv.id)!.scope.hostIds).toEqual([]);
    const output = toolOutputs(await scenario.runtime.getConversationMessages(conv.id)).join("\n");
    expect(output).toContain("包含无效的受控主机 ID");
    expect(output).toContain("bad_host");
    // 未发生部分激活，后续步骤不得解锁执行工具。
    expect(scenario.steps[2].tools).not.toContain("host_exec");
    expect(scenario.steps[2].prompt).not.toContain("<controlled_hosts>");
  });

  it("activate_knowledge_base 空 ID 列表直接报错且不激活", async () => {
    scenario.db.createKB({ name: "运维手册", description: "Nginx 排障指南" });

    scenario.faux.setResponses([
      captureStep(scenario.steps, () =>
        fauxAssistantMessage([fauxToolCall("list_knowledge_bases", {}, { id: "list_empty_args" })], {
          stopReason: "toolUse",
        }),
      ),
      captureStep(scenario.steps, () =>
        fauxAssistantMessage(
          [fauxToolCall("activate_knowledge_base", { kb_ids: [] }, { id: "act_empty_args" })],
          { stopReason: "toolUse" },
        ),
      ),
      captureStep(scenario.steps, () => fauxAssistantMessage([fauxText("未激活知识库。")])),
    ]);

    const conv = await submit(scenario, { content: "激活知识库" });
    await waitIdle(scenario, conv.durableId);

    expect(scenario.runtime.db.getConversation(conv.id)!.scope.kbIds).toEqual([]);
    const output = toolOutputs(await scenario.runtime.getConversationMessages(conv.id)).join("\n");
    expect(output).toContain("未提供知识库 ID");
    expect(scenario.steps[2].tools).not.toContain("kb_search");
  });
});

describe("工单01：单实例未点名确认后同轮激活（完整两轮）", () => {
  let scenario: Scenario;

  beforeEach(async () => {
    scenario = await createScenario();
  });

  afterEach(async () => {
    await scenario?.runtime.close();
  });

  it("仅 1 台主机 + 1 个知识库时，第 1 轮列候选确认，第 2 轮自然语言确认后同轮 activate_host -> host_exec", async () => {
    const host = scenario.runtime.hostManager.createHost({
      name: "hk-edge-01",
      host: "203.0.113.77",
      username: "deploy_user_xyz",
      description: "香港边缘节点",
      security_profile: "autonomous",
    });
    scenario.db.createKB({ name: "运维手册", description: "Nginx 排障指南" });

    // 第 1 轮：用户未点名，模型只能列出候选并请求确认，严禁激活。
    scenario.faux.setResponses([
      captureStep(scenario.steps, () =>
        fauxAssistantMessage([fauxToolCall("list_hosts", {}, { id: "r1_list_hosts" })], {
          stopReason: "toolUse",
        }),
      ),
      captureStep(scenario.steps, () =>
        fauxAssistantMessage([fauxToolCall("list_knowledge_bases", {}, { id: "r1_list_kb" })], {
          stopReason: "toolUse",
        }),
      ),
      captureStep(scenario.steps, () =>
        fauxAssistantMessage([fauxText("当前只有主机 hk-edge-01 和知识库 运维手册，请确认要操作哪一个？")]),
      ),
    ]);

    const conv = await submit(scenario, { content: "帮我部署一下" });
    await waitIdle(scenario, conv.durableId);

    expect(scenario.steps).toHaveLength(3);
    expect(scenario.steps[2].prompt).toContain("hk-edge-01");
    expect(scenario.steps[2].prompt).toContain("运维手册");
    expect(scenario.steps[2].prompt).toContain("禁止自动激活");
    expect(scenario.steps[2].tools).not.toContain("host_exec");
    expect(scenario.steps[2].tools).not.toContain("kb_search");
    const scopeRound1 = scenario.runtime.db.getConversation(conv.id)!.scope;
    expect(scopeRound1.hostIds).toEqual([]);
    expect(scopeRound1.kbIds).toEqual([]);

    // 第 2 轮：用户自然语言确认唯一主机 -> 同轮 activate_host -> host_exec。
    scenario.steps.length = 0;
    scenario.faux.setResponses([
      captureStep(scenario.steps, () =>
        fauxAssistantMessage(
          [fauxToolCall("activate_host", { host_ids: [host.id] }, { id: "r2_activate" })],
          { stopReason: "toolUse" },
        ),
      ),
      captureStep(scenario.steps, () =>
        fauxAssistantMessage(
          [fauxToolCall("host_exec", { host_id: host.id, command: "uptime" }, { id: "r2_exec" })],
          { stopReason: "toolUse" },
        ),
      ),
      captureStep(scenario.steps, () => fauxAssistantMessage([fauxText("hk-edge-01 负载正常。")])),
    ]);
    await submit(scenario, { content: "就确认 hk-edge-01 这台主机，帮我看下负载" }, conv.id);
    await waitIdle(scenario, conv.durableId);

    expect(scenario.steps[1].tools).toContain("host_exec");
    expect(scenario.steps[1].prompt).toContain("<controlled_hosts>");
    expect(scenario.executed.some((cmd) => cmd.includes("uptime"))).toBe(true);
    expect(scenario.runtime.db.getConversation(conv.id)!.scope.hostIds).toEqual([host.id]);
  });
});
