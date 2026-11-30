import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  PROFILE_RANK,
  clampProfileToCeiling,
  normalizeSecurityProfile,
  type HostSecurityProfile,
} from "../shared/types.ts";
import {
  AppDatabase,
  DEFAULT_HOST_DANGEROUS_PATTERNS,
  DEFAULT_HOST_SENSITIVE_PATHS,
  HOST_AUDIT_LOGS_MAX_ROWS,
} from "../src/db/database.ts";
import { DEFAULT_GATEWAY_INTENTS, QQGateway } from "../src/qqbot/gateway.ts";

const LEGACY_HOSTS_SCHEMA = `
  CREATE TABLE hosts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    host TEXT NOT NULL,
    port INTEGER NOT NULL DEFAULT 22,
    username TEXT NOT NULL,
    auth_type TEXT NOT NULL DEFAULT 'password',
    credential TEXT NOT NULL DEFAULT '',
    proxy_url TEXT NOT NULL DEFAULT '',
    default_cwd TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    tags_json TEXT NOT NULL DEFAULT '[]',
    safe_mode INTEGER NOT NULL DEFAULT 1,
    security_mode TEXT NOT NULL DEFAULT 'ask_confirmation',
    status TEXT NOT NULL DEFAULT 'inactive',
    os_info TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

describe("主机安全画像领域类型与钳制工具", () => {
  it("PROFILE_RANK 给出严格的安全等级序关系", () => {
    expect(PROFILE_RANK.observe_only).toBeLessThan(PROFILE_RANK.guarded);
    expect(PROFILE_RANK.guarded).toBeLessThan(PROFILE_RANK.ops_trusted);
    expect(PROFILE_RANK.ops_trusted).toBeLessThan(PROFILE_RANK.autonomous);
  });

  it("normalizeSecurityProfile 将历史三级枚举归一化为四档画像", () => {
    expect(normalizeSecurityProfile("read_only")).toBe("observe_only");
    expect(normalizeSecurityProfile("ask_confirmation")).toBe("guarded");
    expect(normalizeSecurityProfile("unrestricted")).toBe("autonomous");
    expect(normalizeSecurityProfile(undefined, true)).toBe("observe_only");
    expect(normalizeSecurityProfile(undefined, false)).toBe("guarded");
    expect(normalizeSecurityProfile(null)).toBe("guarded");
    // 新画像枚举应原样透传（大小写不敏感）
    expect(normalizeSecurityProfile("OPS_TRUSTED")).toBe("ops_trusted");
    expect(normalizeSecurityProfile("guarded")).toBe("guarded");
  });

  it("clampProfileToCeiling 只允许向下收紧、绝不允许越限提权", () => {
    // 低上限主机 + 高会话入参 -> 钳制在主机上限
    expect(clampProfileToCeiling("observe_only", "autonomous")).toBe("observe_only");
    expect(clampProfileToCeiling("guarded", "ops_trusted")).toBe("guarded");
    // 高上限主机 + 低会话入参 -> 会话收紧生效
    expect(clampProfileToCeiling("ops_trusted", "observe_only")).toBe("observe_only");
    expect(clampProfileToCeiling("autonomous", "guarded")).toBe("guarded");
    // 无会话入参 -> 保持主机画像
    expect(clampProfileToCeiling("guarded", null)).toBe("guarded");
    expect(clampProfileToCeiling("guarded", undefined)).toBe("guarded");
  });
});

describe("hosts 增量列自动迁移与存量回填", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("旧结构存量库自动补列并把 security_mode/safe_mode 回填为 security_profile", () => {
    const dir = mkdtempSync(join(tmpdir(), "memoria-host-migration-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "legacy.db");
    const now = new Date("2026-01-01T00:00:00.000Z").toISOString();

    const legacy = new DatabaseSync(dbPath);
    legacy.exec(LEGACY_HOSTS_SCHEMA);
    const insert = legacy.prepare(
      `INSERT INTO hosts (
        id, name, host, port, username, auth_type, credential, proxy_url, default_cwd,
        description, tags_json, safe_mode, security_mode, status, os_info, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run("h_read", "ReadOnly", "10.0.0.1", 22, "root", "password", "", "", "", "", "[]", 1, "read_only", "inactive", "", now, now);
    insert.run("h_unrestricted", "Unrestricted", "10.0.0.2", 22, "root", "password", "", "", "", "", "[]", 0, "unrestricted", "inactive", "", now, now);
    insert.run("h_ask", "Ask", "10.0.0.3", 22, "root", "password", "", "", "", "", "[]", 1, "ask_confirmation", "inactive", "", now, now);
    legacy.close();

    const db = new AppDatabase(dbPath);
    try {
      const columns = (db.raw.prepare(`PRAGMA table_info("hosts")`).all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      expect(columns).toEqual(
        expect.arrayContaining([
          "security_profile",
          "writable_paths_json",
          "sensitive_paths_json",
          "custom_rules_json",
          "allowed_channels_json",
          "timeout_seconds",
        ]),
      );

      const readOnly = db.getHost("h_read")!;
      expect(readOnly.security_profile).toBe("observe_only");
      // 只读兼容字段保留，避免外部脚本断裂
      expect(readOnly.security_mode).toBe("read_only");
      // 新列默认值
      expect(readOnly.writable_paths).toEqual(["/tmp"]);
      expect(readOnly.sensitive_paths).toEqual([]);
      expect(readOnly.custom_rules).toEqual([]);
      expect(readOnly.allowed_channels).toEqual(["web", "qq_private"]);
      expect(readOnly.timeout_seconds).toBe(30);

      expect(db.getHost("h_unrestricted")!.security_profile).toBe("autonomous");
      expect(db.getHost("h_ask")!.security_profile).toBe("guarded");
    } finally {
      db.close();
    }
  });

  it("新库 createHost 支持写入完整画像与运维边界字段", () => {
    const db = new AppDatabase(":memory:");
    try {
      const fresh = db.createHost({ name: "Fresh", host: "1.1.1.1", username: "root" });
      expect(fresh.security_profile).toBe("guarded");
      expect(fresh.writable_paths).toEqual(["/tmp"]);
      expect(fresh.allowed_channels).toEqual(["web", "qq_private"]);
      expect(fresh.timeout_seconds).toBe(30);

      const custom = db.createHost({
        name: "Ops",
        host: "2.2.2.2",
        username: "ubuntu",
        security_profile: "ops_trusted",
        writable_paths: ["/tmp", "/srv/app"],
        sensitive_paths: ["/etc/acme/*"],
        custom_rules: [{ id: "r1", pattern: "systemctl restart *", action: "allow" }],
        allowed_channels: ["web", "openai_api"],
        timeout_seconds: 120,
      });
      expect(custom.security_profile).toBe("ops_trusted");
      expect(custom.writable_paths).toEqual(["/tmp", "/srv/app"]);
      expect(custom.sensitive_paths).toEqual(["/etc/acme/*"]);
      expect(custom.custom_rules).toEqual([{ id: "r1", pattern: "systemctl restart *", action: "allow" }]);
      expect(custom.allowed_channels).toEqual(["web", "openai_api"]);
      expect(custom.timeout_seconds).toBe(120);
      // 历史兼容：ops_trusted 无对应旧枚举，回落到 ask_confirmation
      expect(custom.security_mode).toBe("ask_confirmation");
    } finally {
      db.close();
    }
  });
});

describe("host_approvals 幂等落库与重启续接语义", () => {
  it("同一 (conversation_id, tool_call_id) 复用原 id，决策后可重置为新的 pending", () => {
    const db = new AppDatabase(":memory:");
    try {
      const base = {
        conversationId: "conv_root_1",
        toolCallId: "call_1",
        hostId: "h1",
        hostName: "NAS",
        toolName: "host_exec",
        command: "systemctl restart nginx",
        riskTier: "operate" as const,
        actionSignature: "systemctl restart *",
      };
      const expiresAt = Date.now() + 60_000;
      const first = db.upsertPendingApproval({ ...base, expiresAt });
      expect(first.status).toBe("pending");
      expect(first.action_signature).toBe("systemctl restart *");

      // 重复落库（同 call 且在有效期内）应复用原 id，且不覆盖原载荷
      const again = db.upsertPendingApproval({ ...base, command: "ignored change", expiresAt });
      expect(again.id).toBe(first.id);
      expect(again.command).toBe("systemctl restart nginx");
      const rowCount = (db.raw.prepare("SELECT COUNT(*) AS c FROM host_approvals").get() as { c: number }).c;
      expect(Number(rowCount)).toBe(1);

      expect(db.getApprovalByCall("conv_root_1", "call_1")!.id).toBe(first.id);
      expect(db.listPendingApprovals({ conversationId: "conv_root_1" })).toHaveLength(1);

      const decided = db.decideApproval(first.id, { status: "approved", decisionScope: "session" });
      expect(decided!.status).toBe("approved");
      expect(decided!.decision_scope).toBe("session");
      expect(decided!.decided_at).toBeTypeOf("number");
      expect(db.listPendingApprovals({ conversationId: "conv_root_1" })).toHaveLength(0);

      // 已结单后同一 call 重放（如进程重启重跑）应原子重置为新的 pending，并复用原 id
      const rearmed = db.upsertPendingApproval({ ...base, command: "systemctl restart redis", expiresAt });
      expect(rearmed.id).toBe(first.id);
      expect(rearmed.status).toBe("pending");
      expect(rearmed.command).toBe("systemctl restart redis");
      expect(rearmed.decision_scope).toBeNull();
    } finally {
      db.close();
    }
  });

  it("expireStaleApprovals 将过期 pending 原子结单为 timeout，并从 pending 列表移除", () => {
    const db = new AppDatabase(":memory:");
    try {
      const live = db.upsertPendingApproval({
        conversationId: "conv_live",
        toolCallId: "call_live",
        hostId: "h1",
        hostName: "NAS",
        toolName: "host_exec",
        command: "ls",
        riskTier: "observe",
        expiresAt: Date.now() + 60_000,
      });
      const stale = db.upsertPendingApproval({
        conversationId: "conv_stale",
        toolCallId: "call_stale",
        hostId: "h1",
        hostName: "NAS",
        toolName: "host_exec",
        command: "ls",
        riskTier: "observe",
        expiresAt: Date.now() - 1_000,
      });

      expect(db.listPendingApprovals().map((a) => a.id)).toEqual([live.id]);
      expect(db.expireStaleApprovals()).toBe(1);
      expect(db.getApprovalById(stale.id)!.status).toBe("timeout");
      expect(db.getApprovalById(live.id)!.status).toBe("pending");
    } finally {
      db.close();
    }
  });
});

describe("host_audit_logs 写入、筛选、统计与容量裁剪", () => {
  it("支持按主机/通道/风险/裁决/关键字筛选并返回总数与分类统计", () => {
    const db = new AppDatabase(":memory:");
    try {
      const base = {
        channel: "web" as const,
        hostId: "h1",
        hostName: "NAS",
        toolName: "host_exec",
        effectiveProfile: "guarded" as HostSecurityProfile,
        durationMs: 5,
      };
      db.logHostAudit({ ...base, command: "ls -la /var/log", riskTier: "observe", verdict: "auto_allowed" });
      db.logHostAudit({
        ...base,
        channel: "qq_private",
        command: "systemctl restart nginx",
        riskTier: "operate",
        verdict: "approved",
      });
      db.logHostAudit({
        ...base,
        hostId: "h2",
        hostName: "Edge",
        channel: "openai_api",
        command: "iptables -F",
        riskTier: "mutate",
        verdict: "blocked_channel",
      });
      db.logHostAudit({
        ...base,
        command: "systemctl restart redis",
        riskTier: "operate",
        verdict: "session_granted",
      });
      db.logHostAudit({
        ...base,
        hostId: "h2",
        hostName: "Edge",
        command: "rm -rf /tmp/x",
        riskTier: "mutate",
        verdict: "rejected",
      });

      const all = db.listHostAuditLogs();
      expect(all.total).toBe(5);
      expect(all.items).toHaveLength(5);
      expect(all.stats).toEqual({ total: 5, auto_allowed: 2, approved: 1, blocked: 2 });

      expect(db.listHostAuditLogs({ hostId: "h1" }).total).toBe(3);
      expect(db.listHostAuditLogs({ channel: "web" }).total).toBe(3);
      expect(db.listHostAuditLogs({ riskTier: "mutate" }).total).toBe(2);
      expect(db.listHostAuditLogs({ verdict: "blocked_channel" }).total).toBe(1);
      expect(db.listHostAuditLogs({ search: "ls -la" }).total).toBe(1);

      const page = db.listHostAuditLogs({ limit: 2, offset: 0 });
      expect(page.items).toHaveLength(2);
      expect(page.total).toBe(5);

      db.clearHostAuditLogs("h1");
      expect(db.listHostAuditLogs().total).toBe(2);
      db.clearHostAuditLogs();
      expect(db.listHostAuditLogs().total).toBe(0);
    } finally {
      db.close();
    }
  });

  it("滚动裁剪仅保留最新的 N 条记录", () => {
    const db = new AppDatabase(":memory:");
    try {
      const baseTs = Date.parse("2026-02-01T00:00:00.000Z");
      for (let i = 0; i < 8; i++) {
        db.logHostAudit({
          timestamp: new Date(baseTs + i * 1000).toISOString(),
          channel: "web",
          hostId: "h1",
          hostName: "NAS",
          toolName: "host_exec",
          command: `cmd-${i}`,
          riskTier: "observe",
          effectiveProfile: "guarded",
          verdict: "auto_allowed",
        });
      }
      expect(HOST_AUDIT_LOGS_MAX_ROWS).toBe(10_000);
      db.trimHostAuditLogs(5);
      const remaining = db.listHostAuditLogs({ limit: 100 });
      expect(remaining.total).toBe(5);
      // 最新的 5 条 = cmd-3..cmd-7
      expect(new Set(remaining.items.map((i) => i.command))).toEqual(
        new Set(["cmd-3", "cmd-4", "cmd-5", "cmd-6", "cmd-7"]),
      );
    } finally {
      db.close();
    }
  });
});

describe("全局安全默认值（敏感路径 / authorized_keys 红线 / QQ 群配置裁剪）", () => {
  it("DEFAULT_HOST_SENSITIVE_PATHS 覆盖凭据与私钥关键路径", () => {
    expect(DEFAULT_HOST_SENSITIVE_PATHS).toEqual(
      expect.arrayContaining([
        "/etc/shadow",
        "/etc/gshadow",
        "/etc/sudoers",
        "/etc/sudoers.d/*",
        "~/.ssh/*",
        "*/.ssh/*",
        "/etc/ssh/*_key",
        "*.pem",
        "*.key",
        "*.p12",
        "*.pfx",
        ".env",
        ".env.*",
        "*/.env",
        "*/.env.*",
        "~/.aws/*",
        "~/.kube/config",
        "~/.docker/config.json",
        "/proc/*/environ",
      ]),
    );
  });

  it("getEffectiveSettings().host_sensitive_paths 默认来自推荐清单且可被 override", () => {
    const db = new AppDatabase(":memory:");
    try {
      const eff = db.getEffectiveSettings();
      const parsed = JSON.parse(eff.host_sensitive_paths) as string[];
      expect(parsed).toEqual(DEFAULT_HOST_SENSITIVE_PATHS);

      db.setSetting("host_sensitive_paths", JSON.stringify(["/custom/secret"]));
      const overridden = JSON.parse(db.getEffectiveSettings().host_sensitive_paths) as string[];
      expect(overridden).toEqual(["/custom/secret"]);
    } finally {
      db.close();
    }
  });

  it("默认红线正则拦截 authorized_keys 覆盖擦除，但放行普通读取", () => {
    const patterns = DEFAULT_HOST_DANGEROUS_PATTERNS.map((p) => new RegExp(p, "i"));
    const blocked = (cmd: string) => patterns.some((re) => re.test(cmd));
    expect(blocked("echo hacked > ~/.ssh/authorized_keys")).toBe(true);
    expect(blocked("cat /dev/null > /root/.ssh/authorized_keys")).toBe(true);
    expect(blocked("tee -a ~/.ssh/authorized_keys")).toBe(true);
    expect(blocked("cp /tmp/evil ~/.ssh/authorized_keys")).toBe(true);
    expect(blocked("cat ~/.ssh/authorized_keys")).toBe(false);
  });

  it("getQQSettings 仅保留 C2C 私聊配置，不再下发任何群聊默认项", () => {
    const db = new AppDatabase(":memory:");
    try {
      const qq = db.getQQSettings();
      expect(qq).not.toHaveProperty("group_enabled");
      expect(qq).not.toHaveProperty("group_require_mention");
      expect(qq).not.toHaveProperty("group_allowlist");
      expect(qq).not.toHaveProperty("allow_unlisted_groups");
      expect(qq).not.toHaveProperty("group_approval_enabled");
      // C2C 相关配置保留
      expect(qq.c2c_enabled).toBe("true");
      expect(qq.user_allowlist).toBe("[]");
      expect(qq.allow_unlisted_users).toBe("false");
      expect(qq).toHaveProperty("max_queue_size");
      expect(qq).toHaveProperty("run_timeout_seconds");
    } finally {
      db.close();
    }
  });
});

describe("QQ 网关底层去群聊化", () => {
  it("DEFAULT_GATEWAY_INTENTS 移除群 @ 事件位，sendMessage 仅保留 C2C 发送", async () => {
    expect(DEFAULT_GATEWAY_INTENTS & (1 << 30)).toBe(0);
    expect(DEFAULT_GATEWAY_INTENTS & (1 << 25)).toBe(1 << 25);
    expect(DEFAULT_GATEWAY_INTENTS & (1 << 12)).toBe(1 << 12);
    expect(DEFAULT_GATEWAY_INTENTS & (1 << 26)).toBe(1 << 26);

    const paths: string[] = [];
    const fetchImpl = (async (input: any) => {
      const url = new URL(String(input?.url ?? input));
      paths.push(`${url.host}${url.pathname}`);
      if (url.host === "bots.qq.com") {
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 7200 }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as any;

    const gateway = new QQGateway(
      { appId: "1", clientSecret: "s", intents: DEFAULT_GATEWAY_INTENTS },
      {},
      { fetch: fetchImpl },
    );

    await gateway.sendMessage({ contextType: "c2c", targetId: "user_openid_1", content: "hello" });
    expect(paths).toContain("api.sgroup.qq.com/v2/users/user_openid_1/messages");

    await expect(
      gateway.sendMessage({ contextType: "group", targetId: "group_openid_1", content: "hello" }),
    ).rejects.toThrow();
    expect(paths.some((p) => p.includes("/v2/groups/"))).toBe(false);
  });
});
