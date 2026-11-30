import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type FauxProviderHandle,
} from "@earendil-works/pi-ai/providers/faux";
import {
  DEFAULT_HOST_DANGEROUS_PATTERNS,
  AppDatabase,
} from "../src/db/database.ts";
import { HostApprovalManager, analyzeHostOperation, extractActionSignature } from "../src/host/guard.ts";
import { MemoriaAgentRuntime } from "../src/agent/runtime.ts";
import { createApp } from "../src/server/app.ts";
import type { HostSecurityProfile, SessionDynamicGrant } from "../shared/types.ts";

function assess(
  command: string,
  profile: HostSecurityProfile,
  opts?: { grants?: SessionDynamicGrant[] },
) {
  return analyzeHostOperation({
    toolName: "host_exec",
    command,
    host: { id: "h1", securityProfile: profile },
    sessionProfile: null,
    dynamicGrants: opts?.grants ?? [],
    globalDangerousPatterns: DEFAULT_HOST_DANGEROUS_PATTERNS,
  });
}

// ------------------------------------------------------------------
// 修复点 1：后台单 `&` 复合命令不得绕过最高风险归并
// ------------------------------------------------------------------
describe("修复点1：顶层单个 `&` 后台操作符参与子命令拆分", () => {
  it("`sleep 1 & rm -rf /etc/passwd` 整条按最高风险归并，observe_only 必须拦截", () => {
    const a = assess("sleep 1 & rm -rf /etc/passwd", "observe_only");
    expect(a.riskTier).toBe("mutate");
    expect(a.verdict).toBe("deny");
  });

  it("`sleep 1 & systemctl restart nginx` 归并为 mutate，guarded 进入审批而非只读放行", () => {
    const a = assess("sleep 1 & systemctl restart nginx", "guarded");
    expect(a.riskTier).toBe("mutate");
    expect(a.verdict).toBe("ask");
  });

  it("`sleep 1 & cat /etc/shadow` 归并为只读查询（敏感读取等级已移除）", () => {
    const a = assess("sleep 1 & cat /etc/shadow", "observe_only");
    expect(a.riskTier).toBe("observe");
    expect(a.verdict).toBe("allow");
  });

  it("`&&` / fd 重定向 `2>&1` / `&>` 不被误判为后台分隔符", () => {
    // && 依旧按复合命令拆开，但两段均为 observe。
    expect(assess("echo a && echo b", "observe_only").riskTier).toBe("observe");
    // 2>&1 是 fd 复制，不应被拆成 `echo hi` + `1`。
    expect(assess("echo hi 2>&1", "guarded").riskTier).toBe("observe");
    expect(assess("echo hi 2>&1", "guarded").verdict).toBe("allow");
    // &> 是重定向操作符，写盘一律为 mutate。
    expect(assess("echo hi &> /tmp/out.log", "guarded").riskTier).toBe("mutate");
  });
});

// ------------------------------------------------------------------
// 修复点 2：重启续接语义（已超时 / 重启间隙已批准/已拒绝）
// ------------------------------------------------------------------
describe("修复点2：HostApprovalManager 重启续接语义", () => {
  it("已过期 pending 单在 createApproval 时原子转 timeout，waitForDecision 立即返回 timeout", async () => {
    const db = new AppDatabase(":memory:");
    try {
      const seeded = db.upsertPendingApproval({
        conversationId: "conv_root",
        toolCallId: "call_expired",
        hostId: "h1",
        hostName: "NAS",
        toolName: "host_exec",
        command: "systemctl restart nginx",
        riskTier: "mutate",
        expiresAt: Date.now() - 1_000,
      });

      const m = new HostApprovalManager({ db });
      const created: string[] = [];
      m.onApprovalCreated((r) => created.push(r.id));

      const resumed = m.createApproval({
        conversationId: "conv_root",
        toolCallId: "call_expired",
        hostId: "h1",
        hostName: "NAS",
        command: "systemctl restart nginx",
      });
      expect(resumed.id).toBe(seeded.id);
      expect(resumed.status).toBe("timeout");
      // 绝不能重置回 pending，也不能重复推送。
      expect(created).toHaveLength(0);
      expect(await m.waitForDecision(resumed.id)).toBe("timeout");
      expect(db.getApprovalById(seeded.id)!.status).toBe("timeout");
    } finally {
      db.close();
    }
  });

  it("重启间隙已批准的单直接返回 approved（进入执行），不覆盖、不重复广播", async () => {
    const db = new AppDatabase(":memory:");
    try {
      const m = new HostApprovalManager({ db });
      const created: string[] = [];
      m.onApprovalCreated((r) => created.push(r.id));

      const first = m.createApproval({
        conversationId: "conv_root",
        toolCallId: "call_approved",
        hostId: "h1",
        hostName: "NAS",
        command: "systemctl restart nginx",
        riskTier: "mutate",
        timeoutMs: 60_000,
      });
      expect(created).toEqual([first.id]);

      m.respond(first.id, { decision: "approve_session" });
      expect(db.getApprovalById(first.id)!.status).toBe("approved");

      // 模拟重启后重放同一 (conversation, toolCall)。
      const m2 = new HostApprovalManager({ db });
      const emitted: string[] = [];
      m2.onApprovalCreated((r) => emitted.push(r.id));
      const resumed = m2.createApproval({
        conversationId: "conv_root",
        toolCallId: "call_approved",
        hostId: "h1",
        hostName: "NAS",
        command: "systemctl restart nginx",
      });
      expect(resumed.id).toBe(first.id);
      expect(resumed.status).toBe("approved");
      expect(emitted).toHaveLength(0);
      expect(await m2.waitForDecision(resumed.id)).toBe("approved");
    } finally {
      db.close();
    }
  });

  it("重启间隙已拒绝的单直接返回 rejected，waitForDecision 立即 rejected", async () => {
    const db = new AppDatabase(":memory:");
    try {
      const m = new HostApprovalManager({ db });
      const a = m.createApproval({
        conversationId: "conv_root",
        toolCallId: "call_rejected",
        hostId: "h1",
        hostName: "NAS",
        command: "systemctl stop nginx",
        riskTier: "mutate",
        timeoutMs: 60_000,
      });
      m.respond(a.id, { decision: "reject", reason: "先导出线程栈" });
      expect(db.getApprovalById(a.id)!.status).toBe("rejected");

      const m2 = new HostApprovalManager({ db });
      const resumed = m2.createApproval({
        conversationId: "conv_root",
        toolCallId: "call_rejected",
        hostId: "h1",
        hostName: "NAS",
        command: "systemctl stop nginx",
      });
      expect(resumed.status).toBe("rejected");
      expect(await m2.waitForDecision(resumed.id)).toBe("rejected");
    } finally {
      db.close();
    }
  });
});

// ------------------------------------------------------------------
// 修复点 4：移除单机规则后，写盘重定向与红线禁令仍是硬边界
// ------------------------------------------------------------------
describe("修复点4：写盘重定向与全局红线的安全边界", () => {
  it("observe_only 下写盘重定向与服务变更一律硬拦", () => {
    expect(assess("echo hi > /srv/app/x.log", "observe_only").verdict).toBe("deny");
    expect(assess("systemctl restart nginx", "observe_only").verdict).toBe("deny");
  });

  it("guarded/autonomous 下写盘重定向与高危原语仍需单条确认或红线拦截", () => {
    for (const profile of ["guarded", "autonomous"] as const) {
      const a = assess("docker logs app > /tmp/a.log", profile);
      expect(a.riskTier).toBe("mutate");
      // 含写重定向的段落不生成签名，guarded 下无法被会话授权豁免。
      expect(extractActionSignature("docker logs app > /tmp/a.log")).toBeNull();
      expect(assess("sed -i 's/a/b/' /tmp/x", profile).riskTier).toBe("mutate");
      expect(assess("rm -rf /tmp/x", profile).riskTier).toBe("mutate");
    }
    expect(assess("docker logs app > /tmp/a.log", "guarded").verdict).toBe("ask");
    expect(assess("docker logs app > /tmp/a.log", "autonomous").verdict).toBe("allow");
  });

  it("会话动态授权不得覆盖含写重定向的命令", () => {
    const grants = [{ id: "g1", hostId: "h1", signature: "docker logs *", createdAt: Date.now() }];
    const a = assess("docker logs app > /tmp/a.log", "guarded", { grants });
    expect(a.verdict).toBe("ask");
  });

  it("全局红线在 autonomous 下仍硬阻断", () => {
    const a = assess("rm -rf /", "autonomous");
    expect(a.riskTier).toBe("forbidden");
    expect(a.verdict).toBe("deny");
    expect(a.reason).toBe("blocked_forbidden");
  });
});

// ------------------------------------------------------------------
// 修复点 5：交互式检测支持合并短选项
// ------------------------------------------------------------------
describe("修复点5：交互式检测对合并短选项的识别", () => {
  it("批处理写法 top -bn1 / top -b -n1 / ping -c4 / ping -w2 不被拦截", () => {
    for (const cmd of ["top -bn1", "top -b -n1", "ping -c4 8.8.8.8", "ping -w2 8.8.8.8"]) {
      const a = assess(cmd, "guarded");
      expect(a.reason).not.toBe("blocked_interactive");
      expect(a.interactive).toBeNull();
    }
  });

  it("tail -100f / tail -f 与裸 top / 裸 ping 仍被拦截", () => {
    for (const cmd of ["tail -100f /var/log/nginx.log", "tail -f /var/log/nginx.log", "top", "ping 8.8.8.8"]) {
      const a = assess(cmd, "guarded");
      expect(a.reason).toBe("blocked_interactive");
    }
  });
});

// ------------------------------------------------------------------
// 修复点 3：/v1 复用既有 web 会话 ID 仍 0ms Fail-Closed
// ------------------------------------------------------------------
describe("修复点3：/v1 复用既有 web 会话 ID 不挂起、不越权", () => {
  let db: AppDatabase;
  let faux: FauxProviderHandle;
  let runtime: MemoriaAgentRuntime;
  let app: ReturnType<typeof createApp>;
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
      hostRunner: async (_host, cmd) => {
        executed.push(cmd);
        return { exitCode: 0, stdout: `OK: ${cmd}`, stderr: "" };
      },
    });
    db.setSetting("default_provider", "faux");
    db.setSetting("llm_model", "faux-reasoner");
    app = createApp(runtime);
  });

  afterEach(async () => {
    await runtime?.close();
  });

  it("向 /v1 传入既有 web 会话 id 触发 ask 命令时 0ms 返回 blocked_channel 且不建审批", async () => {
    const host = runtime.hostManager.createHost({
      name: "WEB-ONLY",
      host: "10.0.2.1",
      username: "ops",
      security_profile: "guarded",
      allowed_channels: ["web", "openai_api"],
    });

    // 先创建一个 web 通道会话并挂载主机。
    const created = await app.request("/api/conversations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "web-session",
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
    const webConv = (await created.json()) as any;
    expect(runtime.db.getConversation(webConv.id)!.channel).toBe("web");

    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("host_exec", { host_id: host.id, command: "systemctl restart nginx" }, { id: "v1_web_reuse" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("命令被策略拒绝。")]),
    ]);

    const beforePending = runtime.hostManager.approvalManager.listPendingApprovals().length;
    const start = Date.now();
    const res = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "faux/faux-reasoner",
        conversation_id: webConv.id,
        messages: [{ role: "user", content: "重启 nginx" }],
      }),
    });
    const elapsed = Date.now() - start;

    expect(res.status).toBe(200);
    // 绝不允许挂起 300s。
    expect(elapsed).toBeLessThan(2000);
    expect(runtime.hostManager.approvalManager.listPendingApprovals().length).toBe(beforePending);
    expect(executed.length).toBe(0);

    const blocked = db.listHostAuditLogs({ channel: "openai_api", verdict: "blocked_channel" });
    expect(blocked.total).toBeGreaterThanOrEqual(1);
    expect(blocked.items[0].command).toContain("systemctl restart nginx");
  });
});
