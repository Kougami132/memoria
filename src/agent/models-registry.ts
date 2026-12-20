import { lazyApi } from "@earendil-works/pi-ai/api/lazy";
import {
  createModels,
  createProvider,
  getSupportedThinkingLevels,
  type MutableModels,
  type Provider,
} from "@earendil-works/pi-ai/models";
import type { Model, ProviderStreams } from "@earendil-works/pi-ai";
import type {
  AvailableModelOption,
  ModelConfigItem,
  ModelRole,
  ProviderProtocol,
  ThinkingLevel,
} from "../../shared/types.ts";
import { DEFAULT_CHAT_SPEC, inferChatModelSpec } from "./model-specs.ts";
import type { AppDatabase } from "../db/database.ts";

const protocolPreloads = new Map<ProviderProtocol, Promise<ProviderStreams>>();

export function preloadProtocol(protocol: ProviderProtocol): Promise<ProviderStreams> {
  const cached = protocolPreloads.get(protocol);
  if (cached) return cached;
  let promise: Promise<ProviderStreams>;
  switch (protocol) {
    case "openai-responses":
      promise = import("@earendil-works/pi-ai/api/openai-responses");
      break;
    case "anthropic-messages":
      promise = import("@earendil-works/pi-ai/api/anthropic-messages");
      break;
    case "google-generative-ai":
      promise = import("@earendil-works/pi-ai/api/google-generative-ai");
      break;
    case "openai-completions":
    default:
      promise = import("@earendil-works/pi-ai/api/openai-completions");
      break;
  }
  protocolPreloads.set(protocol, promise);
  return promise;
}

function buildApiForProtocol(protocol: ProviderProtocol) {
  return lazyApi(() => preloadProtocol(protocol));
}

export class ModelsRegistryManager {
  readonly models: MutableModels;
  private readonly db: AppDatabase;
  private readonly customProviders = new Map<string, Provider>();
  private autoWarmup = false;

  constructor(db: AppDatabase, initialCustomProviders?: Provider[]) {
    this.db = db;
    this.models = createModels();
    if (initialCustomProviders) {
      for (const p of initialCustomProviders) {
        this.customProviders.set(p.id, p);
      }
    }
    this.reloadFromDb();
  }

  registerCustomProvider(provider: Provider): void {
    this.customProviders.set(provider.id, provider);
    this.models.setProvider(provider);
  }

  reloadFromDb(): void {
    this.db.syncDefaultProviderFromSettings();
    const dbProviders = this.db.listProviders(true);

    this.models.clearProviders();

    for (const [, custom] of this.customProviders) {
      this.models.setProvider(custom);
    }

    for (const p of dbProviders) {
      if (!p.enabled) continue;
      // 严格角色隔离：仅将文本生成模型注册进对话引擎。
      const chatModels = p.models.filter((m) => m.role !== "embedding");
      if (chatModels.length === 0) continue;
      const modelDefs: Model<any>[] = chatModels.map((m) => ({
        id: m.id,
        name: m.name || m.id,
        api: p.protocol,
        baseUrl: p.baseUrl,
        provider: p.id,
        reasoning: m.reasoning ?? true,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: m.contextWindow ?? DEFAULT_CHAT_SPEC.contextWindow,
        maxTokens: m.maxTokens ?? DEFAULT_CHAT_SPEC.maxTokens,
        type: "chat",
      }));

      const providerInstance = createProvider({
        id: p.id,
        name: p.name,
        baseUrl: p.baseUrl,
        auth: {
          apiKey: {
            name: `${p.name} API Key`,
            login: async () => ({ type: "api_key", key: p.apiKey || "sk-local" }),
            resolve: async () => ({
              auth: { apiKey: p.apiKey || "sk-local" },
              source: "memoria-db",
            }),
          },
        },
        models: modelDefs,
        api: buildApiForProtocol(p.protocol),
      });

      this.models.setProvider(providerInstance);
      if (this.autoWarmup) {
        void preloadProtocol(p.protocol || "openai-completions").catch(() => {});
      }
    }
  }

  /**
   * 按角色补录尚未登记的模型：`chat` 按分层推断器补齐规格，`embedding` 仅录标识。
   * 返回是否实际发生了补录。
   */
  ensureModelRegistered(
    providerId: string,
    modelId: string,
    role: ModelRole = "chat",
  ): boolean {
    if (role === "chat" && this.models.getModel(providerId, modelId)) return false;
    const target = this.db.getProvider(providerId, true);
    if (!target) return false;
    if (target.models.some((m) => m.id === modelId)) return false;
    let item: ModelConfigItem;
    if (role === "embedding") {
      item = { id: modelId, name: modelId, role: "embedding" };
    } else {
      const spec = inferChatModelSpec(modelId);
      item = {
        id: modelId,
        name: modelId,
        role: "chat",
        reasoning: spec.reasoning,
        contextWindow: spec.contextWindow,
        maxTokens: spec.maxTokens,
      };
    }
    target.models.push(item);
    this.db.upsertProvider(target);
    if (role === "chat") this.reloadFromDb();
    return true;
  }

  /** 目标模型未开启思考能力时，无论请求何档位一律钳制为关闭。 */
  clampThinkingLevelForModel(
    providerId: string,
    modelId: string,
    requested: ThinkingLevel,
  ): ThinkingLevel {
    const registered = this.models.getModel(providerId, modelId);
    if (registered) return registered.reasoning ? requested : "off";
    const target = this.db
      .getProvider(providerId, true)
      ?.models.find((m) => m.id === modelId);
    if (target && target.role !== "embedding" && target.reasoning === false) return "off";
    return requested;
  }

  listAvailableModelOptions(): AvailableModelOption[] {
    this.reloadFromDb();
    const out: AvailableModelOption[] = [];
    for (const provider of this.models.getProviders()) {
      for (const m of provider.getModels()) {
        const reasoning = Boolean(m.reasoning);
        const supported = getSupportedThinkingLevels(m) as ThinkingLevel[];
        out.push({
          provider: provider.id,
          providerName: provider.name,
          modelId: m.id,
          name: m.name || m.id,
          reasoning,
          supportedThinkingLevels: reasoning
            ? supported.length > 0
              ? supported
              : ["off", "low", "medium", "high"]
            : ["off"],
          contextWindow: m.contextWindow ?? DEFAULT_CHAT_SPEC.contextWindow,
          maxTokens: m.maxTokens ?? DEFAULT_CHAT_SPEC.maxTokens,
        });
      }
    }
    return out;
  }

  async warmup(): Promise<void> {
    this.autoWarmup = true;
    const dbProviders = this.db.listProviders(true);
    const protocols = new Set<ProviderProtocol>();
    for (const p of dbProviders) {
      if (p.enabled) {
        protocols.add(p.protocol || "openai-completions");
      }
    }
    await Promise.all([...protocols].map((protocol) => preloadProtocol(protocol)));
  }
}
