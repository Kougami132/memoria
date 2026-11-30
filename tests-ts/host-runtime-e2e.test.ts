import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type FauxProviderHandle,
} from "@earendil-works/pi-ai/providers/faux";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoriaAgentRuntime } from "../src/agent/runtime.ts";
import { AppDatabase } from "../src/db/database.ts";
import { createApp } from "../src/server/app.ts";
import type { HostSecurityProfile } from "../shared/types.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return true;
    await sleep(15);
  }
  return false;
}

function toolOutputs(msgs: Awaited<ReturnType<MemoriaAgentRuntime["getConversationMessages"]>>): string[] {
  return (msgs ?? [])
    .flatMap((m) => m.trace?.spans ?? [])
    .filter((s) => s.type === "tool")
    .map((s) => String((s.data as any)?.output ?? ""));
}

function countApprovals(runtime: MemoriaAgentRuntime, conversationId: string): number {
  const row = runtime.db.raw
    .prepare("SELECT COUNT(*) AS c FROM host_approvals WHERE conversation_id = ?")
    .get(conversationId) as { c: number };
  return Number(row.c);
}

interface ScenarioCtx {
  runtime: MemoriaAgentRuntime;
  app: ReturnType<typeof createApp>;
  faux: FauxProviderHandle;
  executed: string[];
}

/** 提交一条消息，返回落库的会话摘要。 */
async function submitPrompt(
  ctx: ScenarioCtx,
  hostId: string,
  profile: HostSecurityProfile,
  content: string,
) {
  const res = await ctx.app.request("/api/conversations/new/submit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      content,
      modelProvider: "faux",
      modelId: "faux-reasoner",
      scope: {
        kbIds: [],
        hostIds: [hostId],
        hostSecurityModes: {},
        hostSecurityProfiles: { [hostId]: profile },
        webSearch: false,
        subagentEnabled: true,
      },
    }),
  });
  const body = (await res.json()) as any;
  return body.conversation as { id: string; durableId: number };
}

async function waitIdle(runtime: MemoriaAgentRuntime, durableId: number): Promise<void> {
  const conv = await runtime.harness.conversation(durableId as any, BACKGROUND_CONTEXT);
  await conv!.waitForIdle(BACKGROUND_CONTEXT);
}

async function waitPendingApproval(
  runtime: MemoriaAgentRuntime,
  conversationId: string,
  timeoutMs = 5000,
): Promise<string> {
  let approvalId = "";
  const ok = await waitFor(() => {
    const pending = runtime.hostManager.approvalManager.listPendingApprovals(conversationId);
    if (pending.length > 0) {
      approvalId = pending[0].id;
      return true;
    }
    return false;
  }, timeoutMs);
  expect(ok).toBe(true);
  return approvalId;
}

async function respond(
  ctx: ScenarioCtx,
  approvalId: string,
  payload: Record<string, unknown>,
): Promise<Response> {
  return ctx.app.request(`/api/hosts/approvals/${approvalId}/respond`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

describe("工单05：host_read_log 端到端（只读查询三档放行 + 输出凭据脱敏）", () => {
  let db: AppDatabase;
  let faux: FauxProviderHandle;
  let runtime: MemoriaAgentRuntime;
  let ctx: ScenarioCtx;

  beforeEach(async () => {
    const executed: string[] = [];
    db = new AppDatabase(":memory:");
    faux = fauxProvider({
      provider: "faux",
      models: [{ id: "faux-reasoner", name: "Faux Reasoner", reasoning: true }],
    });
    runtime = await MemoriaAgentRuntime.create({
      db,
      customProviders: [faux.provider],
      hostRunner: async (_host, cmd) => {
        executed.push(cmd);
        return { exitCode: 0, stdout: `OK: ${cmd}`, stderr: "" };
      },
    });
    db.setSetting("default_provider", "faux");
    db.setSetting("llm_model", "faux-reasoner");
    ctx = { runtime, app: createApp(runtime), faux, executed };
  });

  afterEach(async () => {
    await runtime?.close();
  });

  it("observe_only 读取 /etc/shadow 直接放行，落 auto_allowed/observe 审计且不触发审批", async () => {
    const host = runtime.hostManager.createHost({
      name: "RO-HOST",
      host: "10.0.0.11",
      username: "root",
      security_profile: "observe_only",
    });
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("host_read_log", { host_id: host.id, path: "/etc/shadow" }, { id: "ro_shadow" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("读取完成")]),
    ]);

    const conv = await submitPrompt(ctx, host.id, "observe_only", "读取 /etc/shadow");
    await waitIdle(runtime, conv.durableId);

    // 移除静态敏感路径拦截后，纯读取在只读观测画像下也免批放行。
    expect(ctx.executed.some((c) => c.includes("shadow"))).toBe(true);
    expect(runtime.hostManager.approvalManager.listPendingApprovals(conv.id)).toHaveLength(0);

    const audits = db.listHostAuditLogs({ hostId: host.id });
    const readAudit = audits.items.find((a) => a.tool_name === "host_read_log");
    expect(readAudit).toBeTruthy();
    expect(readAudit!.risk_tier).toBe("observe");
    expect(readAudit!.verdict).toBe("auto_allowed");
    expect(readAudit!.effective_profile).toBe("observe_only");
  });

  it("guarded / autonomous 读取 ssh 私钥与 .env 自动放行，返回输出与审计预览均被脱敏", async () => {
    const guarded = runtime.hostManager.createHost({
      name: "GUARDED-HOST",
      host: "10.0.0.12",
      username: "root",
      security_profile: "guarded",
    });
    const autonomous = runtime.hostManager.createHost({
      name: "AUTO-HOST",
      host: "10.0.0.13",
      username: "root",
      security_profile: "autonomous",
    });

    // 覆盖运行器返回含凭据的读取结果：只读命令无需审批，但输出必须脱敏。
    runtime.hostManager.setCustomRunner(async (_host, cmd) => ({
      exitCode: 0,
      stdout: [`OK: ${cmd}`, "DB_PASSWORD=hunter2super", "Authorization: Bearer tok_live_9f8e7d"].join("\n"),
      stderr: "",
    }));

    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("host_read_log", { host_id: guarded.id, path: "~/.ssh/id_rsa" }, { id: "g_idrsa" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("读取完成")]),
    ]);
    const gConv = await submitPrompt(ctx, guarded.id, "guarded", "读取 ssh 私钥");
    await waitIdle(runtime, gConv.durableId);

    expect(runtime.hostManager.approvalManager.listPendingApprovals(gConv.id)).toHaveLength(0);
    const gAudits = db.listHostAuditLogs({ hostId: guarded.id });
    const gAudit = gAudits.items.find((a) => a.tool_name === "host_read_log")!;
    expect(gAudit.risk_tier).toBe("observe");
    expect(gAudit.verdict).toBe("auto_allowed");
    expect(gAudit.output_preview ?? "").toContain("DB_PASSWORD=[REDACTED]");
    expect(gAudit.output_preview ?? "").not.toContain("hunter2super");
    expect(gAudit.output_preview ?? "").not.toContain("tok_live_9f8e7d");

    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("host_read_log", { host_id: autonomous.id, path: ".env" }, { id: "a_env" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("读取完成")]),
    ]);
    const aConv = await submitPrompt(ctx, autonomous.id, "autonomous", "读取 .env 文件");
    await waitIdle(runtime, aConv.durableId);

    expect(runtime.hostManager.approvalManager.listPendingApprovals(aConv.id)).toHaveLength(0);
    const aAudits = db.listHostAuditLogs({ hostId: autonomous.id });
    const aAudit = aAudits.items.find((a) => a.tool_name === "host_read_log")!;
    expect(aAudit.risk_tier).toBe("observe");
    expect(aAudit.verdict).toBe("auto_allowed");
    expect(aAudit.output_preview ?? "").not.toContain("hunter2super");
  });

  it("guarded 下含写重定向的变更操作仍需审批，且不生成可免批的宽泛签名", async () => {
    const host = runtime.hostManager.createHost({
      name: "WRITE-HOST",
      host: "10.0.0.16",
      username: "ops",
      security_profile: "guarded",
    });
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall(
            "host_exec",
            { host_id: host.id, command: "echo hi > /srv/app/x.log" },
            { id: "g_write" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("写入完成")]),
    ]);

    const conv = await submitPrompt(ctx, host.id, "guarded", "写一个文件");
    const approvalId = await waitPendingApproval(runtime, conv.id);
    const record = runtime.hostManager.approvalManager.getApproval(approvalId)!;
    expect(record.risk_tier).toBe("mutate");
    expect(record.action_signature).toBeNull();
    expect(record).not.toHaveProperty("crosses_writable_boundary");

    expect((await respond(ctx, approvalId, { decision: "approve_once" })).status).toBe(200);
    await waitIdle(runtime, conv.durableId);
    expect(ctx.executed.some((c) => c.includes("> /srv/app/x.log"))).toBe(true);

    const audits = db.listHostAuditLogs({ hostId: host.id });
    expect(audits.items.some((a) => a.verdict === "approved" && a.risk_tier === "mutate")).toBe(true);
  });
});

describe("工单05：HostExtension 输出与 host_audit_logs.output_preview 凭据脱敏", () => {
  let db: AppDatabase;
  let faux: FauxProviderHandle;
  let runtime: MemoriaAgentRuntime;
  let ctx: ScenarioCtx;

  beforeEach(async () => {
    const executed: string[] = [];
    db = new AppDatabase(":memory:");
    faux = fauxProvider({
      provider: "faux",
      models: [{ id: "faux-reasoner", name: "Faux Reasoner", reasoning: true }],
    });
    runtime = await MemoriaAgentRuntime.create({
      db,
      customProviders: [faux.provider],
      hostRunner: async (_host, cmd) => {
        executed.push(cmd);
        return { exitCode: 0, stdout: `OK: ${cmd}`, stderr: "" };
      },
    });
    db.setSetting("default_provider", "faux");
    db.setSetting("llm_model", "faux-reasoner");
    ctx = { runtime, app: createApp(runtime), faux, executed };
  });

  afterEach(async () => {
    await runtime?.close();
  });

  it("工具输出中的 PEM 私钥 / DB_PASSWORD / Authorization Bearer 在返回文本与审计预览中均被 [REDACTED]", async () => {
    const host = runtime.hostManager.createHost({
      name: "SECRET-HOST",
      host: "10.0.0.14",
      username: "ops",
      security_profile: "autonomous",
    });

    const pem =
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEsecretkeymaterial\n-----END RSA PRIVATE KEY-----";
    const secretStdout = [
      "service is running",
      pem,
      "DB_PASSWORD=hunter2super",
      "Authorization: Bearer tok_live_9f8e7d",
      "tail done",
    ].join("\n");

    // 覆盖运行器返回含凭据的输出（observe 级命令自动放行，无需审批）
    runtime.hostManager.setCustomRunner(async () => ({
      exitCode: 0,
      stdout: secretStdout,
      stderr: "",
    }));

    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("host_exec", { host_id: host.id, command: "systemctl status nginx" }, { id: "redact_1" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("已脱敏输出")]),
    ]);

    const conv = await submitPrompt(ctx, host.id, "autonomous", "查看 nginx 状态");
    await waitIdle(runtime, conv.durableId);

    const outputText = toolOutputs(await runtime.getConversationMessages(conv.id)).join("\n");
    expect(outputText).toContain("[REDACTED PRIVATE KEY]");
    expect(outputText).toContain("DB_PASSWORD=[REDACTED]");
    expect(outputText).toContain("Authorization: Bearer [REDACTED]");
    expect(outputText).not.toContain("MIIEsecretkeymaterial");
    expect(outputText).not.toContain("hunter2super");
    expect(outputText).not.toContain("tok_live_9f8e7d");

    const audits = db.listHostAuditLogs({ hostId: host.id });
    const audit = audits.items.find((a) => a.tool_name === "host_exec")!;
    expect(audit).toBeTruthy();
    const preview = audit.output_preview ?? "";
    expect(preview).toContain("[REDACTED PRIVATE KEY]");
    expect(preview).toContain("DB_PASSWORD=[REDACTED]");
    expect(preview).toContain("Authorization: Bearer [REDACTED]");
    expect(preview).not.toContain("MIIEsecretkeymaterial");
    expect(preview).not.toContain("hunter2super");
    expect(preview).not.toContain("tok_live_9f8e7d");
  });
});

describe("工单05：基于同一磁盘 SQLite 文件模拟服务重启，幂等续接挂起审批", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("未超时的挂起审批按 (conversation_id, tool_call_id) 复用原 approval_id，批准后完成执行且不重复建单", async () => {
    const dir = mkdtempSync(join(tmpdir(), "memoria-restart-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "memoria.db");

    // 第一阶段进程：建立主机 + 会话，并落盘一条“崩前已挂起”的审批单。
    const faux1 = fauxProvider({
      provider: "faux",
      models: [{ id: "faux-reasoner", name: "Faux Reasoner", reasoning: true }],
    });
    const runtime1 = await MemoriaAgentRuntime.create({
      dbPath,
      customProviders: [faux1.provider],
    });
    runtime1.db.setSetting("default_provider", "faux");
    runtime1.db.setSetting("llm_model", "faux-reasoner");

    const host = runtime1.hostManager.createHost({
      name: "RESTART-HOST",
      host: "10.0.0.15",
      username: "ops",
      security_profile: "guarded",
    });
    const { summary } = await runtime1.createConversation({
      title: "restart-resume",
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
    });

    const persisted = runtime1.db.upsertPendingApproval({
      conversationId: summary.id,
      toolCallId: "call_resume_1",
      hostId: host.id,
      hostName: host.name,
      toolName: "host_exec",
      command: "systemctl restart nginx",
      riskTier: "mutate",
      actionSignature: "systemctl restart *",
      expiresAt: Date.now() + 60_000,
    });
    const approvalId = persisted.id;
    expect(persisted.status).toBe("pending");
    expect(countApprovals(runtime1, summary.id)).toBe(1);

    // 关闭旧运行时（此刻无在飞任务，close 可正常返回），模拟服务重启。
    await runtime1.close();

    // 第二阶段进程：复用同一 SQLite 文件重建运行时。
    const executed: string[] = [];
    const faux2 = fauxProvider({
      provider: "faux",
      models: [{ id: "faux-reasoner", name: "Faux Reasoner", reasoning: true }],
    });
    faux2.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("host_exec", { host_id: host.id, command: "systemctl restart nginx" }, { id: "call_resume_1" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("nginx 已重启")]),
    ]);
    const runtime2 = await MemoriaAgentRuntime.create({
      dbPath,
      customProviders: [faux2.provider],
      hostRunner: async (_host, cmd) => {
        executed.push(cmd);
        return { exitCode: 0, stdout: `OK: ${cmd}`, stderr: "" };
      },
    });
    const app2 = createApp(runtime2);

    try {
      // 重启后审批单依然存在且未超时。
      const restored = runtime2.hostManager.approvalManager.getApproval(approvalId);
      expect(restored?.status).toBe("pending");
      expect(countApprovals(runtime2, summary.id)).toBe(1);

      // 重放同一 (conversation_id, tool_call_id) 的工具调用。
      const submitRes = await app2.request(`/api/conversations/${summary.id}/submit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "重启 nginx" }),
      });
      expect(submitRes.status).toBe(200);

      // 等待重放后的工具重新挂载到原 approval_id 的等待器上（未新建审批单）。
      const am = runtime2.hostManager.approvalManager as any;
      const attached = await waitFor(() => {
        const entry = am.waiters?.get(approvalId);
        return Boolean(entry && entry.waiters.length > 0);
      }, 5000);
      expect(attached).toBe(true);
      expect(countApprovals(runtime2, summary.id)).toBe(1);

      // 重启后续接：批准原审批单。
      const resp = await app2.request(`/api/hosts/approvals/${approvalId}/respond`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "approve_once" }),
      });
      expect(resp.status).toBe(200);

      const convHandle = await runtime2.harness.conversation(summary.durableId as any, BACKGROUND_CONTEXT);
      await convHandle!.waitForIdle(BACKGROUND_CONTEXT);

      // 执行完成且命令只执行一次；审批单未重复创建。
      expect(executed.filter((c) => c.includes("systemctl restart nginx"))).toHaveLength(1);
      expect(countApprovals(runtime2, summary.id)).toBe(1);
      expect(runtime2.hostManager.approvalManager.listPendingApprovals(summary.id)).toHaveLength(0);

      const done = runtime2.db.getApprovalById(approvalId)!;
      expect(done.status).toBe("approved");
      expect(done.decision_scope).toBe("once");

      const audits = runtime2.db.listHostAuditLogs({ hostId: host.id });
      expect(audits.items.some((a) => a.verdict === "approved" && a.approval_id === approvalId)).toBe(true);
    } finally {
      await runtime2.close();
    }
  });
});
