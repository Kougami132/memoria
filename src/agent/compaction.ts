import {
  CompactionTask,
  DEFAULT_COMPACTION_POLICY,
  GenerationTask,
  defineTask,
  type AnyTask,
  type ModelRef,
  type RegistryReader,
  type TaskRuntime,
} from "@earendil-works/pi-durable";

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
  const { contextWindow, maxTokens } = model;
  const reserve = Math.ceil(contextWindow * 0.15);
  const reserveTokens = Math.max(reserve, Math.min(maxTokens, Math.floor(contextWindow * 0.25)));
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

// 调度器通过任务对象的引用判断定义是否被替换，所有快照必须复用同一对象。
const generation = GenerationTask.definition;
const adaptiveGeneration: typeof GenerationTask = defineTask({
  ...generation,
  phases: {
    ...generation.phases,
    async prepare(task, runtime, context) {
      const { model } = await runtime.agent(context);
      return generation.phases.prepare(task, withPolicy(runtime, model), context);
    },
    // 同步或延迟响应都可能报告溢出，沿用本次请求固定的模型。
    request(task, runtime, context) {
      return generation.phases.request(task, withPolicy(runtime, task.state.checkpoint.model), context);
    },
    poll(task, runtime, context) {
      return generation.phases.poll(task, withPolicy(runtime, task.state.checkpoint.model), context);
    },
  },
});

const compaction = CompactionTask.definition;
const adaptiveCompaction: typeof CompactionTask = defineTask({
  ...compaction,
  phases: {
    ...compaction.phases,
    async select(task, runtime, context) {
      const { model } = await runtime.agent(context);
      return compaction.phases.select(task, withPolicy(runtime, model), context);
    },
  },
});

const replacements = new Map<string, AnyTask>([
  [generation.name, adaptiveGeneration],
  [compaction.name, adaptiveCompaction],
]);

export function withAutomaticCompaction(registry: RegistryReader): RegistryReader {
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
