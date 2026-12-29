export interface CompactionRecord {
  entryId: number;
  createdAt: string;
  beforeTokens: number;
  afterTokens: number;
}

/** 下次模型请求的上下文占用，与会话累计计费分开。 */
export interface ContextUsage {
  usedTokens: number;
  contextWindow: number;
  estimated: boolean;
  compactionCount: number;
  lastCompactedAt: string | null;
  status: "idle" | "compacting" | "background_failed" | "blocked";
  error?: string;
  /** 详情按生效顺序返回，列表省略。 */
  history?: CompactionRecord[];
}
