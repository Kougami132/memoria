import { defineDoc } from "@earendil-works/pi-durable";
import type { ConversationScope, HostChannelKey, SessionDynamicGrant } from "../../shared/types.ts";

export type MemoriaScopeDocState = {
  kbIds: string[];
  hostIds: string[];
  /** 会话动态授权列表（基于动作签名的同类操作免重复审批）。 */
  hostDynamicGrants: SessionDynamicGrant[];
  /** 根会话 id：子会话通过它把审批冒泡到根父会话。 */
  rootConversationId?: string;
  /** 当前接入通道，用于主机审计来源标识。 */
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
    hostDynamicGrants: [],
    webSearch: false,
    subagentEnabled: true,
  }),
});

export type { ConversationScope };
