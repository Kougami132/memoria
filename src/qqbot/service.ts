import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { MemoriaAgentRuntime } from "../agent/runtime.ts";
import type { AppDatabase } from "../db/database.ts";
import {
  normalizeOperationRiskTier,
  type HostApprovalRecord,
  type OperationRiskTier,
} from "../../shared/types.ts";
import { DEFAULT_GATEWAY_INTENTS, QQGateway, type QQGatewayDeps } from "./gateway.ts";

export const MAX_QQ_MESSAGE_LENGTH = 4000;

/** QQ 私聊会话 ID 固定前缀与轮转分隔符（`::` 避免与含下划线的 openid 冲突）。 */
const QQ_CONVERSATION_PREFIX = "qq_c2c_";
const QQ_CONVERSATION_SEPARATOR = "::";

/** 统一生成 QQ 私聊会话 ID：`qq_c2c_<openid>` 或轮转后的 `qq_c2c_<openid>::<shortId>`。 */
export function formatQQConversationId(userOpenid: string, shortId?: string): string {
  const base = `${QQ_CONVERSATION_PREFIX}${userOpenid}`;
  return shortId ? `${base}${QQ_CONVERSATION_SEPARATOR}${shortId}` : base;
}

/** 从 QQ 会话 ID 中安全解析用户 OpenID（剥离固定前缀后按 `::` 取首段）。 */
export function parseQQConversationOpenid(conversationId: string): string {
  if (!conversationId.startsWith(QQ_CONVERSATION_PREFIX)) return "";
  return conversationId.slice(QQ_CONVERSATION_PREFIX.length).split(QQ_CONVERSATION_SEPARATOR)[0];
}

/** 全站统一的三级指令风险中文名称。 */
const RISK_TIER_LABELS: Record<OperationRiskTier, string> = {
  observe: "只读查询",
  mutate: "变更操作",
  forbidden: "红线禁令",
};

export function riskTierLabel(tier?: string | null): string {
  return RISK_TIER_LABELS[normalizeOperationRiskTier(tier)];
}

export function splitMarkdown(content: string, limit = MAX_QQ_MESSAGE_LENGTH): string[] {
  if (limit <= 0) throw new Error("limit must be positive");
  if (content.length <= limit) return [content];

  const lines = content.match(/[^\n]*\n|[^\n]+/g) ?? [content];
  const chunks: string[] = [];
  let current: string[] = [];
  let inFence = false;
  let fenceMarker = "";

  const flush = () => {
    if (current.length > 0) {
      chunks.push(current.join("").replace(/\n+$/, ""));
      current = [];
    }
  };

  for (const line of lines) {
    const stripped = line.trimStart();
    const m = stripped.match(/^(`{3,}|~{3,})/);
    if (m) {
      const marker = m[1][0];
      if (!inFence) {
        inFence = true;
        fenceMarker = marker;
      } else if (marker === fenceMarker) {
        inFence = false;
      }
    }

    const curLen = current.reduce((acc, s) => acc + s.length, 0);
    if (current.length > 0 && curLen + line.length > limit) {
      if (inFence) {
        current.push(`\n${fenceMarker.repeat(3)}\n`);
        flush();
        current.push(`${fenceMarker.repeat(3)}\n`);
      } else {
        flush();
      }
    }
    current.push(line);

    while (current.reduce((acc, s) => acc + s.length, 0) > limit) {
      const text = current.join("");
      let boundary = text.lastIndexOf("\n", limit);
      if (boundary <= 0) boundary = limit;
      let part = text.slice(0, boundary).replace(/\n+$/, "");
      let remainder = text.slice(boundary).replace(/^\n+/, "");
      if (inFence) {
        part += `\n${fenceMarker.repeat(3)}`;
        remainder = `${fenceMarker.repeat(3)}\n${remainder}`;
      }
      chunks.push(part);
      current = remainder ? [remainder] : [];
    }
  }

  flush();
  return chunks.length > 0 ? chunks : [""];
}

export function markdownToPlainText(content: string): string {
  return content
    .replace(/```[^\n]*\n?/g, "")
    .replace(/```/g, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)")
    .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, (_, g1, g2) => g1 || g2)
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s*>\s?/gm, "| ")
    .replace(/^\s*[-*+]\s+/gm, "• ")
    .trim();
}

/**
 * QQ 通道策略：产品定位为纯单人私聊（C2C），已彻底移除群聊相关配置。
 */
export class QQPolicy {
  readonly enabled: boolean;
  readonly appId: string;
  readonly clientSecret: string;
  readonly gatewayIntents: number;
  readonly c2cEnabled: boolean;
  readonly userAllowlist: Set<string>;
  readonly allowUnlistedUsers: boolean;
  readonly maxQueueSize: number;
  readonly runTimeoutSeconds: number;

  constructor(settings: Record<string, string>) {
    const bool = (k: string, def = false) =>
      (settings[k] ?? String(def)).toLowerCase() === "true";
    const parseSet = (raw?: string) => {
      try {
        const arr = JSON.parse(raw || "[]");
        if (Array.isArray(arr)) {
          return new Set(arr.map((s) => String(s).trim()).filter(Boolean));
        }
      } catch {
        // ignore
      }
      return new Set<string>();
    };

    this.enabled = bool("enabled", false);
    this.appId = (settings.app_id ?? "").trim();
    this.clientSecret = settings.client_secret ?? "";
    this.gatewayIntents = Number(settings.gateway_intents || 0) || 0;
    this.c2cEnabled = bool("c2c_enabled", true);
    this.userAllowlist = parseSet(settings.user_allowlist);
    this.allowUnlistedUsers = bool("allow_unlisted_users", false);
    this.maxQueueSize = Math.max(1, Number(settings.max_queue_size || 32) || 32);
    this.runTimeoutSeconds = Math.max(1, Number(settings.run_timeout_seconds || 300) || 300);
  }

  /** 仅 C2C 私聊授权：按私聊开关与用户白名单判定。 */
  allowsC2C(userOpenid: string): boolean {
    return this.c2cEnabled && (this.allowUnlistedUsers || this.userAllowlist.has(userOpenid));
  }
}

export interface QQInboundEvent {
  contextType: "c2c" | "group";
  userOpenid: string;
  groupOpenid?: string;
  userName?: string;
  content: string;
  msgId: string;
}

/** 剔除官方 @ 标记（兼容 <@123> 与 <@!123> 两种写法）。 */
function stripMention(content: string): string {
  return (content ?? "").replace(/<@!?\d+>/g, "").trim();
}

interface ParsedApprovalCommand {
  decision: "approve_once" | "approve_session" | "reject";
  explicitId?: string;
  reason?: string;
}

export class QQBotService {
  readonly db: AppDatabase;
  readonly runtime: MemoriaAgentRuntime;
  status: "disabled" | "connecting" | "connected" | "stopped" | "error" = "disabled";
  lastError: string | null = null;
  private gateway: QQGateway | null = null;
  private readonly seenMessages = new Set<string>();
  /** 每个 QQ 会话上下文一条串行队列：同上下文串行、不同上下文并行。 */
  private readonly contextQueues = new Map<string, { pending: number; tail: Promise<void> }>();
  private senderFn?: (target: {
    contextType: "c2c" | "group";
    targetId: string;
    msgId: string;
    chunks: string[];
  }) => Promise<void>;
  private readonly gatewayDeps: QQGatewayDeps;
  private readonly unsubscribeApproval: () => void;

  constructor(
    db: AppDatabase,
    runtime: MemoriaAgentRuntime,
    options?: {
      senderFn?: (target: {
        contextType: "c2c" | "group";
        targetId: string;
        msgId: string;
        chunks: string[];
      }) => Promise<void>;
      gatewayDeps?: QQGatewayDeps;
    },
  ) {
    this.db = db;
    this.runtime = runtime;
    this.senderFn = options?.senderFn;
    this.gatewayDeps = options?.gatewayDeps ?? {};
    // 挂起审批瞬间主动推送 QQ 私聊提示（含子会话冒泡到该 C2C 根会话的审批）。
    this.unsubscribeApproval = this.runtime.hostManager.approvalManager.onApprovalCreated((record) =>
      this.onHostApprovalCreated(record),
    );
  }

  getPolicy(): QQPolicy {
    return new QQPolicy(this.db.getQQSettings());
  }

  async reload(): Promise<void> {
    await this.stop();
    const policy = this.getPolicy();
    if (!policy.enabled) {
      this.status = "disabled";
      this.lastError = null;
      return;
    }
    if (!policy.appId || !policy.clientSecret) {
      this.status = "error";
      this.lastError = "QQ App ID and Client Secret are required";
      this.db.logQQBotEvent({
        category: "connection",
        level: "ERROR",
        eventType: "CONFIG_ERROR",
        summary: this.lastError,
      });
      return;
    }

    this.status = "connecting";
    this.lastError = null;
    this.db.logQQBotEvent({
      category: "connection",
      level: "INFO",
      eventType: "CONNECTING",
      summary: `正在连接 QQ 网关 (AppID: ${policy.appId})`,
    });

    const gateway = new QQGateway(
      {
        appId: policy.appId,
        clientSecret: policy.clientSecret,
        intents: policy.gatewayIntents || DEFAULT_GATEWAY_INTENTS,
      },
      {
        onReady: (sessionId) => {
          this.status = "connected";
          this.lastError = null;
          this.db.logQQBotEvent({
            category: "connection",
            level: "INFO",
            eventType: "READY",
            summary: `QQ 网关已连接 (AppID: ${policy.appId})`,
            details: sessionId ? `session_id=${sessionId}` : null,
          });
        },
        onEvent: (event) => this.onGatewayEvent(event),
        onDisconnect: (reason) => {
          // 断开后网关会自动重连，状态回落到 connecting，避免对外谎报在线。
          if (this.status === "connected") this.status = "connecting";
          this.lastError = reason;
          this.db.logQQBotEvent({
            category: "connection",
            level: "WARN",
            eventType: "DISCONNECTED",
            summary: `QQ 网关连接中断: ${reason.slice(0, 120)}`,
            details: reason,
          });
        },
        onFatal: (error) => {
          this.status = "error";
          this.lastError = error.message;
          this.db.logQQBotEvent({
            category: "connection",
            level: "ERROR",
            eventType: "ERROR",
            summary: error.message.slice(0, 200),
            details: error.message,
          });
        },
      },
      this.gatewayDeps,
    );
    this.gateway = gateway;
    gateway.start();
  }

  async stop(): Promise<void> {
    const gateway = this.gateway;
    this.gateway = null;
    if (gateway) await gateway.stop();
    if (this.status !== "disabled") this.status = "stopped";
  }

  /** 释放审批监听（运行时关闭时调用）。 */
  dispose(): void {
    try {
      this.unsubscribeApproval();
    } catch {
      // ignore
    }
  }

  /**
   * 带外（Out-of-band）命令的统一前置：白名单拦截 + 异步错误日志包装。
   * 审批口令与 `/new` 共用，避免重复散落的 POLICY_BLOCKED / MSG_ERROR 分支。
   */
  private dispatchOutOfBandCommand(
    event: QQInboundEvent,
    policy: QQPolicy,
    labels: { command: string; failed: string },
    handler: (event: QQInboundEvent) => Promise<unknown>,
  ): void {
    if (!policy.allowsC2C(event.userOpenid)) {
      this.db.logQQBotEvent({
        category: "message",
        level: "WARN",
        eventType: "POLICY_BLOCKED",
        sourceType: "c2c",
        sourceId: event.userOpenid,
        userName: event.userOpenid,
        summary: `拦截未授权用户的${labels.command}: ${event.userOpenid}`,
      });
      return;
    }
    void handler(event).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      this.db.logQQBotEvent({
        category: "message",
        level: "ERROR",
        eventType: "MSG_ERROR",
        sourceType: "c2c",
        sourceId: event.userOpenid,
        summary: `${labels.failed}: ${message.slice(0, 120)}`,
        details: message,
      });
    });
  }

  /** 网关事件入口：仅处理 C2C 私聊消息，任何群事件一律忽略。 */
  private onGatewayEvent(event: any): void {
    const type = String(event?.t ?? "");
    if (type !== "C2C_MESSAGE_CREATE") return;

    const data = event?.d ?? {};
    const msgId = String(data.id ?? "");
    const author = data.author ?? {};
    const userOpenid = String(author.user_openid ?? author.member_openid ?? "");
    const content = String(data.content ?? "");

    // 按 msgId 去重（网关重连可能重放已投递事件）。
    if (!msgId || !userOpenid) return;
    if (this.seenMessages.has(msgId)) return;
    this.seenMessages.add(msgId);
    if (this.seenMessages.size > 1000) {
      this.seenMessages.delete(this.seenMessages.values().next().value as string);
    }

    const policy = this.getPolicy();
    const convKey = this.conversationKey(userOpenid);

    const inbound: QQInboundEvent = {
      contextType: "c2c",
      userOpenid,
      userName: userOpenid,
      content,
      msgId,
    };

    // `/new` 与审批命令一样必须带外处理：旧会话的串行队列此刻可能正被
    // 等待审批或长时间运行的一轮占着，排队会导致“新对话”永远开不出来。
    if (this.isNewConversationCommand(content)) {
      this.dispatchOutOfBandCommand(
        inbound,
        policy,
        { command: "/new 命令", failed: "新建会话命令处理失败" },
        (e) => this.handleNewConversationCommand(e),
      );
      return;
    }

    // 审批命令必须带外处理：该会话的串行队列此时正被等待审批的那一轮占着，
    // 若排队会永远等不到。但白名单校验不能因此绕过。
    if (this.parseApprovalCommand(content)) {
      this.dispatchOutOfBandCommand(
        inbound,
        policy,
        { command: "审批命令", failed: "审批命令处理失败" },
        (e) => this.handleApprovalCommand(e),
      );
      return;
    }

    const accepted = this.enqueueByContext(convKey, policy.maxQueueSize, async () => {
      await this.handleInboundMessage(inbound);
    });

    if (!accepted) {
      this.db.logQQBotEvent({
        category: "message",
        level: "WARN",
        eventType: "QUEUE_FULL",
        sourceType: "c2c",
        sourceId: userOpenid,
        summary: `QQ 会话队列已满（上限 ${policy.maxQueueSize}），已丢弃消息`,
      });
    }
  }

  /** 当前活跃会话键：未轮转为 `qq_c2c_<openid>`，轮转后为 `qq_c2c_<openid>::<shortId>`。 */
  private conversationKey(userOpenid: string): string {
    return this.db.getQQActiveConversationId(userOpenid);
  }

  /** 精确匹配 `/new`（忽略首尾空白、`<@!bot>` 提及与大小写）。 */
  private isNewConversationCommand(content: string): boolean {
    return /^\/new$/i.test(stripMention(content));
  }

  /**
   * 解析三态审批口令：
   * - `/approve [id]` / `批准 [id]` -> approve_once
   * - `/approve session [id]` / `批准同类 [id]` -> approve_session
   * - `/reject [id] [原因]` / `拒绝 [原因]` -> reject（可带指导原因）
   */
  private parseApprovalCommand(content: string): ParsedApprovalCommand | null {
    const cleaned = stripMention(content);
    if (!cleaned) return null;

    let m = /^(?:\/approve\s+session|批准同类)(?:\s+(appr_[A-Za-z0-9]+))?$/i.exec(cleaned);
    if (m) return { decision: "approve_session", explicitId: m[1]?.trim() };

    m = /^(?:\/approve|批准)(?:\s+(appr_[A-Za-z0-9]+))?$/i.exec(cleaned);
    if (m) return { decision: "approve_once", explicitId: m[1]?.trim() };

    m = /^(?:\/reject|拒绝)(?:\s+(appr_[A-Za-z0-9]+))?(?:\s+([\s\S]+))?$/i.exec(cleaned);
    if (m) {
      return {
        decision: "reject",
        explicitId: m[1]?.trim(),
        reason: m[2]?.trim() || undefined,
      };
    }
    return null;
  }

  private async handleApprovalCommand(event: QQInboundEvent): Promise<{
    allowed: boolean;
    replies: string[];
  }> {
    const cmd = this.parseApprovalCommand(event.content);
    if (!cmd) return { allowed: true, replies: [] };

    const targetId = event.userOpenid;
    const convKey = this.conversationKey(targetId);
    const manager = this.runtime.hostManager.approvalManager;
    const targetApproval = cmd.explicitId
      ? manager.getApproval(cmd.explicitId)
      : manager.listPendingApprovals().find((a) => this.approvalOwnedBy(a, convKey));

    if (!targetApproval || !this.approvalOwnedBy(targetApproval, convKey)) {
      const msg = targetApproval
        ? "该审批不属于当前会话，请在发起操作的原会话中确认。"
        : "当前会话没有待审批的主机指令。";
      await this.dispatchReply("c2c", targetId, event.msgId, [msg]);
      return { allowed: true, replies: [msg] };
    }

    const updated = await this.runtime.respondHostApproval(targetApproval.id, {
      decision: cmd.decision,
      reason: cmd.reason,
    });

    let replyText: string;
    if (cmd.decision === "reject") {
      replyText = `已拒绝主机 [${targetApproval.host_name}] 执行指令: \`${targetApproval.command}\`${cmd.reason ? `（原因：${cmd.reason}）` : ""}`;
    } else if (cmd.decision === "approve_session" && targetApproval.action_signature) {
      replyText = `已批准主机 [${targetApproval.host_name}] 执行指令: \`${targetApproval.command}\`，并允许本会话同类操作 \`${targetApproval.action_signature}\``;
    } else {
      replyText = `已批准主机 [${targetApproval.host_name}] 执行指令: \`${targetApproval.command}\``;
    }
    await this.dispatchReply("c2c", targetId, event.msgId, [replyText]);
    this.db.logQQBotEvent({
      category: "message",
      level: "INFO",
      eventType: cmd.decision === "reject" ? "APPROVAL_REJECTED" : "APPROVAL_ACCEPTED",
      sourceType: "c2c",
      sourceId: targetId,
      userName: event.userName,
      summary: replyText,
    });
    return { allowed: true, replies: [replyText] };
  }

  /**
   * `/new`：中止旧会话在途运行与挂起审批，保留旧会话历史，切换到一个全新的零披露会话。
   * 该方法必须带外调用（不进入旧会话串行队列），否则会被等待审批的旧轮次永久阻塞。
   */
  private async handleNewConversationCommand(event: QQInboundEvent): Promise<{
    allowed: boolean;
    replies: string[];
  }> {
    const targetId = event.userOpenid;
    const currentConvId = this.conversationKey(targetId);
    const existing = this.db.getConversation(currentConvId);

    if (existing) {
      // 先结单唤醒等待器，再中止在途任务；绝不删除旧会话记录，保留供 Web 历史回查。
      const pending = this.runtime.hostManager.approvalManager.listPendingApprovals(currentConvId);
      for (const approval of pending) {
        await this.runtime
          .respondHostApproval(approval.id, {
            decision: "reject",
            reason: "用户开启新对话，已取消原待审批操作",
          })
          .catch(() => {});
      }
      await this.runtime.abortConversation(currentConvId).catch(() => {});
    }

    const newConvId = formatQQConversationId(
      targetId,
      randomUUID().replace(/-/g, "").slice(0, 8),
    );
    await this.runtime.createConversation({
      id: newConvId,
      title: "QQ 私聊",
      channel: "qq",
    });
    this.db.setQQActiveConversationId(targetId, newConvId);

    const reply = "已开启新对话，上下文与已激活资源已重置。";
    await this.dispatchReply("c2c", targetId, event.msgId, [reply]);
    this.db.logQQBotEvent({
      category: "message",
      level: "INFO",
      eventType: "NEW_CONVERSATION",
      sourceType: "c2c",
      sourceId: targetId,
      userName: event.userName,
      summary: `已开启新对话: ${newConvId}`,
    });
    return { allowed: true, replies: [reply] };
  }

  /** 同上下文串行执行；超出 maxQueueSize 则拒绝。 */
  private enqueueByContext(key: string, limit: number, task: () => Promise<void>): boolean {
    const state = this.contextQueues.get(key) ?? { pending: 0, tail: Promise.resolve() };
    if (state.pending >= limit) return false;
    state.pending += 1;
    this.contextQueues.set(key, state);
    state.tail = state.tail
      .then(task)
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        this.db.logQQBotEvent({
          category: "message",
          level: "ERROR",
          eventType: "MSG_ERROR",
          sourceId: key,
          summary: `QQ 消息处理失败: ${message.slice(0, 120)}`,
          details: message,
        });
      })
      .finally(() => {
        state.pending -= 1;
        if (state.pending === 0 && this.contextQueues.get(key) === state) {
          this.contextQueues.delete(key);
        }
      });
    return true;
  }

  /** 只有发起该审批的同一 QQ 私聊会话才能批准/拒绝它。 */
  private approvalOwnedBy(approval: { session_id?: string; conversation_id?: string } | undefined, convKey: string): boolean {
    const conversationId = approval?.conversation_id ?? approval?.session_id;
    if (!conversationId) return false;
    return this.db.getConversation(conversationId)?.id === convKey;
  }

  /** 挂起审批瞬间主动向对应 QQ 私聊用户发送待审批提示。 */
  private onHostApprovalCreated(record: HostApprovalRecord): void {
    const conversationId = String(record.conversation_id ?? "");
    // `/new` 轮转后的会话 ID 形如 `qq_c2c_<openid>::<shortId>`：
    // 统一交由 parseQQConversationOpenid 剥离固定前缀并按 `::` 切分，避免把轮转后缀误当成 openid。
    const openid = parseQQConversationOpenid(conversationId);
    if (!openid) return;
    const policy = this.getPolicy();
    if (!policy.c2cEnabled) return;

    const lines = [
      "🔐 主机操作待审批",
      `主机：${record.host_name} (${record.host_id})`,
      `风险等级：${riskTierLabel(record.risk_tier)}`,
      `指令：\`${record.command}\``,
      ...(record.action_signature ? [`同类操作签名：\`${record.action_signature}\``] : []),
      "",
      "快捷回复：",
      "· /approve 允许本次",
      ...(record.action_signature ? ["· /approve session 允许本会话同类操作"] : []),
      "· /reject 原因说明 拒绝并给出指导意见",
    ];
    void this.dispatchReply("c2c", openid, "", [lines.join("\n")]).catch(() => {});
  }

  private async waitWithTimeout(promise: Promise<unknown>, seconds: number): Promise<"done" | "timeout"> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise.then(() => "done" as const),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), Math.max(1, seconds) * 1000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async handleInboundMessage(event: QQInboundEvent): Promise<{
    allowed: boolean;
    replies: string[];
  }> {
    const start = Date.now();
    const policy = this.getPolicy();
    const targetId = event.userOpenid;

    if (!policy.allowsC2C(event.userOpenid)) {
      this.db.logQQBotEvent({
        category: "message",
        level: "WARN",
        eventType: "POLICY_BLOCKED",
        sourceType: "c2c",
        sourceId: targetId,
        userName: event.userName,
        summary: `拦截未在白名单的 QQ 消息: ${event.userOpenid}`,
        durationMs: Date.now() - start,
      });
      // 白名单默认关闭时用户什么都收不到，会被当成“机器人不在线”。
      // 回一条带 OpenID 的提示，让用户能把标识交给管理员加白。
      if (policy.c2cEnabled) {
        const notice =
          "您暂未获得该 Bot 的访问权限。\n\n" +
          `您的身份标识 (OpenID) 为：\n${event.userOpenid}\n\n` +
          "请将此标识提供给管理员加入白名单后即可对话。";
        await this.dispatchReply("c2c", targetId, event.msgId, [notice]).catch(() => {});
        return { allowed: false, replies: [notice] };
      }
      return { allowed: false, replies: [] };
    }

    const cleanedContent = stripMention(event.content);
    if (!cleanedContent) {
      return { allowed: true, replies: [] };
    }

    // 审批命令正常情况下已由 onGatewayEvent 带外处理；这里兼容直接调用本方法的入口。
    if (this.parseApprovalCommand(cleanedContent)) {
      return this.handleApprovalCommand(event);
    }

    // `/new` 同样兼容直接调用入口；正常情况下由 onGatewayEvent 带外处理。
    if (this.isNewConversationCommand(cleanedContent)) {
      return this.handleNewConversationCommand(event);
    }

    // Normal Agent turn over pi-durable
    // 与 Web 会话一致保持零披露初始态：不预挂载任何知识库/主机，
    // 完全复用主会话的自然语言发现、确认与激活链路。
    const convKey = this.conversationKey(targetId);

    const { summary, submission } = await this.runtime.submitMessage({
      conversationId: convKey,
      content: cleanedContent,
      channel: "qq",
    });

    const outcome = await this.waitWithTimeout(submission.wait(BACKGROUND_CONTEXT), policy.runTimeoutSeconds);
    if (outcome === "timeout") {
      await this.runtime.abortConversation(summary.id).catch(() => {});
      const msg = `处理超时（超过 ${policy.runTimeoutSeconds} 秒），任务已中止。可尝试缩小问题范围后重试。`;
      await this.dispatchReply("c2c", targetId, event.msgId, [msg]);
      this.db.logQQBotEvent({
        category: "message",
        level: "WARN",
        eventType: "RUN_TIMEOUT",
        sourceType: "c2c",
        sourceId: targetId,
        summary: `QQ 会话执行超时（${policy.runTimeoutSeconds}s）`,
        durationMs: Date.now() - start,
      });
      return { allowed: true, replies: [msg] };
    }
    const msgs = (await this.runtime.getConversationMessages(summary.id)) ?? [];
    const lastAssistant = [...msgs].reverse().find((m) => m.role === "assistant");
    const answerText = lastAssistant?.content || "(已完成处理)";
    const chunks = splitMarkdown(answerText);

    await this.dispatchReply("c2c", targetId, event.msgId, chunks);

    this.db.logQQBotEvent({
      category: "message",
      level: "INFO",
      eventType: "C2C_MESSAGE",
      sourceType: "c2c",
      sourceId: targetId,
      userName: event.userName || event.userOpenid,
      summary: `已回复 QQ 消息: ${cleanedContent.slice(0, 40)}`,
      durationMs: Date.now() - start,
      details: JSON.stringify({ prompt: cleanedContent, answer: answerText.slice(0, 200) }),
    });

    return { allowed: true, replies: chunks };
  }

  private async dispatchReply(
    contextType: "c2c",
    targetId: string,
    msgId: string,
    chunks: string[],
  ): Promise<void> {
    if (this.senderFn) {
      await this.senderFn({ contextType, targetId, msgId, chunks });
      return;
    }
    const gateway = this.gateway;
    if (!gateway || this.status !== "connected") {
      // 网关未连接（如经 API 直接注入消息或连接失败）。答案已写入 replies，这里只标记未投递。
      this.db.logQQBotEvent({
        category: "message",
        level: "WARN",
        eventType: "DELIVERY_SKIPPED",
        sourceType: contextType,
        sourceId: targetId,
        summary: "QQ 网关未连接，回复未投递",
      });
      return;
    }
    for (let i = 0; i < chunks.length; i++) {
      await gateway.sendMessage({
        contextType,
        targetId,
        content: chunks[i],
        replyTo: i === 0 && msgId ? msgId : undefined,
      });
    }
  }
}
