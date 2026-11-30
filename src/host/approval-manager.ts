import { randomBytes, randomUUID } from "node:crypto";
import type {
  HostApprovalDecisionScope,
  HostApprovalRecord,
  HostApprovalStatus,
  OperationRiskTier,
} from "../../shared/types.ts";
import type { AppDatabase } from "../db/database.ts";

export type HostApprovalDecision =
  | boolean
  | {
      decision?: "approve_once" | "approve_session" | "reject";
      approved?: boolean;
      reason?: string;
    };

export type HostApprovalCreatedListener = (record: HostApprovalRecord) => void;

interface WaiterEntry {
  waiters: Array<(status: HostApprovalStatus) => void>;
}

/** `createApproval` 入参：显式区分新旧字段，避免一行塞满兼容参数。 */
export interface CreateApprovalParams {
  hostId: string;
  hostName: string;
  command: string;
  /** @deprecated 兼容旧调用方，映射 conversationId。 */
  sessionId?: string;
  conversationId?: string;
  childConversationId?: string | null;
  toolCallId?: string;
  toolName?: string;
  riskTier?: OperationRiskTier;
  actionSignature?: string | null;
  crossesWritableBoundary?: boolean;
  timeoutMs?: number;
}

export class HostApprovalManager {
  readonly defaultTimeoutMs: number;
  private readonly db?: AppDatabase;
  private readonly waiters = new Map<string, WaiterEntry>();
  private readonly memoryRecords = new Map<string, HostApprovalRecord>();
  private readonly listeners: HostApprovalCreatedListener[] = [];

  constructor(
    options?: number | { db?: AppDatabase; defaultTimeoutMs?: number },
    db?: AppDatabase,
  ) {
    if (typeof options === "number") {
      this.defaultTimeoutMs = options;
      this.db = db;
    } else {
      this.defaultTimeoutMs = options?.defaultTimeoutMs ?? 300_000;
      this.db = options?.db ?? db;
    }
  }

  onApprovalCreated(listener: HostApprovalCreatedListener): () => void {
    this.listeners.push(listener);
    return () => {
      const idx = this.listeners.indexOf(listener);
      if (idx >= 0) this.listeners.splice(idx, 1);
    };
  }

  private emitCreated(record: HostApprovalRecord): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(record);
      } catch {
        // 监听器异常不得影响审批主流程。
      }
    }
  }

  private toManagerRecord(record: HostApprovalRecord): HostApprovalRecord {
    return { ...record, session_id: record.conversation_id };
  }

  /**
   * 幂等创建审批单，并严格遵循重启续接语义：
   * - 无既有记录：落库/入内存一条新的 pending 单并广播 `onApprovalCreated`。
   * - 既有 pending 且未过期：直接复用，不重复广播。
   * - 既有 pending 但已过期：原子结单为 `timeout` 并原样返回（绝不重置回 pending）。
   * - 既已结单（approved / rejected / timeout）：原样返回，不覆盖、不重复广播，
   *   使重放任务在 `waitForDecision` 立即拿到既有结论。
   */
  createApproval(params: CreateApprovalParams): HostApprovalRecord {
    const conversationId = params.conversationId ?? params.sessionId ?? "unknown_conversation";
    const toolCallId = params.toolCallId ?? `auto_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const expiresAt = Date.now() + (params.timeoutMs ?? this.defaultTimeoutMs);
    const toolName = params.toolName ?? "host_exec";
    const riskTier = params.riskTier ?? "operate";
    const now = Date.now();

    if (this.db) {
      const existing = this.db.getApprovalByCall(conversationId, toolCallId);
      if (existing) {
        if (existing.status === "pending" && now >= existing.expires_at) {
          // 重启后遇到已超时挂起单：原子结单为 timeout 并立即返回，绝不重置回 pending。
          const timedOut = this.db.decideApproval(existing.id, { status: "timeout" });
          return this.toManagerRecord(timedOut ?? existing);
        }
        // 未过期 pending 或重启间隙已结单：直接复用，不覆盖、不重复广播。
        return this.toManagerRecord(existing);
      }

      const saved = this.db.upsertPendingApproval({
        conversationId,
        childConversationId: params.childConversationId ?? null,
        toolCallId,
        hostId: params.hostId,
        hostName: params.hostName,
        toolName,
        command: params.command,
        riskTier,
        actionSignature: params.actionSignature ?? null,
        crossesWritableBoundary: params.crossesWritableBoundary ?? false,
        expiresAt,
      });
      const record = this.toManagerRecord(saved);
      this.emitCreated(record);
      return record;
    }

    const existing = [...this.memoryRecords.values()].find(
      (r) => r.conversation_id === conversationId && r.tool_call_id === toolCallId,
    );
    if (existing) {
      if (existing.status === "pending" && now >= existing.expires_at) {
        existing.status = "timeout";
        existing.decided_at = now;
      }
      return existing;
    }

    const id = `appr_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const record: HostApprovalRecord = {
      id,
      conversation_id: conversationId,
      child_conversation_id: params.childConversationId ?? null,
      tool_call_id: toolCallId,
      host_id: params.hostId,
      host_name: params.hostName,
      tool_name: toolName,
      command: params.command,
      risk_tier: riskTier,
      action_signature: params.actionSignature ?? null,
      crosses_writable_boundary: params.crossesWritableBoundary ?? false,
      status: "pending",
      decision_scope: null,
      reject_reason: null,
      created_at: now,
      expires_at: expiresAt,
      decided_at: null,
      session_id: conversationId,
      authorization_token: randomBytes(24).toString("base64url"),
    };
    this.memoryRecords.set(id, record);
    this.emitCreated(record);
    return record;
  }

  getApproval(approvalId: string): HostApprovalRecord | undefined {
    if (this.db) {
      const row = this.db.getApprovalById(approvalId);
      return row ? this.toManagerRecord(row) : undefined;
    }
    return this.memoryRecords.get(approvalId);
  }

  listPendingApprovals(sessionId?: string): HostApprovalRecord[] {
    if (this.db) {
      this.db.expireStaleApprovals();
      const rows = this.db.listPendingApprovals(
        sessionId ? { conversationId: sessionId } : undefined,
      );
      return rows.map((r) => this.toManagerRecord(r));
    }
    const now = Date.now();
    const out: HostApprovalRecord[] = [];
    for (const record of this.memoryRecords.values()) {
      if (record.status === "pending" && now >= record.expires_at) {
        record.status = "timeout";
        record.decided_at = now;
      }
      if (record.status !== "pending") continue;
      if (sessionId && record.conversation_id !== sessionId) continue;
      out.push(record);
    }
    return out;
  }

  private persistDecision(
    approvalId: string,
    status: HostApprovalStatus,
    scope: HostApprovalDecisionScope | null,
    reason: string | null,
  ): HostApprovalRecord | undefined {
    if (this.db) {
      this.db.decideApproval(approvalId, {
        status,
        decisionScope: scope,
        rejectReason: reason,
      });
      const row = this.db.getApprovalById(approvalId);
      return row ? this.toManagerRecord(row) : undefined;
    }
    const record = this.memoryRecords.get(approvalId);
    if (!record) return undefined;
    if (record.status === "pending") {
      record.status = status;
      record.decision_scope = scope;
      record.reject_reason = reason;
      record.decided_at = Date.now();
    }
    return record;
  }

  respond(approvalId: string, decision: HostApprovalDecision): HostApprovalRecord | undefined {
    const record = this.getApproval(approvalId);
    if (!record) return undefined;
    if (record.status !== "pending") return record;

    let status: HostApprovalStatus;
    let scope: HostApprovalDecisionScope | null = null;
    let reason: string | null = null;

    if (typeof decision === "boolean") {
      status = decision ? "approved" : "rejected";
      scope = "once";
    } else {
      const decisionKey = decision.decision;
      if (decisionKey === "reject" || (decisionKey === undefined && decision.approved === false)) {
        status = "rejected";
        reason = decision.reason ?? null;
      } else if (decisionKey === "approve_session") {
        status = "approved";
        scope = "session";
        reason = decision.reason ?? null;
      } else {
        status = "approved";
        scope = "once";
        reason = decision.reason ?? null;
      }
    }

    const updated = this.persistDecision(approvalId, status, scope, reason);
    const entry = this.waiters.get(approvalId);
    if (entry) {
      for (const resolve of entry.waiters.splice(0)) resolve(status);
      this.waiters.delete(approvalId);
    }
    return updated ?? this.getApproval(approvalId);
  }

  private ensureWaiterEntry(approvalId: string): WaiterEntry {
    let entry = this.waiters.get(approvalId);
    if (!entry) {
      entry = { waiters: [] };
      this.waiters.set(approvalId, entry);
    }
    return entry;
  }

  async waitForDecision(
    approvalId: string,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<HostApprovalStatus> {
    const record = this.getApproval(approvalId);
    if (!record) return "rejected";
    if (record.status !== "pending") return record.status;

    const remaining =
      timeoutMs ??
      Math.max(0, (record.expires_at || Date.now() + this.defaultTimeoutMs) - Date.now());

    return new Promise<HostApprovalStatus>((resolve) => {
      const entry = this.ensureWaiterEntry(approvalId);

      const finish = (status: HostApprovalStatus) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const idx = entry.waiters.indexOf(waiter);
        if (idx >= 0) entry.waiters.splice(idx, 1);
        resolve(status);
      };

      const timer = setTimeout(() => {
        if (this.getApproval(approvalId)?.status === "pending") {
          this.persistDecision(approvalId, "timeout", null, null);
        }
        finish("timeout");
      }, remaining);

      const onAbort = () => {
        if (this.getApproval(approvalId)?.status === "pending") {
          this.persistDecision(approvalId, "rejected", "once", null);
        }
        finish("rejected");
      };

      const waiter = (status: HostApprovalStatus) => {
        finish(status);
      };

      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      entry.waiters.push(waiter);
    });
  }
}
