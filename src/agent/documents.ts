import { defineDoc } from "@earendil-works/pi-durable";
import type { ConversationScope, HostChannelKey, HostSecurityProfile } from "../../shared/types.ts";

/** JSON 友好的动态授权载荷（与 `SessionDynamicGrant` 结构一致，供文档持久化）。 */
export type MemoriaScopeGrant = {
  id: string;
  hostId: string;
  signature: string;
  createdAt: number;
};

export type MemoriaScopeDocState = {
  kbIds: string[];
  hostIds: string[];
  /** @deprecated 历史字段，读取时应归一化到 hostSecurityProfiles。 */
  hostSecurityModes: Record<string, "read_only" | "ask_confirmation" | "unrestricted">;
  /** 会话级安全画像收紧（不得突破主机画像上限）。 */
  hostSecurityProfiles: Record<string, HostSecurityProfile>;
  /** 会话动态授权列表（基于动作签名的同类操作免重复审批）。 */
  hostDynamicGrants: MemoriaScopeGrant[];
  /** 根会话 id：子会话通过它把审批冒泡到根父会话。 */
  rootConversationId?: string;
  /** 当前接入通道，用于主机 allowed_channels 过滤。 */
  channel?: HostChannelKey;
  webSearch: boolean;
  subagentEnabled: boolean;
};

export const MemoriaScopeDoc = defineDoc({
  kind: "memoria.scope",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: (): MemoriaScopeDocState => ({
    kbIds: [],
    hostIds: [],
    hostSecurityModes: {},
    hostSecurityProfiles: {},
    hostDynamicGrants: [],
    webSearch: false,
    subagentEnabled: true,
  }),
});

export type { ConversationScope };
