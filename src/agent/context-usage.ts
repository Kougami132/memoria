import { calculateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  CompactionEntry,
  CompactionTask,
  GenerationTask,
  ResetEntry,
  type ContextView,
  type Conversation,
  type ConversationId,
  type EntryId,
  type EntryRecord,
  type Storage,
  type TaskOutcome,
} from "@earendil-works/pi-durable";
import type { CompactionRecord, ContextUsage } from "../../shared/context-usage.ts";
import { TOOL_RESULT_PAUSE_REASON } from "./compaction.ts";

/** 对齐 pi-durable 1.1 的 estimateContext。摘要之前的请求没有携带新摘要，不能当作基准。 */
export function usedTokens(view: ContextView): number {
  const headId = view.head?.id ?? -Infinity;
  for (let i = view.entries.length - 1; i >= 0; i--) {
    if (view.entries[i].id <= headId) break;
    const anchor = view.contributions[i].findLast(
      (message) => message.role === "assistant" && calculateContextTokens(message.usage) > 0,
    );
    if (anchor?.role === "assistant") {
      return view.messages.slice(view.messages.lastIndexOf(anchor) + 1)
        .reduce((n, message) => n + estimateMessageTokens(message), calculateContextTokens(anchor.usage));
    }
  }
  return view.messages.reduce((n, message) => n + estimateMessageTokens(message), 0);
}

interface Marker {
  id: EntryId;
  createdAt: string;
  record?: CompactionRecord;
}

interface Reading {
  tail?: EntryId;
  head?: EntryId;
  overflow?: boolean;
  tokens: number;
  markers: Marker[];
}

function failed(outcome?: TaskOutcome<unknown>) {
  return outcome?.status === "failed" || outcome?.status === "faulted" || outcome?.status === "orphaned";
}

function reason(value: unknown) {
  return value && typeof value === "object" && "reason" in value ? value.reason : undefined;
}

/** 仅缓存不可变条目的读数。模型、任务状态独立变化，每次读取时单独解析。 */
export class ContextUsageReader {
  private readonly cache = new Map<ConversationId, Reading>();
  private readonly storage: Storage;

  constructor(storage: Storage) {
    this.storage = storage;
  }

  async read(conv: Conversation | undefined, contextWindow: number, includeHistory: boolean): Promise<ContextUsage> {
    const reading = conv && await this.current(conv);
    const markers = reading?.markers ?? [];
    const usage: ContextUsage = {
      usedTokens: reading?.tokens ?? 0,
      contextWindow,
      estimated: true,
      compactionCount: markers.length,
      lastCompactedAt: markers.at(-1)?.createdAt ?? null,
      ...(conv && reading ? await this.status(conv.id, reading) : { status: "idle" as const }),
    };
    if (includeHistory) {
      usage.history = [];
      if (conv) {
        for (const marker of markers) {
          marker.record ??= await this.record(conv, marker);
          usage.history.push(marker.record);
        }
      }
    }
    return usage;
  }

  private async current(conv: Conversation): Promise<Reading> {
    const tail = (await conv.entries({}, 1, undefined, ctx)).items[0]?.id;
    const cached = this.cache.get(conv.id);
    if (cached && cached.tail === tail) return cached;
    if (tail === undefined) return { tokens: 0, markers: [] };
    const view = await conv.context(ctx, { at: tail });
    const markers = await this.markers(conv.id, view.head, cached?.markers ?? []);
    const last = view.entries.at(-1)?.model?.at(-1);
    const overflow = last?.role === "assistant" && isContextOverflow(last);
    const reading = { tail, head: view.head?.id, overflow, tokens: usedTokens(view), markers };
    this.cache.set(conv.id, reading);
    return reading;
  }

  private async status(conversationId: ConversationId, reading: Reading): Promise<Pick<ContextUsage, "status" | "error">> {
    const latest = async (kind: string) => (await this.storage.scanTasks(
      { conversationId, kind, order: "descending" }, 1, undefined, ctx,
    )).items[0];
    if (!reading.tail) return { status: "idle" };
    const generationTask = await latest(GenerationTask.definition.name);
    // 工具结果卸载后仍放不下必要提示时，生成任务以明确原因暂停。
    if (failed(generationTask?.state.outcome)) {
      const detail = generationTask?.state.outcome?.error?.detail as any;
      if (reason(detail) === TOOL_RESULT_PAUSE_REASON && typeof detail?.message === "string") {
        return { status: "blocked", error: detail.message };
      }
    }
    // 没有可切分历史或压缩后再次溢出时，引擎不会再创建压缩任务。等待生成最终失败后才提示恢复。
    if (reading.overflow && failed(generationTask?.state.outcome)) {
      return { status: "blocked", error: "上下文超出模型窗口，无法通过自动压缩继续生成。请缩短输入或切换到窗口更大的模型。" };
    }
    const task = await latest(CompactionTask.definition.name);
    if (!task || task.id < (reading.head ?? 0)) return { status: "idle" };
    if (task.state.status !== "terminal") return { status: "compacting" };
    if (!failed(task.state.outcome)) return { status: "idle" };

    // 仅映射引擎原因，供应商错误及任务参数可能含原文或密钥。
    const unavailable = reason(task.state.outcome.error?.detail) === "no_model";
    const failure = unavailable ? "模型不可用，无法压缩上下文" : "压缩摘要生成失败";
    // 工具调用可在摘要完成前启动下一次生成。新的生成不清除后台失败，直到摘要生效或会话重置。
    if (task.background) {
      return { status: "background_failed", error: `${failure}，仍可继续对话。` };
    }
    // 阈值压缩失败后引擎仍可能直接生成成功，只有所属生成确实终止才显示阻塞。
    const generation = await latest(GenerationTask.definition.name);
    if (task.owner !== undefined && generation?.id === task.owner && failed(generation.state.outcome)) {
      const overflow = reason(task.input) === "overflow" ? "上下文超出模型窗口，" : "";
      return { status: "blocked", error: `${overflow}${failure}，本次生成已停止。` };
    }
    return { status: "idle" };
  }

  /** 通过 head 索引只读已落盘的标记，忽略尚在排队或已失效的摘要。 */
  private async markers(id: ConversationId, head: EntryRecord | undefined, previous: Marker[]) {
    const added: Marker[] = [];
    while (head && !ResetEntry.is(head)) {
      if (head.id === previous.at(-1)?.id) return previous.concat(added.reverse());
      if (CompactionEntry.is(head)) {
        added.push({ id: head.id, createdAt: new Date(head.model![0].timestamp).toISOString() });
      }
      head = await this.storage.findLatestHeadMarker(id, (head.id - 1) as EntryId, ctx);
    }
    return added.reverse();
  }

  private async record(conv: Conversation, marker: Marker): Promise<CompactionRecord> {
    // ID 在会话之间交错，必须取本会话实际可见的上一条。
    const previous = (await conv.entries({ maxEntryId: (marker.id - 1) as EntryId }, 1, undefined, ctx)).items[0];
    return {
      entryId: marker.id,
      createdAt: marker.createdAt,
      beforeTokens: previous ? usedTokens(await conv.context(ctx, { at: previous.id })) : 0,
      afterTokens: usedTokens(await conv.context(ctx, { at: marker.id })),
    };
  }
}
