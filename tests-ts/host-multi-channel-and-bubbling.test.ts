import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type FauxProviderHandle,
} from "@earendil-works/pi-ai/providers/faux";
import { MemoriaAgentRuntime } from "../src/agent/runtime.ts";
import { AppDatabase } from "../src/db/database.ts";
import { QQBotService } from "../src/qqbot/service.ts";
import { createApp } from "../src/server/app.ts";

async function waitFor(check: () => boolean, timeoutMs = 4000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return false;
}

describe("工单03：Ceiling 钳制、Subagent 冒泡、多通道边界与审计闭环", () => {
  let db: AppDatabase;
  let faux: FauxProviderHandle;
  let runtime: MemoriaAgentRuntime;
  let app: ReturnType<typeof createApp>;
  let executedCommands: string[];

  beforeEach(async () => {
    executedCommands = [];
    db = new AppDatabase(":memory:");
    faux = fauxProvider({
      provider: "faux",
      models: [{ id: "faux-reasoner", name: "Faux Reasoner", reasoning: true }],
    });
    runtime = await MemoriaAgentRuntime.create({
      db,
      customProviders: [faux.provider],
      hostRunner: async (host, cmd) => {
        executedCommands.push(cmd);
        return { exitCode: 0, stdout: `[${host.name}] OK: ${cmd}`, stderr: "" };
      },
    });
    db.setSetting("default_provider", "faux");
    db.setSetting("llm_model", "faux-reasoner");
    app = createApp(runtime);
  });

  afterEach(async () => {
    await runtime?.close();
  });

  it("会话画像不得越过主机上限；收紧与 reset 自动清空动态授权", async () => {
    const host = runtime.hostManager.createHost({
      name: "RO",
      host: "10.0.0.1",
      username: "root",
      security_profile: "observe_only",
    });
    const opsHost = runtime.hostManager.createHost({
      name: "OPS",
      host: "10.0.0.2",
      username: "root",
      security_profile: "autonomous",
    });

    // 尝试把 observe_only 主机提权到 autonomous：被强制钳制在 observe_only。
    const createRes = await app.request("/api/conversations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "ceiling",
        scope: {
          kbIds: [],
          hostIds: [host.id, opsHost.id],
          hostSecurityModes: {},
          hostSecurityProfiles: { [host.id]: "autonomous", [opsHost.id]: "observe_only" },
          webSearch: false,
          subagentEnabled: true,
        },
      }),
    });
    const conv = (await createRes.json()) as any;
    expect(conv.scope.hostSecurityProfiles[host.id]).toBe("observe_only");
    expect(conv.scope.hostSecurityProfiles[opsHost.id]).toBe("observe_only");

    // 用 autonomous 主机验证“收紧即清空动态授权”（其上限允许初始 autonomous，再降为 observe_only）。
    const opsConvRes = await app.request("/api/conversations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "ops-grant",
        scope: {
          kbIds: [],
          hostIds: [opsHost.id],
          hostSecurityModes: {},
          hostSecurityProfiles: { [opsHost.id]: "autonomous" },
          webSearch: false,
          subagentEnabled: true,
        },
      }),
    });
    const opsConv = (await opsConvRes.json()) as any;
    expect(opsConv.scope.hostSecurityProfiles[opsHost.id]).toBe("autonomous");

    const seedGrant = {
      id: "g1",
      hostId: opsHost.id,
      signature: "systemctl restart *",
      createdAt: Date.now(),
    };
    db.updateConversationMeta(opsConv.id, {
      scope: { ...opsConv.scope, hostDynamicGrants: [seedGrant] },
    });
    const patchRes = await app.request(`/api/conversations/${opsConv.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: {
          kbIds: [],
          hostIds: [opsHost.id],
          hostSecurityModes: {},
          hostSecurityProfiles: { [opsHost.id]: "observe_only" },
          hostDynamicGrants: [seedGrant],
          webSearch: false,
          subagentEnabled: true,
        },
      }),
    });
    const patched = (await patchRes.json()) as any;
    expect(patched.scope.hostSecurityProfiles[opsHost.id]).toBe("observe_only");
    expect(patched.scope.hostDynamicGrants).toEqual([]);

    // reset 也应清空动态授权。
    db.updateConversationMeta(opsConv.id, {
      scope: {
        ...patched.scope,
        hostDynamicGrants: [
          { id: "g2", hostId: opsHost.id, signature: "systemctl restart *", createdAt: Date.now() },
        ],
      },
    });
    await app.request(`/api/conversations/${opsConv.id}/reset`, { method: "POST" });
    expect(runtime.db.getConversation(opsConv.id)?.scope.hostDynamicGrants).toEqual([]);
  });

  it("approve_session 授予同类免批，二次同类命令 session_granted，且审计完整落库", async () => {
    const host = runtime.hostManager.createHost({
      name: "APP",
      host: "10.0.0.3",
      username: "ops",
      security_profile: "guarded",
    });

    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("host_exec", { host_id: host.id, command: "systemctl restart nginx" }, { id: "c1" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("host_exec", { host_id: host.id, command: "systemctl restart nginx" }, { id: "c2" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("两次重启均已完成。")]),
    ]);

    const submitRes = await app.request("/api/conversations/new/submit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "重启 nginx 两次",
        modelProvider: "faux",
        modelId: "faux-reasoner",
        scope: {
          kbIds: [],
          hostIds: [host.id],
          hostSecurityModes: {},
          hostSecurityProfiles: { [host.id]: "guarded" },
          webSearch: false,
          subagentEnabled: true,
        },
      }),
    });
    const body = (await submitRes.json()) as any;
    const convId = body.conversation.id as string;

    let approvalId = "";
    for (let i = 0; i < 80; i++) {
      const pending = runtime.hostManager.approvalManager.listPendingApprovals(convId);
      if (pending.length > 0) {
        approvalId = pending[0].id;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(approvalId).toMatch(/^appr_/);

    const approveRes = await app.request(`/api/hosts/approvals/${approvalId}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "approve_session" }),
    });
    expect(approveRes.status).toBe(200);
    const approveBody = (await approveRes.json()) as any;
    expect(approveBody.decision_scope).toBe("session");

    const conv = await runtime.harness.conversation(body.conversation.durableId, BACKGROUND_CONTEXT);
    await conv!.waitForIdle(BACKGROUND_CONTEXT);

    // 两次 systemctl restart 都被执行（第二次由会话动态授权免批）。
    expect(executedCommands.length).toBe(2);
    const grant = runtime.db
      .getConversation(convId)!
      .scope.hostDynamicGrants?.find((g) => g.signature === "systemctl restart *");
    expect(grant).toBeTruthy();

    const audits = db.listHostAuditLogs({ hostId: host.id });
    expect(audits.items.some((a) => a.verdict === "approved")).toBe(true);
    expect(audits.items.some((a) => a.verdict === "session_granted")).toBe(true);
  });

  it("带原因拒绝会把指导意见回传给工具输出", async () => {
    const host = runtime.hostManager.createHost({
      name: "APP2",
      host: "10.0.0.4",
      username: "ops",
      security_profile: "guarded",
    });
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("host_exec", { host_id: host.id, command: "systemctl stop nginx" }, { id: "cr" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("收到指导意见，改为导出线程栈。")]),
    ]);
    const submitRes = await app.request("/api/conversations/new/submit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "停掉 nginx",
        modelProvider: "faux",
        modelId: "faux-reasoner",
        scope: {
          kbIds: [],
          hostIds: [host.id],
          hostSecurityModes: {},
          hostSecurityProfiles: { [host.id]: "guarded" },
          webSearch: false,
          subagentEnabled: true,
        },
      }),
    });
    const body = (await submitRes.json()) as any;
    let approvalId = "";
    for (let i = 0; i < 80; i++) {
      const pending = runtime.hostManager.approvalManager.listPendingApprovals(body.conversation.id);
      if (pending.length > 0) {
        approvalId = pending[0].id;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(approvalId).toMatch(/^appr_/);

    await app.request(`/api/hosts/approvals/${approvalId}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "reject", reason: "先导出线程栈" }),
    });
    const conv = await runtime.harness.conversation(body.conversation.durableId, BACKGROUND_CONTEXT);
    await conv!.waitForIdle(BACKGROUND_CONTEXT);

    const msgs = (await runtime.getConversationMessages(body.conversation.id)) ?? [];
    const outputs = msgs
      .flatMap((m) => m.trace?.spans ?? [])
      .filter((s) => s.type === "tool")
      .map((s) => String((s.data as any)?.output ?? ""));
    expect(outputs.some((o) => o.includes("指导意见：先导出线程栈"))).toBe(true);
    expect(executedCommands.length).toBe(0);
    expect(
      db.listHostAuditLogs({ hostId: host.id, verdict: "rejected" }).total,
    ).toBeGreaterThanOrEqual(1);
  });

  it("delegate_subagent 内触发的审批冒泡到根父会话（/messages 与 SSE）", async () => {
    const host = runtime.hostManager.createHost({
      name: "NAS-BUBBLE",
      host: "10.0.0.5",
      username: "ops",
      security_profile: "guarded",
    });

    faux.setResponses([
      // 父智能体派发子智能体
      fauxAssistantMessage(
        [fauxToolCall("delegate_subagent", { task: "重启 NAS 上的 nginx" }, { id: "call_sub" })],
        { stopReason: "toolUse" },
      ),
      // 子智能体触发主机审批
      fauxAssistantMessage(
        [fauxToolCall("host_exec", { host_id: host.id, command: "systemctl restart nginx" }, { id: "call_child" })],
        { stopReason: "toolUse" },
      ),
      // 子智能体执行后总结
      fauxAssistantMessage([fauxText("子智能体：nginx 已重启。")]),
      // 父智能体最终总结
      fauxAssistantMessage([fauxText("汇总：nginx 重启完成。")]),
    ]);

    // 先建会话（便于打开 SSE）
    const createRes = await app.request("/api/conversations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "bubble",
        modelProvider: "faux",
        modelId: "faux-reasoner",
        scope: {
          kbIds: [],
          hostIds: [host.id],
          hostSecurityModes: {},
          hostSecurityProfiles: { [host.id]: "guarded" },
          webSearch: false,
          subagentEnabled: true,
        },
      }),
    });
    const conv = (await createRes.json()) as any;

    const submitRes = await app.request(`/api/conversations/${conv.id}/submit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "巡检 NAS" }),
    });
    expect(submitRes.status).toBe(200);

    // 等待子会话审批冒泡到根会话
    let approvalId = "";
    const gotPending = await waitFor(() => {
      const pending = runtime.hostManager.approvalManager.listPendingApprovals(conv.id);
      if (pending.length > 0) {
        approvalId = pending[0].id;
        return true;
      }
      return false;
    }, 8000);
    expect(gotPending).toBe(true);

    const record = runtime.hostManager.approvalManager.getApproval(approvalId)!;
    expect(record.conversation_id).toBe(conv.id);
    expect(record.child_conversation_id).toBeTruthy();

    // /messages 应携带 pending_approvals 元数据（无需进入子会话）
    const msgs = (await (await app.request(`/api/conversations/${conv.id}/messages`)).json()) as any[];
    const pendingMsg = [...msgs].reverse().find((m) => m.status === "pending_approval");
    expect(pendingMsg).toBeTruthy();
    const pendingList = pendingMsg.metadata?.pending_approvals ?? [];
    expect(pendingList.some((p: any) => p.approval_id === approvalId)).toBe(true);
    expect(pendingList[0]).toMatchObject({
      host_id: host.id,
      host_name: "NAS-BUBBLE",
      command: "systemctl restart nginx",
    });
    expect(pendingList[0]).not.toHaveProperty("crosses_writable_boundary");
    expect(pendingList[0]).toHaveProperty("action_signature");

    // SSE：新连接应在初始快照阶段推送到该审批事件
    const controller = new AbortController();
    const sseRes = await app.request(`/api/conversations/${conv.id}/events`, {
      headers: { Accept: "text/event-stream" },
      signal: controller.signal,
    });
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const timeout = (ms: number) =>
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("read-timeout")), ms));
    try {
      for (let i = 0; i < 6; i++) {
        let chunk: { done: boolean; value?: Uint8Array };
        try {
          chunk = await Promise.race([reader.read(), timeout(400)]);
        } catch {
          break;
        }
        if (chunk.value) text += decoder.decode(chunk.value, { stream: true });
        if (text.includes(approvalId)) break;
        if (chunk.done) break;
      }
    } finally {
      controller.abort();
      await reader.cancel().catch(() => {});
    }
    expect(text).toContain("tool_execution_update");
    expect(text).toContain(approvalId);

    // 批准后子会话顺利继续并返回结果
    await app.request(`/api/hosts/approvals/${approvalId}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "approve_once" }),
    });
    const handle = await runtime.harness.conversation(conv.durableId, BACKGROUND_CONTEXT);
    await handle!.waitForIdle(BACKGROUND_CONTEXT);

    const finalMsgs = (await runtime.getConversationMessages(conv.id)) ?? [];
    const lastAssistant = [...finalMsgs].reverse().find((m) => m.role === "assistant");
    expect(lastAssistant?.content).toContain("汇总：nginx 重启完成");
    expect(executedCommands.some((c) => c.includes("systemctl restart nginx"))).toBe(true);
    expect(
      db.listHostAuditLogs({ hostId: host.id, verdict: "approved" }).total,
    ).toBeGreaterThanOrEqual(1);
  });

  it("/v1 默认不挂载未开放 openai_api 的主机，遇 ask 0ms Fail-Closed", async () => {
    const host = runtime.hostManager.createHost({
      name: "V1-HOST",
      host: "10.0.0.6",
      username: "ops",
      security_profile: "guarded",
      allowed_channels: ["web", "qq_private"],
    });

    // 1) 未开放 openai_api：新会话不应挂载该主机
    faux.setResponses([fauxAssistantMessage([fauxText("你好，我是 /v1 通道。")])]);
    const first = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "faux/faux-reasoner",
        messages: [{ role: "user", content: "你好" }],
      }),
    });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as any;
    const firstConv = runtime.db.getConversation(firstBody.conversation_id)!;
    expect(firstConv.channel).toBe("openai");
    expect(firstConv.scope.hostIds).not.toContain(host.id);

    // 2) 显式开放 openai_api 后，遇到 ask 命令立即拒绝且不挂起审批
    runtime.hostManager.updateHost(host.id, { allowed_channels: ["web", "openai_api"] });
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("host_exec", { host_id: host.id, command: "systemctl restart nginx" }, { id: "cv1" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("该操作在 /v1 通道被策略拒绝。")]),
    ]);
    const before = runtime.hostManager.approvalManager.listPendingApprovals().length;
    const start = Date.now();
    const second = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "faux/faux-reasoner",
        messages: [{ role: "user", content: "重启 nginx" }],
      }),
    });
    const elapsed = Date.now() - start;
    expect(second.status).toBe(200);
    expect(elapsed).toBeLessThan(2000);
    expect(runtime.hostManager.approvalManager.listPendingApprovals().length).toBe(before);
    expect(executedCommands.length).toBe(0);

    const blocked = db.listHostAuditLogs({ channel: "openai_api", verdict: "blocked_channel" });
    expect(blocked.total).toBeGreaterThanOrEqual(1);
    expect(blocked.items[0].command).toContain("systemctl restart nginx");
  });

  it("QQ 纯私聊：挂起瞬间主动推送，三态口令闭环", async () => {
    db.setSetting("qq_c2c_enabled", "true");
    db.setSetting("qq_allow_unlisted_users", "true");

    const sent: string[] = [];
    const bot = new QQBotService(db, runtime, {
      senderFn: async (t) => {
        sent.push(t.chunks.join(""));
      },
    });
    const host = runtime.hostManager.createHost({
      name: "QQ-HOST",
      host: "10.0.0.7",
      username: "ops",
      security_profile: "guarded",
    });
    const convKey = "qq_c2c_openid_xyz";
    db.registerConversation({ id: convKey, durableId: 99111, channel: "qq" });

    const approval = runtime.hostManager.approvalManager.createApproval({
      hostId: host.id,
      hostName: host.name,
      command: "systemctl restart nginx",
      conversationId: convKey,
      toolCallId: "qq_t1",
      toolName: "host_exec",
      riskTier: "mutate",
      actionSignature: "systemctl restart *",
    });

    // 主动推送待审批提示
    expect(await waitFor(() => sent.some((s) => s.includes("主机操作待审批")))).toBe(true);
    expect(sent.join("\n")).toContain("systemctl restart nginx");
    expect(sent.join("\n")).toContain("风险等级：变更操作");
    expect(sent.join("\n")).not.toContain("跨出允许写入范围");

    // /approve session 三态口令
    const approve = await bot.handleInboundMessage({
      contextType: "c2c",
      userOpenid: "openid_xyz",
      content: "/approve session",
      msgId: "qq_m1",
    });
    expect(approve.allowed).toBe(true);
    const decided = runtime.hostManager.approvalManager.getApproval(approval.id)!;
    expect(decided.status).toBe("approved");
    expect(decided.decision_scope).toBe("session");
    expect(
      runtime.db
        .getConversation(convKey)
        ?.scope.hostDynamicGrants?.some((g) => g.signature === "systemctl restart *"),
    ).toBe(true);

    // /reject 原因 三态口令
    const second = runtime.hostManager.approvalManager.createApproval({
      hostId: host.id,
      hostName: host.name,
      command: "systemctl stop nginx",
      conversationId: convKey,
      toolCallId: "qq_t2",
      toolName: "host_exec",
      riskTier: "mutate",
    });
    await bot.handleInboundMessage({
      contextType: "c2c",
      userOpenid: "openid_xyz",
      content: "/reject 先导出线程栈",
      msgId: "qq_m2",
    });
    const rejected = runtime.hostManager.approvalManager.getApproval(second.id)!;
    expect(rejected.status).toBe("rejected");
    expect(rejected.reject_reason).toBe("先导出线程栈");
  });

  it("/api/logs/hosts 支持筛选、统计与清空", async () => {
    db.logHostAudit({
      channel: "web",
      hostId: "h1",
      hostName: "NAS",
      toolName: "host_exec",
      command: "ls -la",
      riskTier: "observe",
      effectiveProfile: "guarded",
      verdict: "auto_allowed",
    });
    db.logHostAudit({
      channel: "qq_private",
      hostId: "h1",
      hostName: "NAS",
      toolName: "host_exec",
      command: "systemctl restart nginx",
      riskTier: "mutate",
      effectiveProfile: "guarded",
      verdict: "approved",
    });
    db.logHostAudit({
      channel: "openai_api",
      hostId: "h2",
      hostName: "Edge",
      toolName: "host_exec",
      command: "iptables -F",
      riskTier: "mutate",
      effectiveProfile: "guarded",
      verdict: "blocked_channel",
    });
    // 模拟历史版本写入的五级风险与四档画像。
    db.raw
      .prepare(
        "UPDATE host_audit_logs SET risk_tier = 'operate', effective_profile = 'ops_trusted' WHERE command = 'systemctl restart nginx'",
      )
      .run();

    const all = (await (await app.request("/api/logs/hosts")).json()) as any;
    expect(all.total).toBe(3);
    expect(all.stats.total).toBe(3);
    expect(all.stats.approved).toBe(1);
    expect(all.stats.blocked).toBe(1);
    expect(all.stats.auto_allowed).toBe(1);

    const filtered = (await (
      await app.request("/api/logs/hosts?host_id=h1&verdict=approved")
    ).json()) as any;
    expect(filtered.total).toBe(1);
    expect(filtered.items[0].command).toContain("systemctl restart nginx");
    // 历史 operate 风险在读取时归一化为 mutate，且可按 mutate 筛选命中。
    expect(filtered.items[0].risk_tier).toBe("mutate");
    expect(filtered.items[0].effective_profile).toBe("guarded");

    const mutateFiltered = (await (await app.request("/api/logs/hosts?risk_tier=mutate")).json()) as any;
    expect(mutateFiltered.total).toBe(2);

    const observeFiltered = (await (await app.request("/api/logs/hosts?risk_tier=observe")).json()) as any;
    expect(observeFiltered.total).toBe(1);

    const searched = (await (await app.request("/api/logs/hosts?search=iptables")).json()) as any;
    expect(searched.total).toBe(1);

    const delRes = await app.request("/api/logs/hosts?host_id=h1", { method: "DELETE" });
    expect(delRes.status).toBe(204);
    expect(((await (await app.request("/api/logs/hosts")).json()) as any).total).toBe(1);
  });
});
