import {
  createModels,
  InMemoryModelsStore,
  type AnyModel,
  type Model,
  type ModelsStore,
  type MutableModels,
  type Provider,
} from "@earendil-works/pi-ai";
import { antLingProvider } from "@earendil-works/pi-ai/providers/ant-ling";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { cerebrasProvider } from "@earendil-works/pi-ai/providers/cerebras";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { fireworksProvider } from "@earendil-works/pi-ai/providers/fireworks";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { githubCopilotProvider } from "@earendil-works/pi-ai/providers/github-copilot";
import { groqProvider } from "@earendil-works/pi-ai/providers/groq";
import { kimiCodingProvider } from "@earendil-works/pi-ai/providers/kimi-coding";
import { minimaxProvider } from "@earendil-works/pi-ai/providers/minimax";
import { moonshotaiProvider } from "@earendil-works/pi-ai/providers/moonshotai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { qwenTokenPlanProvider } from "@earendil-works/pi-ai/providers/qwen-token-plan";
import { togetherProvider } from "@earendil-works/pi-ai/providers/together";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import { xiaomiProvider } from "@earendil-works/pi-ai/providers/xiaomi";
import { zaiProvider } from "@earendil-works/pi-ai/providers/zai";
import type { PortableCredentialStore } from "../platform/credentials";
import {
  acceptsSignaturePlaceholder,
  isGoogleApi,
  withFunctionCallSignatures,
} from "./googleSignatures";
import type { ProviderId } from "../core/types";
import { nativeFetch } from "../platform/nativeHttp";
import { mergeCatalogOverlay } from "./catalogOverlay";
import {
  applyCustomEndpointModelOverride,
  createOpenAICompatibleProvider,
  customEndpointModel,
  type CustomEndpoint,
} from "./customEndpoints";
import { createCustomModel, mergeCustomModels, sanitizeModelId } from "./customModels";
import {
  portableCodexOAuth,
  portableGitHubCopilotOAuth,
  portableKimiOAuth,
  createPortableOpenRouterOAuth,
  portableXaiOAuth,
  refreshPortableCodexModels,
} from "./portableOAuth";
import { withRemoteCatalog, type RemoteCatalog } from "./remoteCatalog";
import { ChatGPTAccount, refreshChatGPTModels } from "./chatgptOAuth";
import { createChatGPTProvider } from "./chatgptProvider";

export type ProviderDescriptor = {
  id: ProviderId;
  name: string;
  hint: string;
  keyPlaceholder?: string;
  keyUrl?: string;
  apiKey: boolean;
  subscriptionLabel?: string;
};

export const PROVIDERS: readonly ProviderDescriptor[] = [
  {
    id: "openrouter",
    name: "OpenRouter",
    hint: "API key or OpenRouter account",
    keyPlaceholder: "sk-or-v1-…",
    keyUrl: "https://openrouter.ai/keys",
    apiKey: true,
    subscriptionLabel: "Sign in with OpenRouter",
  },
  {
    id: "openai",
    name: "OpenAI",
    hint: "Direct API key",
    keyPlaceholder: "sk-proj-…",
    keyUrl: "https://platform.openai.com/api-keys",
    apiKey: true,
  },
  {
    id: "openai-codex",
    name: "Codex",
    hint: "ChatGPT subscription",
    apiKey: false,
    subscriptionLabel: "Sign in with ChatGPT",
  },
  {
    id: "chatgpt",
    name: "ChatGPT",
    hint: "Use your ChatGPT plan",
    apiKey: false,
    subscriptionLabel: "Continue with ChatGPT",
  },
  {
    id: "anthropic",
    name: "Anthropic",
    hint: "Direct API key",
    keyPlaceholder: "sk-ant-…",
    keyUrl: "https://console.anthropic.com/settings/keys",
    apiKey: true,
    // Claude Pro / Max sign-in disabled per Anthropic policy.
    // subscriptionLabel: "Connect Claude Pro / Max",
  },
  {
    id: "github-copilot",
    name: "GitHub Copilot",
    hint: "Copilot subscription",
    apiKey: false,
    subscriptionLabel: "Sign in with GitHub Copilot",
  },
  {
    id: "google",
    name: "Google Gemini",
    hint: "Google AI Studio key",
    keyPlaceholder: "AIza…",
    keyUrl: "https://aistudio.google.com/apikey",
    apiKey: true,
  },
  {
    id: "xai",
    name: "xAI",
    hint: "API key or Grok subscription",
    keyPlaceholder: "xai-…",
    keyUrl: "https://console.x.ai",
    apiKey: true,
    subscriptionLabel: "Sign in with Grok",
  },
  {
    id: "groq",
    name: "Groq",
    hint: "Low-latency inference",
    keyPlaceholder: "gsk_…",
    keyUrl: "https://console.groq.com/keys",
    apiKey: true,
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    hint: "Direct API key",
    keyPlaceholder: "sk-…",
    keyUrl: "https://platform.deepseek.com/api_keys",
    apiKey: true,
  },
  {
    id: "cerebras",
    name: "Cerebras",
    hint: "Fast inference",
    keyPlaceholder: "csk-…",
    keyUrl: "https://cloud.cerebras.ai",
    apiKey: true,
  },
  {
    id: "fireworks",
    name: "Fireworks",
    hint: "Open models at speed",
    keyPlaceholder: "fw_…",
    keyUrl: "https://fireworks.ai/account/api-keys",
    apiKey: true,
  },
  {
    id: "together",
    name: "Together",
    hint: "Open-model inference",
    keyPlaceholder: "…",
    keyUrl: "https://api.together.xyz/settings/api-keys",
    apiKey: true,
  },
  {
    id: "moonshotai",
    name: "Moonshot / Kimi",
    hint: "Kimi API key",
    keyPlaceholder: "sk-…",
    keyUrl: "https://platform.moonshot.ai",
    apiKey: true,
  },
  {
    id: "minimax",
    name: "MiniMax",
    hint: "Direct API key",
    keyPlaceholder: "…",
    keyUrl: "https://www.minimax.io",
    apiKey: true,
  },
  {
    id: "zai",
    name: "Z.AI",
    hint: "GLM coding models",
    keyPlaceholder: "…",
    keyUrl: "https://z.ai",
    apiKey: true,
  },
  {
    id: "kimi-coding",
    name: "Kimi Code",
    hint: "API key or Kimi Code subscription",
    keyPlaceholder: "sk-…",
    keyUrl: "https://www.kimi.com",
    apiKey: true,
    subscriptionLabel: "Sign in with Kimi Code",
  },
  {
    id: "qwen-token-plan",
    name: "Qwen Token Plan",
    hint: "Alibaba token plan",
    keyPlaceholder: "sk-…",
    keyUrl: "https://www.alibabacloud.com",
    apiKey: true,
  },
  {
    id: "ant-ling",
    name: "Ant Ling",
    hint: "Direct API key",
    keyPlaceholder: "…",
    keyUrl: "https://www.ant-ling.com",
    apiKey: true,
  },
  {
    id: "xiaomi",
    name: "Xiaomi",
    hint: "MiMo API key",
    keyPlaceholder: "…",
    keyUrl: "https://platform.xiaomimimo.com",
    apiKey: true,
  },
] as const;

export function providerDescriptors(
  customEndpoints: readonly CustomEndpoint[] = [],
): ProviderDescriptor[] {
  return [
    ...PROVIDERS,
    ...customEndpoints.map((endpoint): ProviderDescriptor => ({
      id: endpoint.id,
      name: endpoint.name,
      hint: endpoint.baseUrl,
      keyPlaceholder: "Optional if authentication is not required",
      apiKey: true,
    })),
  ];
}

export class ProviderRegistry {
  readonly models: MutableModels;
  readonly chatgptAccount: ChatGPTAccount;
  #credentials: PortableCredentialStore;
  #customModels: () => Record<string, string[]>;
  #customEndpoints: () => CustomEndpoint[];
  #registeredCustom = new Set<string>();
  #overrides = new Map<string, Model<any>>();
  #catalogs = new Map<string, RemoteCatalog>();
  #availableModelIds = new Map<string, ReadonlySet<string>>();
  #harnessModels?: MutableModels;

  constructor(
    credentials: PortableCredentialStore,
    customModels: () => Record<string, string[]> = () => ({}),
    catalogStore: ModelsStore = new InMemoryModelsStore(),
    customEndpoints: () => CustomEndpoint[] = () => [],
  ) {
    this.#credentials = credentials;
    this.chatgptAccount = new ChatGPTAccount(credentials);
    this.#customModels = customModels;
    this.#customEndpoints = customEndpoints;
    const models = createModels({
      credentials,
      modelsStore: catalogStore,
      authContext: {
        env: async () => undefined,
        fileExists: async () => false,
      },
    });
    for (const provider of portableProviders(credentials, this.chatgptAccount)) {
      if (provider.id === "chatgpt") {
        models.setProvider(provider);
        continue;
      }
      const catalog = withRemoteCatalog(provider, catalogStore);
      this.#catalogs.set(provider.id, catalog);
      models.setProvider(catalog.provider);
    }
    this.models = withNativeFetch(models);
    this.syncCustomEndpoints();
  }

  /**
   * `models` for Pi's harness, which resolves a conversation's stored model reference on
   * every request. It goes through `resolveModel`, so custom model ids, custom endpoints,
   * and refreshed model metadata resolve like they do in the model picker.
   */
  get harnessModels(): MutableModels {
    this.#harnessModels ??= new Proxy(this.models, {
      get: (target, property) => {
        if (property === "getModel")
          return (providerId: string, modelId: string) => {
            try {
              return this.resolveModel(providerId, modelId);
            } catch {
              return undefined;
            }
          };
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return this.#harnessModels;
  }

  descriptors(): ProviderDescriptor[] {
    return providerDescriptors(this.#customEndpoints());
  }

  syncCustomEndpoints(): void {
    const endpoints = this.#customEndpoints();
    const nextIds = new Set(endpoints.map((endpoint) => endpoint.id));
    for (const id of this.#registeredCustom) {
      if (nextIds.has(id)) continue;
      this.models.deleteProvider(id);
      this.#registeredCustom.delete(id);
      this.#availableModelIds.delete(id);
    }
    for (const endpoint of endpoints) {
      this.models.setProvider(createOpenAICompatibleProvider(endpoint));
      this.#registeredCustom.add(endpoint.id);
    }
  }

  customEndpoint(providerId: ProviderId): CustomEndpoint | undefined {
    return this.#customEndpoints().find((endpoint) => endpoint.id === providerId);
  }

  register(provider: Provider): () => void {
    this.models.setProvider(provider);
    return () => this.models.deleteProvider(provider.id);
  }

  getModels(providerId: ProviderId): Model<any>[] {
    let catalog = mergeCatalogOverlay(
      providerId,
      [...this.models.getModels(providerId)].filter((model) => model.input.includes("text")),
    );
    const available = this.#availableModelIds.get(providerId);
    if ((providerId === "openai-codex" || providerId === "chatgpt") && available?.size) {
      const known = new Map(catalog.map((model) => [model.id, model]));
      catalog = [...available].map((id) => known.get(id) ?? createCustomModel(providerId, id));
    }
    const endpoint = this.customEndpoint(providerId);
    const customIds = this.#customModels()[providerId] ?? [];
    let models: Model<any>[];
    if (endpoint) {
      // Manual ids get endpoint defaults, never another model's per-model settings.
      const template = { ...endpoint, modelOverrides: undefined };
      const seen = new Set(catalog.map((model) => model.id));
      const extras: Model<any>[] = [];
      for (const id of customIds) {
        const safe = sanitizeModelId(id);
        if (!safe || seen.has(safe)) continue;
        seen.add(safe);
        extras.push(customEndpointModel(template, safe));
      }
      models = [...extras, ...catalog].map((model) =>
        applyCustomEndpointModelOverride(endpoint, model as Model<"openai-completions">),
      );
    } else {
      models = mergeCustomModels(catalog, providerId, customIds).map(
        (model) => this.#overrides.get(`${providerId}:${model.id}`) ?? model,
      );
    }
    return models
      .filter((model) => !available || available.has(model.id))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  /** Cache pi's credential-specific model policy for the synchronous mobile picker. */
  async refreshModelAvailability(providerId: ProviderId, force = false): Promise<Model<any>[]> {
    let credential = await this.#credentials.read(providerId);
    if (providerId === "chatgpt") {
      if (credential?.type !== "oauth") {
        this.#availableModelIds.set(providerId, new Set());
        return [];
      }
      if (
        force ||
        !Array.isArray(credential.availableModels) ||
        typeof credential.availableModelsFetchedAt !== "number" ||
        Date.now() - credential.availableModelsFetchedAt > 60 * 60_000
      ) {
        try {
          await this.models.getAuth(providerId);
          credential = await this.#credentials.modify(providerId, async (current) => {
            if (current?.type !== "oauth") return undefined;
            return refreshChatGPTModels(current);
          });
        } catch (error) {
          credential = await this.#credentials.read(providerId);
          if (credential?.type !== "oauth" || !Array.isArray(credential.availableModels))
            throw error;
        }
      }
      const available =
        credential?.type === "oauth" && Array.isArray(credential.availableModels)
          ? (credential.availableModels as { id: string; name: string }[])
          : [];
      this.#availableModelIds.set(providerId, new Set(available.map((model) => model.id)));
      for (const entry of available) {
        const known = this.models.getModel(providerId, entry.id);
        this.#overrides.set(`${providerId}:${entry.id}`, {
          ...(known ?? createCustomModel(providerId, entry.id)),
          name: entry.name,
        });
      }
      return this.getModels(providerId);
    }
    if (
      providerId === "openai-codex" &&
      credential?.type === "oauth" &&
      (force ||
        !Array.isArray(credential.availableModelIds) ||
        !credential.availableModelIds.length ||
        typeof credential.availableModelsFetchedAt !== "number" ||
        Date.now() - credential.availableModelsFetchedAt > 60 * 60 * 1000)
    ) {
      try {
        credential = await this.#credentials.modify(providerId, async (current) =>
          current?.type === "oauth" ? refreshPortableCodexModels(current) : undefined,
        );
      } catch (error) {
        console.warn("Codex account model availability could not be refreshed", error);
      }
    }
    if (providerId === "openai-codex") {
      // Discovery is not an entitlement check. Empty/unavailable metadata must
      // not erase Pi's built-in catalog or a user's existing connection.
      const ids =
        credential?.type === "oauth" && Array.isArray(credential.availableModelIds)
          ? credential.availableModelIds.filter(
              (id): id is string => typeof id === "string" && sanitizeModelId(id) === id,
            )
          : [];
      if (ids.length) this.#availableModelIds.set(providerId, new Set(ids));
      else this.#availableModelIds.delete(providerId);
      return this.getModels(providerId);
    }
    const provider = this.models.getProvider(providerId);
    if (credential?.type !== "oauth" || !provider?.filterModels) {
      this.#availableModelIds.delete(providerId);
      return this.getModels(providerId);
    }
    const available = await this.models.getAvailable(providerId);
    this.#availableModelIds.set(providerId, new Set(available.map((model) => model.id)));
    return this.getModels(providerId);
  }

  resolveModel(providerId: ProviderId, modelId: string): Model<any> {
    const id = sanitizeModelId(modelId);
    const override = id ? this.#overrides.get(`${providerId}:${id}`) : undefined;
    const available = this.#availableModelIds.get(providerId);
    if (override && (!available || available.has(override.id))) return override;
    const listed = id ? this.getModels(providerId).find((model) => model.id === id) : undefined;
    if (listed) return listed;
    if (available) {
      const fallback = this.getModels(providerId)[0];
      if (!fallback) throw new Error(`No models are available for this ${providerId} account.`);
      return fallback;
    }
    const catalog = this.models.getModel(providerId, modelId);
    if (catalog) return catalog;
    if (id) {
      const endpoint = this.customEndpoint(providerId);
      if (endpoint) return customEndpointModel(endpoint, id);
      return createCustomModel(providerId, id, this.models.getModels(providerId)[0]);
    }
    const fallback = this.getModels(providerId)[0];
    if (!fallback) throw new Error(`No models are available for ${providerId}.`);
    return fallback;
  }

  /**
   * Resolve a model a user configured explicitly, never falling back to another model.
   * Unknown providers and models excluded by the account's availability list are errors.
   */
  resolveModelStrict(providerId: ProviderId, modelId: string): Model<any> {
    const id = sanitizeModelId(modelId);
    if (!id) throw new Error(`The model id "${modelId}" for ${providerId} is not valid.`);
    if (!this.models.getProvider(providerId))
      throw new Error(`The provider "${providerId}" is not available for subagents.`);
    const available = this.#availableModelIds.get(providerId);
    if (available && !available.has(id))
      throw new Error(
        `The model "${providerId}/${id}" is not available for this ${providerId} account.`,
      );
    let model: Model<any>;
    try {
      model = this.resolveModel(providerId, id);
    } catch (error) {
      throw new Error(
        `The model "${providerId}/${id}" is not available for subagents: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (model.provider !== providerId || model.id !== id)
      throw new Error(`The model "${providerId}/${id}" is not available for subagents.`);
    return model;
  }

  async restoreCatalogs(): Promise<void> {
    await Promise.all([...this.#catalogs.values()].map((catalog) => catalog.restore()));
  }

  async refreshCatalog(providerId: ProviderId, force = false): Promise<void> {
    await this.#catalogs.get(providerId)?.refresh(force);
  }

  async refreshModel(providerId: ProviderId, modelId: string, force = false): Promise<Model<any>> {
    try {
      await this.refreshCatalog(providerId, force);
    } catch (error) {
      console.warn(`${providerId} model catalog could not be refreshed`, error);
    }
    const model = this.resolveModel(providerId, modelId);
    const metadataKnown = (model as Model<any> & { inputModalitiesKnown?: boolean })
      .inputModalitiesKnown;
    if (providerId !== "openrouter" || metadataKnown !== false) return model;
    const auth = await this.models.getAuth(providerId);
    const headers = auth?.auth.apiKey ? { Authorization: `Bearer ${auth.auth.apiKey}` } : undefined;
    const path = model.id.split("/").map(encodeURIComponent).join("/");
    const response = await nativeFetch(`https://openrouter.ai/api/v1/model/${path}`, { headers });
    if (!response.ok)
      throw new Error(`OpenRouter model metadata returned HTTP ${response.status}.`);
    const data = (
      (await response.json()) as {
        data?: {
          name?: unknown;
          context_length?: unknown;
          architecture?: { input_modalities?: unknown };
        };
      }
    ).data;
    const inputs = data?.architecture?.input_modalities;
    if (!Array.isArray(inputs)) return model;
    const refreshed = {
      ...model,
      name: typeof data?.name === "string" ? data.name : model.name,
      contextWindow:
        typeof data?.context_length === "number" && data.context_length > 0
          ? data.context_length
          : model.contextWindow,
      input: inputs.includes("image") ? ["text", "image"] : ["text"],
      inputModalitiesKnown: true,
    } as unknown as Model<any>;
    this.#overrides.set(`${providerId}:${model.id}`, refreshed);
    return refreshed;
  }
}

function portableProviders(
  credentials: PortableCredentialStore,
  accounts: ChatGPTAccount,
): Provider[] {
  const openrouter = openrouterProvider();
  const anthropic = anthropicProvider();
  const githubCopilot = githubCopilotProvider();
  const xai = xaiProvider();
  const codex = openaiCodexProvider();
  const kimi = kimiCodingProvider();
  return [
    {
      ...openrouter,
      auth: { ...openrouter.auth, oauth: createPortableOpenRouterOAuth(credentials) },
    },
    openaiProvider(),
    createChatGPTProvider(accounts),
    { ...codex, auth: { ...codex.auth, oauth: portableCodexOAuth } },
    // Drop pi's built-in Claude Pro / Max OAuth too; Anthropic policy disallows it here.
    { ...anthropic, auth: { ...anthropic.auth, oauth: undefined } },
    { ...githubCopilot, auth: { ...githubCopilot.auth, oauth: portableGitHubCopilotOAuth } },
    googleProvider(),
    { ...xai, auth: { ...xai.auth, oauth: portableXaiOAuth } },
    groqProvider(),
    deepseekProvider(),
    cerebrasProvider(),
    fireworksProvider(),
    togetherProvider(),
    moonshotaiProvider(),
    minimaxProvider(),
    zaiProvider(),
    { ...kimi, auth: { ...kimi.auth, oauth: portableKimiOAuth } },
    qwenTokenPlanProvider(),
    antLingProvider(),
    xiaomiProvider(),
  ];
}

function withNativeFetch(models: MutableModels): MutableModels {
  const stream = models.stream.bind(models);
  const streamSimple = models.streamSimple.bind(models);
  const streamDeferred = models.streamDeferred.bind(models);
  const cancelDeferred = models.cancelDeferred.bind(models);
  const generateImages = models.generateImages.bind(models);
  const classify = models.classify.bind(models);
  // complete(), completeSimple(), and fetchDeferred() delegate to these streams.
  models.stream = (model, context, options) =>
    stream(model, context, Object.assign({}, options, requestOptions(model, options)));
  models.streamSimple = (model, context, options) =>
    streamSimple(model, context, { ...options, ...requestOptions(model, options) });
  models.streamDeferred = (model, handle, options) =>
    streamDeferred(model, handle, { ...options, ...requestOptions(model, options) });
  models.cancelDeferred = (model, handle, options) =>
    cancelDeferred(model, handle, { ...options, fetch: providerFetch(model, options?.fetch) });
  models.generateImages = (model, context, options) =>
    generateImages(model, context, { ...options, fetch: providerFetch(model, options?.fetch) });
  models.classify = (model, context, options) =>
    classify(model, context, { ...options, fetch: providerFetch(model, options?.fetch) });
  return models;
}

type PayloadHook = (payload: unknown, model: Model<any>) => unknown;

function requestOptions(
  model: AnyModel,
  options?: { fetch?: typeof fetch; onPayload?: PayloadHook },
): { fetch: typeof fetch; onPayload?: PayloadHook } {
  const fetch = providerFetch(model, options?.fetch);
  if (!acceptsSignaturePlaceholder(model)) return { fetch };
  const onPayload = options?.onPayload;
  return {
    fetch,
    onPayload: async (payload, model) =>
      withFunctionCallSignatures((await onPayload?.(payload, model)) ?? payload),
  };
}

function providerFetch(model: AnyModel, requestFetch?: typeof fetch): typeof fetch {
  // Google rejects custom fetch, so it must use WebView networking, including on Android.
  return isGoogleApi(model) ? globalThis.fetch : (requestFetch ?? nativeFetch);
}
