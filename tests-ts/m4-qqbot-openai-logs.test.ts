import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type FauxProviderHandle,
  type FauxResponseStep,
} from "@earendil-works/pi-ai/providers/faux";
import { MemoriaAgentRuntime } from "../src/agent/runtime.ts";
import { AppDatabase } from "../src/db/database.ts";
import { QQBotService, splitMarkdown } from "../src/qqbot/service.ts";
import { createApp } from "../src/server/app.ts";

interface CapturedStep {
  prompt: string;
  tools: string[];
}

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
      .map((block: any) => (typeof block?.text === "string" ? block.text : JSON.stringify(block)))
      .join("\n");
  }
  return "";
}

function transcriptText(context: any): string {
  return (context?.messages ?? []).map((m: any) => `${m.role}:\n${messageText(m)}`).join("\n\n");
}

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

function captureStep(steps: CapturedStep[], respond: () => any): FauxResponseStep {
  return ((context: any) => {
    steps.push({ prompt: transcriptText(context), tools: transcriptTools(context) });
    return respond();
  }) as FauxResponseStep;
}

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return false;
}

describe("M4: QQ Bot Gateway/Policy/Approval & Audit Logs", () => {
  let db: AppDatabase;
  let faux: FauxProviderHandle;
  let runtime: MemoriaAgentRuntime;
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    db = new AppDatabase(":memory:");
    faux = fauxProvider({
      provider: "faux",
      models: [{ id: "faux-reasoner", name: "Faux Reasoner", reasoning: true }],
    });
    runtime = await MemoriaAgentRuntime.create({
      db,
      customProviders: [faux.provider],
      hostRunner: async (host, cmd) => ({
        exitCode: 0,
        stdout: `[${host.name}] OK: ${cmd}`,
        stderr: "",
      }),
    });
    app = createApp(runtime);
  });

  afterEach(async () => {
    await runtime?.close();
  });

  it("splits QQ Markdown preserving code fences, enforces allowlist, and approves SSH commands from QQ", async () => {
    // 1. Code-fence preserving Markdown split
    const longCode = "```bash\n" + "echo hello world\n".repeat(30) + "```";
    const parts = splitMarkdown(longCode, 200);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) {
      expect(p.startsWith("```")).toBe(true);
      expect(p.endsWith("```")).toBe(true);
    }

    // 2. Configure QQ Bot policy (only allow user_123)
    await app.request("/api/settings/qq", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        enabled: true,
        app_id: "102030",
        client_secret: "qq_secret_abc",
        c2c_enabled: true,
        allow_unlisted_users: false,
        user_allowlist: ["user_123"],
      }),
    });

    // Blocked user
    const blocked = await runtime.qqBot.handleInboundMessage({
      contextType: "c2c",
      userOpenid: "stranger_999",
      content: "你好",
      msgId: "m1",
    });
    expect(blocked.allowed).toBe(false);

    // Allowed user asking a question
    db.setSetting("default_provider", "faux");
    db.setSetting("llm_model", "faux-reasoner");
    faux.setResponses([fauxAssistantMessage([fauxText("你好！我是 QQ 助手。")])]);

    const allowed = await runtime.qqBot.handleInboundMessage({
      contextType: "c2c",
      userOpenid: "user_123",
      userName: "Kougami",
      content: "你好",
      msgId: "m2",
    });
    expect(allowed.allowed).toBe(true);
    expect(allowed.replies[0]).toContain("你好！我是 QQ 助手。");

    // 3. Approve a suspended SSH command via QQ "/approve" command
    const host = runtime.hostManager.createHost({
      name: "NAS Node",
      host: "192.168.10.6",
      username: "admin",
      security_mode: "ask_confirmation",
    });

    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("host_exec", { host_id: host.id, command: "docker restart jellyfin" }, { id: "c_qq" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Jellyfin 容器已重启完成。")]),
    ]);

    // 审批必须由发起它的同一个 QQ 会话批准，因此这里直接用该 QQ 会话 id 发起。
    const qqConvId = "qq_c2c_user_123";
    const admitRes = await app.request(`/api/conversations/${qqConvId}/submit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "重启 jellyfin",
        modelProvider: "faux",
        modelId: "faux-reasoner",
        scope: { kbIds: [], hostIds: [host.id], webSearch: false, subagentEnabled: true },
      }),
    });
    const admitBody = (await admitRes.json()) as any;

    // Wait for pending approval
    for (let i = 0; i < 40; i++) {
      if (runtime.hostManager.approvalManager.listPendingApprovals().length > 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    // User sends "批准" in QQ
    const qqApprove = await runtime.qqBot.handleInboundMessage({
      contextType: "c2c",
      userOpenid: "user_123",
      content: "批准",
      msgId: "m3",
    });
    expect(qqApprove.allowed).toBe(true);
    expect(qqApprove.replies[0]).toContain("已批准主机 [NAS Node]");

    const conv = await runtime.harness.conversation(admitBody.conversation.durableId, BACKGROUND_CONTEXT);
    await conv!.waitForIdle(BACKGROUND_CONTEXT);

    const msgs = await runtime.getConversationMessages(admitBody.conversation.id);
    const lastAssistant = [...msgs!].reverse().find((m) => m.role === "assistant");
    expect(lastAssistant?.content).toContain("Jellyfin 容器已重启完成");

    // Verify QQ events logged
    const qqLogsRes = await app.request("/api/logs/qqbot/events");
    const qqLogsBody = (await qqLogsRes.json()) as any;
    expect(qqLogsBody.stats.total_events).toBeGreaterThanOrEqual(2);
  });
});

describe("工单02：QQ 私聊零默认挂载、自然语言激活与会话轮转", () => {
  let db: AppDatabase;
  let faux: FauxProviderHandle;
  let runtime: MemoriaAgentRuntime;
  let executed: string[];

  beforeEach(async () => {
    executed = [];
    db = new AppDatabase(":memory:");
    faux = fauxProvider({
      provider: "faux",
      models: [{ id: "faux-reasoner", name: "Faux Reasoner", reasoning: true }],
    });
    runtime = await MemoriaAgentRuntime.create({
      db,
      customProviders: [faux.provider],
      hostRunner: async (host, cmd) => {
        executed.push(cmd);
        return { exitCode: 0, stdout: `[${host.name}] OK: ${cmd}`, stderr: "" };
      },
    });
    db.setSetting("default_provider", "faux");
    db.setSetting("llm_model", "faux-reasoner");
    db.setSetting("qq_c2c_enabled", "true");
    db.setSetting("qq_allow_unlisted_users", "true");
  });

  afterEach(async () => {
    await runtime?.close();
  });

  it("新 QQ 用户首条普通消息创建零披露会话，工具集不含重型执行工具", async () => {
    db.createKB({ name: "运维手册", description: "Nginx 排障指南" });
    runtime.hostManager.createHost({
      name: "hk-edge-01",
      host: "203.0.113.77",
      username: "deploy_user_xyz",
      security_profile: "autonomous",
    });

    const steps: CapturedStep[] = [];
    faux.setResponses([
      captureStep(steps, () => fauxAssistantMessage([fauxText("你好！我是 QQ 助手。")])),
    ]);
    const bot = new QQBotService(db, runtime, { senderFn: async () => {} });

    const result = await bot.handleInboundMessage({
      contextType: "c2c",
      userOpenid: "fresh_user",
      userName: "fresh_user",
      content: "你好",
      msgId: "q_first",
    });
    expect(result.allowed).toBe(true);

    // 未设置活跃指针时平滑回退到存量 `qq_c2c_<openid>` 会话。
    const convId = db.getQQActiveConversationId("fresh_user");
    expect(convId).toBe("qq_c2c_fresh_user");
    const conv = db.getConversation(convId)!;
    expect(conv.scope.kbIds).toEqual([]);
    expect(conv.scope.hostIds).toEqual([]);

    expect(steps).toHaveLength(1);
    expect(steps[0].prompt).not.toContain("<knowledge_bases>");
    expect(steps[0].prompt).not.toContain("<controlled_hosts>");
    expect(steps[0].prompt).not.toContain("运维手册");
    expect(steps[0].prompt).not.toContain("hk-edge-01");
    for (const heavy of ["kb_search", "kb_read", "host_exec", "host_read_log"]) {
      expect(steps[0].tools).not.toContain(heavy);
    }
    expect(steps[0].tools).toContain("list_hosts");
    expect(steps[0].tools).toContain("activate_host");
  });

  it("自然语言点名主机与知识库可在 QQ 私聊完成发现、同轮激活并驻留", async () => {
    const host = runtime.hostManager.createHost({
      name: "hk-edge-01",
      host: "203.0.113.77",
      username: "deploy_user_xyz",
      security_profile: "autonomous",
    });
    const kb = db.createKB({ name: "运维手册", description: "备份策略" });
    await runtime.pipeline.ingest({
      kbId: kb.id,
      filename: "backup.md",
      contentBuffer: Buffer.from("每日 03:00 执行增量备份，每周日全量备份。", "utf8"),
    });

    const steps: CapturedStep[] = [];
    const bot = new QQBotService(db, runtime, { senderFn: async () => {} });

    faux.setResponses([
      captureStep(steps, () =>
        fauxAssistantMessage([fauxToolCall("list_hosts", {}, { id: "qq_list" })], {
          stopReason: "toolUse",
        }),
      ),
      captureStep(steps, () =>
        fauxAssistantMessage(
          [fauxToolCall("activate_host", { host_ids: [host.id] }, { id: "qq_act" })],
          { stopReason: "toolUse" },
        ),
      ),
      captureStep(steps, () =>
        fauxAssistantMessage(
          [fauxToolCall("host_exec", { host_id: host.id, command: "uptime" }, { id: "qq_exec" })],
          { stopReason: "toolUse" },
        ),
      ),
      captureStep(steps, () => fauxAssistantMessage([fauxText("hk-edge-01 负载正常。")])),
    ]);

    const first = await bot.handleInboundMessage({
      contextType: "c2c",
      userOpenid: "qq_user_alpha",
      content: "帮我在 hk-edge-01 上看看负载",
      msgId: "q_host_1",
    });
    expect(first.allowed).toBe(true);

    const convId = db.getQQActiveConversationId("qq_user_alpha");
    expect(db.getConversation(convId)!.scope.hostIds).toEqual([host.id]);
    expect(steps[0].tools).not.toContain("host_exec");
    expect(steps[2].tools).toContain("host_exec");
    expect(executed.some((cmd) => cmd.includes("uptime"))).toBe(true);

    // 第二轮追问：已激活主机驻留，无需二次激活。
    steps.length = 0;
    faux.setResponses([
      captureStep(steps, () =>
        fauxAssistantMessage(
          [fauxToolCall("host_read_log", { host_id: host.id, path: "/var/log/nginx/error.log" }, { id: "qq_log" })],
          { stopReason: "toolUse" },
        ),
      ),
      captureStep(steps, () => fauxAssistantMessage([fauxText("日志没有异常。")])),
    ]);
    await bot.handleInboundMessage({
      contextType: "c2c",
      userOpenid: "qq_user_alpha",
      content: "好，继续看下日志",
      msgId: "q_host_2",
    });
    expect(steps[0].prompt).toContain("<controlled_hosts>");
    expect(steps[0].tools).toContain("host_read_log");

    // 知识库同样走自然语言发现 -> 同轮激活 -> 检索链路。
    steps.length = 0;
    faux.setResponses([
      captureStep(steps, () =>
        fauxAssistantMessage([fauxToolCall("list_knowledge_bases", {}, { id: "qq_kb_list" })], {
          stopReason: "toolUse",
        }),
      ),
      captureStep(steps, () =>
        fauxAssistantMessage(
          [fauxToolCall("activate_knowledge_base", { kb_ids: [kb.id] }, { id: "qq_kb_act" })],
          { stopReason: "toolUse" },
        ),
      ),
      captureStep(steps, () =>
        fauxAssistantMessage([fauxToolCall("kb_search", { query: "备份策略" }, { id: "qq_kb_search" })], {
          stopReason: "toolUse",
        }),
      ),
      captureStep(steps, () => fauxAssistantMessage([fauxText("每日 03:00 增量备份。")])),
    ]);
    await bot.handleInboundMessage({
      contextType: "c2c",
      userOpenid: "qq_user_alpha",
      content: "查下运维手册里的备份策略",
      msgId: "q_kb_1",
    });
    const scope = db.getConversation(convId)!.scope;
    expect(scope.kbIds).toEqual([kb.id]);
    expect(scope.hostIds).toEqual([host.id]);
    expect(steps[2].tools).toContain("kb_search");
  });

  it("白名单用户发送 /new：带外中止在途运行与待审批单，保留旧历史并路由到全新零披露会话", async () => {
    const host = runtime.hostManager.createHost({
      name: "qq-guarded",
      host: "203.0.113.78",
      username: "ops",
      security_profile: "guarded",
    });

    const sent: Array<{ targetId: string; text: string }> = [];
    const bot = new QQBotService(db, runtime, {
      senderFn: async (t) => {
        sent.push({ targetId: t.targetId, text: t.chunks.join("") });
      },
    });

    // 预置旧会话并激活受控主机，使首轮消息真正进入主机审批挂起状态。
    const oldConvId = "qq_c2c_user_open_id_01";
    await runtime.createConversation({
      id: oldConvId,
      title: "QQ 私聊",
      channel: "qq",
      scope: { hostIds: [host.id] },
    });

    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("host_exec", { host_id: host.id, command: "systemctl restart nginx" }, { id: "old_exec" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("旧任务已结束。")]),
    ]);

    // 第一条消息触发主机审批并阻塞在旧会话队列里。
    (bot as any).onGatewayEvent({
      t: "C2C_MESSAGE_CREATE",
      d: { id: "msg_old_run", author: { user_openid: "user_open_id_01" }, content: "帮我重启 nginx" },
    });

    expect(
      await waitFor(
        () => runtime.hostManager.approvalManager.listPendingApprovals(oldConvId).length > 0,
        8000,
      ),
    ).toBe(true);
    const pending = runtime.hostManager.approvalManager.listPendingApprovals(oldConvId);
    expect(pending).toHaveLength(1);
    const oldMessagesBefore = await runtime.getConversationMessages(oldConvId);
    expect(oldMessagesBefore?.some((m) => m.role === "user" && m.content === "帮我重启 nginx")).toBe(true);

    // /new 必须带外立即处理：旧会话队列此刻正被等待审批的那一轮占着。
    (bot as any).onGatewayEvent({
      t: "C2C_MESSAGE_CREATE",
      d: { id: "msg_new", author: { user_openid: "user_open_id_01" }, content: "<@!123> /new" },
    });

    expect(
      await waitFor(
        () => db.getQQActiveConversationId("user_open_id_01").startsWith(`${oldConvId}::`),
        8000,
      ),
    ).toBe(true);
    const rotatedConvId = db.getQQActiveConversationId("user_open_id_01");
    expect(rotatedConvId).toMatch(/^qq_c2c_user_open_id_01::[A-Za-z0-9]+$/);
    expect(await waitFor(() => sent.some((s) => s.text.includes("已开启新对话")), 8000)).toBe(true);

    // 挂起审批被拒绝并唤醒等待器，在途运行被中止。
    expect(
      await waitFor(
        () => runtime.hostManager.approvalManager.getApproval(pending[0].id)?.status === "rejected",
        8000,
      ),
    ).toBe(true);
    const rejected = runtime.hostManager.approvalManager.getApproval(pending[0].id)!;
    expect(rejected.reject_reason).toContain("用户开启新对话");
    expect(executed).toHaveLength(0);

    // 旧会话及其历史完整保留，供 Web 侧边栏回查。
    expect(db.getConversation(oldConvId)).toBeTruthy();
    expect(db.listConversations("qq").some((c) => c.id === oldConvId)).toBe(true);
    const oldMessagesAfter = await runtime.getConversationMessages(oldConvId);
    expect(oldMessagesAfter?.some((m) => m.role === "user" && m.content === "帮我重启 nginx")).toBe(true);

    // 新会话零披露。
    const newConv = db.getConversation(rotatedConvId)!;
    expect(newConv.channel).toBe("qq");
    expect(newConv.scope.kbIds).toEqual([]);
    expect(newConv.scope.hostIds).toEqual([]);

    // 模拟进程重启：重新实例化 QQBotService 后仍指向轮转后的新会话。
    const steps: CapturedStep[] = [];
    faux.setResponses([
      captureStep(steps, () => fauxAssistantMessage([fauxText("新对话已就绪。")])),
    ]);
    const restarted = new QQBotService(db, runtime, { senderFn: async () => {} });
    const after = await restarted.handleInboundMessage({
      contextType: "c2c",
      userOpenid: "user_open_id_01",
      content: "你好，新对话",
      msgId: "msg_after_restart",
    });
    expect(after.allowed).toBe(true);
    expect(db.getQQActiveConversationId("user_open_id_01")).toBe(rotatedConvId);
    const newMessages = await runtime.getConversationMessages(rotatedConvId);
    expect(newMessages?.some((m) => m.role === "user" && m.content === "你好，新对话")).toBe(true);
    expect(steps[0].prompt).not.toContain("<controlled_hosts>");
    expect(steps[0].tools).not.toContain("host_exec");
  });

  it("未在白名单的用户发送 /new 会被拦截且不轮转会话", async () => {
    db.setSetting("qq_allow_unlisted_users", "false");
    db.setSetting("qq_user_allowlist", JSON.stringify(["allowed_user"]));
    const sent: string[] = [];
    const bot = new QQBotService(db, runtime, {
      senderFn: async (t) => {
        sent.push(t.chunks.join(""));
      },
    });

    (bot as any).onGatewayEvent({
      t: "C2C_MESSAGE_CREATE",
      d: { id: "msg_blocked_new", author: { user_openid: "stranger_new" }, content: "/new" },
    });
    await new Promise((r) => setTimeout(r, 100));

    expect(db.getQQActiveConversationId("stranger_new")).toBe("qq_c2c_stranger_new");
    expect(db.getConversation("qq_c2c_stranger_new")).toBeUndefined();
    expect(sent.join("\n")).not.toContain("已开启新对话");
  });

  it("含下划线 userOpenid 轮转后审批推送目标精确，且 /approve、/approve session、/reject 闭环", async () => {
    const host = runtime.hostManager.createHost({
      name: "underscore-host",
      host: "203.0.113.79",
      username: "ops",
      security_profile: "guarded",
    });

    const sent: Array<{ targetId: string; text: string }> = [];
    const bot = new QQBotService(db, runtime, {
      senderFn: async (t) => {
        sent.push({ targetId: t.targetId, text: t.chunks.join("") });
      },
    });

    const rotated = await bot.handleInboundMessage({
      contextType: "c2c",
      userOpenid: "user_open_id_01",
      content: "/new",
      msgId: "u_new",
    });
    expect(rotated.allowed).toBe(true);
    const convId = db.getQQActiveConversationId("user_open_id_01");
    expect(convId).toMatch(/^qq_c2c_user_open_id_01::[A-Za-z0-9]+$/);

    const first = runtime.hostManager.approvalManager.createApproval({
      hostId: host.id,
      hostName: host.name,
      command: "systemctl restart nginx",
      conversationId: convId,
      toolCallId: "u_t1",
      toolName: "host_exec",
      riskTier: "mutate",
      actionSignature: "systemctl restart *",
    });
    expect(
      await waitFor(
        () => sent.some((s) => s.targetId === "user_open_id_01" && s.text.includes("主机操作待审批")),
        5000,
      ),
    ).toBe(true);
    const approvalPushes = sent.filter((s) => s.text.includes("主机操作待审批"));
    expect(approvalPushes.length).toBeGreaterThan(0);
    for (const push of approvalPushes) {
      // 绝不能把 `::<shortId>` 误当成 openid 的一部分。
      expect(push.targetId).toBe("user_open_id_01");
    }

    const approve = await bot.handleInboundMessage({
      contextType: "c2c",
      userOpenid: "user_open_id_01",
      content: "/approve",
      msgId: "u_m1",
    });
    expect(approve.allowed).toBe(true);
    const approved = runtime.hostManager.approvalManager.getApproval(first.id)!;
    expect(approved.status).toBe("approved");
    expect(approved.decision_scope).toBe("once");
    expect(sent.some((s) => s.targetId === "user_open_id_01" && s.text.includes("已批准主机"))).toBe(true);

    const second = runtime.hostManager.approvalManager.createApproval({
      hostId: host.id,
      hostName: host.name,
      command: "systemctl restart nginx",
      conversationId: convId,
      toolCallId: "u_t2",
      toolName: "host_exec",
      riskTier: "mutate",
      actionSignature: "systemctl restart *",
    });
    const sessionApprove = await bot.handleInboundMessage({
      contextType: "c2c",
      userOpenid: "user_open_id_01",
      content: "/approve session",
      msgId: "u_m2",
    });
    expect(sessionApprove.allowed).toBe(true);
    const sessionDecided = runtime.hostManager.approvalManager.getApproval(second.id)!;
    expect(sessionDecided.status).toBe("approved");
    expect(sessionDecided.decision_scope).toBe("session");
    expect(
      db.getConversation(convId)?.scope.hostDynamicGrants?.some(
        (g) => g.signature === "systemctl restart *",
      ),
    ).toBe(true);

    const third = runtime.hostManager.approvalManager.createApproval({
      hostId: host.id,
      hostName: host.name,
      command: "systemctl stop nginx",
      conversationId: convId,
      toolCallId: "u_t3",
      toolName: "host_exec",
      riskTier: "mutate",
    });
    const reject = await bot.handleInboundMessage({
      contextType: "c2c",
      userOpenid: "user_open_id_01",
      content: "/reject 先导出线程栈",
      msgId: "u_m3",
    });
    expect(reject.allowed).toBe(true);
    const rejected = runtime.hostManager.approvalManager.getApproval(third.id)!;
    expect(rejected.status).toBe("rejected");
    expect(rejected.reject_reason).toBe("先导出线程栈");
    expect(sent.some((s) => s.targetId === "user_open_id_01" && s.text.includes("已拒绝主机"))).toBe(true);
  });

  it("活跃会话指针存储在 qqbot_settings，并兼容回退读取存量 app_settings", async () => {
    db.setQQActiveConversationId("store_user", "qq_c2c_store_user::abc12345");
    const stored = db.raw
      .prepare("SELECT value FROM qqbot_settings WHERE key = ?")
      .get("active_session:store_user") as { value: string } | undefined;
    expect(stored?.value).toBe("qq_c2c_store_user::abc12345");
    expect(db.getQQActiveConversationId("store_user")).toBe("qq_c2c_store_user::abc12345");

    // 升级前存量指针只写在 app_settings：读取时回退兼容一次。
    db.setSetting("active_session:legacy_user", "qq_c2c_legacy_user::legacy01");
    expect(db.getQQActiveConversationId("legacy_user")).toBe("qq_c2c_legacy_user::legacy01");
  });
});


