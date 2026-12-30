import {
  CompactionTask,
  DEFAULT_COMPACTION_POLICY,
  GenerationTask,
  LiveDoc,
  defineTask,
  type AnyTask,
  type ModelRef,
  type RegistryReader,
  type TaskRuntime,
} from "@earendil-works/pi-durable";

/** 暂停原因写入生成任务失败详情，供上下文占用与界面展示。 */
export const TOOL_RESULT_PAUSE_REASON = "tool_result_pause";

/** 回答预留量：按模型最大输出在窗口的 15% 至 25% 之间取值，工具结果预算与自动压缩共用同一份预留。 */
export function reserveTokensFor(model: { contextWindow: number; maxTokens: number }): number {
  const { contextWindow, maxTokens } = model;
  const reserve = Math.ceil(contextWindow * 0.15);
  return Math.max(reserve, Math.min(maxTokens, Math.floor(contextWindow * 0.25)));
}

// pi-durable 1.1.0 的 HarnessSettings 跨会话共享。只为当前任务阶段提供独立的
// settings 视图，保留引擎原有的切分、摘要、落盘和恢复逻辑。
function withPolicy<I, S, R, H extends object>(
  runtime: TaskRuntime<I, S, R, H>,
  ref: ModelRef | undefined,
): TaskRuntime<I, S, R, H> {
  const model = ref && runtime.models.getModel(ref.provider, ref.modelId);
  if (!model || model.contextWindow <= 0) return runtime;
  // 目标 70% 后台、85% 阻塞。长输出最多预留 25%，即使输出上限等于
  // 整个窗口，仍有至少 5% 的空间在后台生成摘要。
  const { contextWindow } = model;
  const reserveTokens = reserveTokensFor(model);
  const reserve = Math.ceil(contextWindow * 0.15);
  const compaction = {
    enabled: true,
    reserveTokens,
    keepRecentTokens: Math.min(DEFAULT_COMPACTION_POLICY.keepRecentTokens, reserve),
    backgroundTokens: Math.ceil(contextWindow * 0.30) - reserveTokens,
  };
  return {
    ...runtime,
    get settings() {
      return { ...runtime.settings, compaction };
    },
  };
}

/** 与 pi 的 `endRun` 等价：结束本轮运行并结算输入，保留原工具执行状态。 */
async function failPaused(runtime: any, text: string, context: any): Promise<void> {
  await runtime.commit(async (tx: any) => {
    const live = await tx.doc(LiveDoc, runtime.conversationId);
    if (live.run?.taskId === runtime.taskId) {
      for (const id of live.run.inputs) {
        tx.settleSubmission(id, { status: "unanswered", reason: "model_error", detail: text });
      }
      delete live.run;
    }
    delete live.generation;
    delete live.tools;
    return {
      status: "terminal",
      outcome: {
        status: "failed",
        error: { message: text, detail: { reason: TOOL_RESULT_PAUSE_REASON, message: text } },
      },
    };
  }, context);
}

export interface PauseCheck {
  (view: { messages: readonly any[] }, model: { contextWindow: number; maxTokens: number } | undefined):
    | string
    | undefined;
}

/** 压缩前补交待补交替换的钩子，由运行时注入。 */
export interface PendingRetry {
  (runtime: TaskRuntime<any, any, any, any>, context: any): Promise<boolean>;
}

// 基础任务定义来自 pi-durable；包装定义按注册表创建，钩子随各自运行时独立生效。
const generation = GenerationTask.definition;
const compaction = CompactionTask.definition;

/** 为单个运行时注册表创建带自动压缩策略与暂停判定的任务包装。 */
function createTasks(pause?: PauseCheck, pendingRetry?: PendingRetry): Map<string, AnyTask> {
  const adaptiveGeneration: typeof GenerationTask = defineTask({
    ...generation,
    phases: {
      ...generation.phases,
      async prepare(task, runtime, context) {
        const { model } = await runtime.agent(context);
        return generation.phases.prepare(task, withPolicy(runtime, model), context);
      },
      // 同步或延迟响应都可能报告溢出，沿用本次请求固定的模型。
      async request(task, runtime, context) {
        const ref = task.state.checkpoint.model;
        if (pause) {
          try {
            // 此时阈值压缩已完成，按最新有效上下文重算。
            const view = await runtime.context(runtime.conversationId, context);
            const model = runtime.models.getModel(ref.provider, ref.modelId);
            const reason = pause(view, model as any);
            if (reason) {
              await failPaused(runtime, reason, context);
              return;
            }
          } catch (error) {
            if (context.abortSignal?.aborted) throw error;
            runtime.report(error);
          }
        }
        return generation.phases.request(task, withPolicy(runtime, ref), context);
      },
      poll(task, runtime, context) {
        return generation.phases.poll(task, withPolicy(runtime, task.state.checkpoint.model), context);
      },
    },
  });

  const adaptiveCompaction: typeof CompactionTask = defineTask({
    ...compaction,
    phases: {
      ...compaction.phases,
      async select(task, runtime, context) {
        // 提交失败的上下文替换在压缩前先补交：摘要选择与摘要模型都按实际发出的内容展开。
        if (pendingRetry) {
          try {
            await pendingRetry(runtime, context);
          } catch (error) {
            if (context.abortSignal?.aborted) throw error;
            runtime.report(error);
          }
        }
        const { model } = await runtime.agent(context);
        return compaction.phases.select(task, withPolicy(runtime, model), context);
      },
    },
  });

  // 调度器通过任务对象的引用判断定义是否被替换，同一注册表的每次快照必须复用同一对象。
  return new Map<string, AnyTask>([
    [generation.name, adaptiveGeneration],
    [compaction.name, adaptiveCompaction],
  ]);
}

export function withAutomaticCompaction(
  registry: RegistryReader,
  pause?: PauseCheck,
  pendingRetry?: PendingRetry,
): RegistryReader {
  const replacements = createTasks(pause, pendingRetry);
  return {
    subscribe: (listener) => registry.subscribe(listener),
    snapshot() {
      const snapshot = registry.snapshot();
      return {
        installed: () => snapshot.installed(),
        extension: (name) => snapshot.extension(name),
        tools: () => snapshot.tools(),
        sections: () => snapshot.sections(),
        task: (name) => replacements.get(name) ?? snapshot.task(name),
        tasks: () => snapshot.tasks().map((task) => replacements.get(task.definition.name) ?? task),
      };
    },
  };
}
