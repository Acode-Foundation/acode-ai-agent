import { getSupportedThinkingLevels, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import { PortableCredentialStore } from "../src/platform/credentials.ts";
import {
  allocateProviderId,
  assertValidModelOverride,
  BUILTIN_PROVIDER_IDS,
  createOpenAICompatibleProvider,
  customEndpointModel,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  finalizeCustomEndpoint,
  isLoopbackUrl,
  isReservedProviderId,
  LOCAL_ENDPOINT_PRESETS,
  LOCAL_OPENAI_COMPAT,
  MAX_MODEL_ALIAS_LENGTH,
  MAX_TOKEN_COUNT,
  modelAllowsTools,
  modelOverrideError,
  modelsUrl,
  normalizeOpenAIBaseUrl,
  parseOpenAIModelIds,
  parseCustomModelOverrides,
  probeOpenAIModels,
  sanitizeCustomEndpoints,
  slugifyProviderId,
  upsertCustomEndpoint,
} from "../src/providers/customEndpoints.ts";
import { PROVIDERS, ProviderRegistry } from "../src/providers/providerRegistry.ts";

test("reserved ids match the built-in provider list", () => {
  expect([...BUILTIN_PROVIDER_IDS].sort()).toEqual(PROVIDERS.map((provider) => provider.id).sort());
});

test("normalizes OpenAI-compatible base URLs and rejects unsafe ones", () => {
  expect(normalizeOpenAIBaseUrl("http://192.168.1.10:11434")).toBe("http://192.168.1.10:11434/v1");
  expect(normalizeOpenAIBaseUrl("http://192.168.1.10:11434/v1/")).toBe(
    "http://192.168.1.10:11434/v1",
  );
  expect(normalizeOpenAIBaseUrl("https://proxy.example.com/openai/v1")).toBe(
    "https://proxy.example.com/openai/v1",
  );
  expect(normalizeOpenAIBaseUrl("http://host:8080/v1/chat/completions")).toBe(
    "http://host:8080/v1",
  );
  expect(normalizeOpenAIBaseUrl("https://user:pass@evil.example/v1")).toBeUndefined();
  expect(normalizeOpenAIBaseUrl("http://host/v1?x=1")).toBeUndefined();
  expect(normalizeOpenAIBaseUrl("javascript:alert(1)")).toBeUndefined();
  expect(modelsUrl("http://192.168.1.10:11434/v1")).toBe("http://192.168.1.10:11434/v1/models");
});

test("distinguishes phone loopback from LAN hosts", () => {
  expect(isLoopbackUrl("http://127.0.0.1:11434/v1")).toBe(true);
  expect(isLoopbackUrl("http://192.168.1.10:11434/v1")).toBe(false);
});

test("allocates ids without colliding with built-ins", () => {
  expect(slugifyProviderId("Ollama Local")).toBe("ollama-local");
  expect(isReservedProviderId("openai")).toBe(true);
  expect(allocateProviderId("OpenAI", [])).toBe("openai-2");
  expect(allocateProviderId("Ollama", ["ollama"])).toBe("ollama-2");
  expect(allocateProviderId("Proxy", ["proxy"], "my-proxy")).toBe("my-proxy");
});

test("parses OpenAI, Ollama, and string-list model catalogs", () => {
  expect(
    parseOpenAIModelIds({ data: [{ id: "llama3.1:8b" }, { id: "qwen2.5-coder:7b" }] }),
  ).toEqual(["llama3.1:8b", "qwen2.5-coder:7b"]);
  expect(parseOpenAIModelIds({ models: [{ name: "gpt-oss:20b" }] })).toEqual(["gpt-oss:20b"]);
  expect(parseOpenAIModelIds(["ok/model", "../secret"])).toEqual(["ok/model"]);
});

test("drops invalid persisted endpoints and keeps a safe catalog", () => {
  expect(
    sanitizeCustomEndpoints([
      { id: "openai", name: "Nope", baseUrl: "http://127.0.0.1:11434/v1", models: ["x"] },
      { name: "Ollama", baseUrl: "http://192.168.1.5:11434", models: ["llama3.1:8b", "bad id"] },
      { name: "", baseUrl: "http://192.168.1.5:11434/v1" },
    ]),
  ).toEqual([
    {
      id: "ollama",
      name: "Ollama",
      baseUrl: "http://192.168.1.5:11434/v1",
      models: ["llama3.1:8b"],
      fetchModels: true,
      vision: true,
      reasoning: true,
      localCompat: true,
    },
  ]);
});

test("finalize and upsert preserve an existing id", () => {
  const first = finalizeCustomEndpoint(
    { name: "LM Studio", baseUrl: "http://10.0.0.4:1234/v1", models: "local-model" },
    [],
  );
  expect(first.id).toBe("lm-studio");
  const updated = finalizeCustomEndpoint(
    { ...first, name: "Home GPU", models: "local-model\nother" },
    [first],
  );
  expect(updated.id).toBe("lm-studio");
  expect(updated.name).toBe("Home GPU");
  expect(updated.models).toEqual(["local-model", "other"]);
  expect(upsertCustomEndpoint([first], updated).map((endpoint) => endpoint.id)).toEqual([
    "lm-studio",
  ]);
});

test("builds a streamable openai-completions provider from the endpoint", () => {
  const endpoint = finalizeCustomEndpoint(
    {
      name: "Ollama",
      baseUrl: "http://192.168.1.10:11434/v1",
      models: "gpt-oss:20b",
      localCompat: true,
      vision: false,
      reasoning: true,
    },
    [],
  );
  const model = customEndpointModel(endpoint, "gpt-oss:20b");
  expect(model.api).toBe("openai-completions");
  expect(model.provider).toBe("ollama");
  expect(model.baseUrl).toBe("http://192.168.1.10:11434/v1");
  expect(model.compat).toEqual(LOCAL_OPENAI_COMPAT);
  expect(model.input).toEqual(["text"]);
  const provider = createOpenAICompatibleProvider(endpoint);
  expect(provider.id).toBe("ollama");
  expect(provider.getModels().map((item) => item.id)).toEqual(["gpt-oss:20b"]);
});

test("local presets use LAN IPs and llama.cpp / vLLM ports", () => {
  expect(LOCAL_ENDPOINT_PRESETS.map((preset) => preset.name)).toEqual([
    "llama.cpp",
    "vLLM",
    "LM Studio",
    "Ollama",
  ]);
  expect(LOCAL_ENDPOINT_PRESETS[0]?.baseUrl).toBe("http://192.168.1.10:8080/v1");
  expect(LOCAL_ENDPOINT_PRESETS[1]?.baseUrl).toBe("http://192.168.1.10:8000/v1");
  for (const preset of LOCAL_ENDPOINT_PRESETS) {
    expect(isLoopbackUrl(preset.baseUrl)).toBe(false);
  }
});

test("registry lists and resolves a custom llama.cpp endpoint", () => {
  const endpoint = finalizeCustomEndpoint(
    {
      name: "llama.cpp",
      baseUrl: "http://192.168.1.10:8080/v1",
      models: "qwen2.5-coder",
      vision: false,
      reasoning: false,
    },
    [],
  );
  const registry = new ProviderRegistry(
    new PortableCredentialStore(null),
    () => ({}),
    new InMemoryModelsStore(),
    () => [endpoint],
  );
  expect(registry.descriptors().find((item) => item.id === "llama-cpp")).toMatchObject({
    id: "llama-cpp",
    name: "llama.cpp",
    hint: "http://192.168.1.10:8080/v1",
  });
  const model = registry.resolveModel("llama-cpp", "qwen2.5-coder");
  expect(model.api).toBe("openai-completions");
  expect(model.baseUrl).toBe("http://192.168.1.10:8080/v1");
  expect(model.compat).toEqual(LOCAL_OPENAI_COMPAT);
  expect(registry.getModels("llama-cpp").map((item) => item.id)).toEqual(["qwen2.5-coder"]);
});

test("probeOpenAIModels reads /models with an optional bearer token", async () => {
  const requests: Array<{ url: string; auth?: string | null }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requests.push({ url: request.url, auth: request.headers.get("Authorization") });
    return Response.json({ data: [{ id: "llama3.1:8b" }, { id: "bad id" }] });
  }) as typeof fetch;
  try {
    await expect(probeOpenAIModels("http://192.168.1.10:11434", "sk-test")).resolves.toEqual([
      "llama3.1:8b",
    ]);
    expect(requests).toEqual([
      { url: "http://192.168.1.10:11434/v1/models", auth: "Bearer sk-test" },
    ]);
  } finally {
    globalThis.fetch = original;
  }
});

test("parses per-model overrides and drops invalid or legacy fields", () => {
  expect(parseCustomModelOverrides(undefined)).toEqual({});
  expect(parseCustomModelOverrides([])).toEqual({});
  expect(
    parseCustomModelOverrides({
      " valid/model ": {
        displayName: "  Local Coder  ",
        contextWindow: 200_000,
        maxTokens: 32_000,
        supportedThinkingLevels: ["high", "bogus", "low", "high"],
        vision: "disabled",
        toolCalling: "enabled",
        unknown: true,
      },
      "extremely-long": {
        displayName: "x".repeat(100),
        vision: "sometimes",
        toolCalling: 1,
      },
      "bad id": { contextWindow: 8_000 },
      "invalid-numbers": { contextWindow: 0, maxTokens: 1.5 },
      "too-large": { contextWindow: MAX_TOKEN_COUNT + 1 },
      conflicting: { contextWindow: 100_000, maxTokens: 200_000 },
      "below-default-max": { contextWindow: 8_000 },
      "off-only": { supportedThinkingLevels: ["off", "nope"] },
    }),
  ).toEqual({
    "valid/model": {
      displayName: "Local Coder",
      contextWindow: 200_000,
      supportedThinkingLevels: ["low", "high"],
      vision: "disabled",
      toolCalling: "enabled",
    },
    "extremely-long": { displayName: "x".repeat(MAX_MODEL_ALIAS_LENGTH) },
    conflicting: { contextWindow: 100_000 },
    "below-default-max": { contextWindow: 8_000 },
    "off-only": { supportedThinkingLevels: ["off"] },
  });
});

test("validates model override context windows and display names", () => {
  expect(modelOverrideError({})).toBeUndefined();
  expect(
    modelOverrideError({
      displayName: "Local Coder",
      contextWindow: 200_000,
    }),
  ).toBeUndefined();
  expect(
    modelOverrideError({
      displayName: "x".repeat(MAX_MODEL_ALIAS_LENGTH),
      contextWindow: 8_192,
    }),
  ).toBeUndefined();
  expect(modelOverrideError({ contextWindow: 8_000 })).toBeUndefined();
  expect(modelOverrideError({ contextWindow: 0 })).toBe(
    "Context window must be a positive whole number.",
  );
  expect(modelOverrideError({ contextWindow: 1.5 })).toBe(
    "Context window must be a positive whole number.",
  );
  expect(modelOverrideError({ contextWindow: MAX_TOKEN_COUNT + 1 })).toBe(
    "Context window must be a positive whole number.",
  );
  expect(modelOverrideError({ displayName: "x".repeat(MAX_MODEL_ALIAS_LENGTH + 1) })).toBe(
    `Display name must be ${MAX_MODEL_ALIAS_LENGTH} characters or fewer.`,
  );
  expect(() => assertValidModelOverride({ contextWindow: -1 })).toThrow(
    "Context window must be a positive whole number.",
  );
  expect(() =>
    assertValidModelOverride({ displayName: "ok", contextWindow: 100_000 }),
  ).not.toThrow();
});

test("sanitizes persisted model overrides and preserves legacy endpoints without them", () => {
  expect(
    sanitizeCustomEndpoints([
      {
        name: "Ollama",
        baseUrl: "http://192.168.1.5:11434",
        models: ["llama3.1:8b"],
        modelOverrides: {
          "llama3.1:8b": {
            displayName: " Llama ",
            contextWindow: 64_000,
            maxTokens: 8_000,
            supportedThinkingLevels: ["high", "low", "bad"],
            vision: "enabled",
            toolCalling: "disabled",
          },
          "bad id": { contextWindow: 8_000 },
          empty: { contextWindow: 0 },
        },
      },
      { name: "Legacy", baseUrl: "http://192.168.1.6:1234/v1", models: ["old-model"] },
    ]),
  ).toEqual([
    {
      id: "ollama",
      name: "Ollama",
      baseUrl: "http://192.168.1.5:11434/v1",
      models: ["llama3.1:8b"],
      fetchModels: true,
      vision: true,
      reasoning: true,
      localCompat: true,
      modelOverrides: {
        "llama3.1:8b": {
          displayName: "Llama",
          contextWindow: 64_000,
          supportedThinkingLevels: ["low", "high"],
          vision: "enabled",
          toolCalling: "disabled",
        },
      },
    },
    {
      id: "legacy",
      name: "Legacy",
      baseUrl: "http://192.168.1.6:1234/v1",
      models: ["old-model"],
      fetchModels: true,
      vision: true,
      reasoning: true,
      localCompat: true,
    },
  ]);
});

test("ignores legacy maxTokens overrides while preserving other fields and default output limit", () => {
  expect(
    parseCustomModelOverrides({
      "only-legacy-max": { maxTokens: 32_000 },
      "legacy-pair": { contextWindow: 8_000, maxTokens: 64_000 },
    }),
  ).toEqual({ "legacy-pair": { contextWindow: 8_000 } });
  const [endpoint] = sanitizeCustomEndpoints([
    {
      name: "Legacy Local",
      baseUrl: "http://192.168.1.10:8080/v1",
      models: "legacy-model",
      vision: false,
      reasoning: true,
      modelOverrides: {
        "legacy-model": {
          displayName: "Legacy Alias",
          contextWindow: 64_000,
          maxTokens: 32_000,
          supportedThinkingLevels: ["low", "high"],
          vision: "enabled",
          toolCalling: "disabled",
        },
      },
    },
  ]);
  expect(endpoint?.modelOverrides).toEqual({
    "legacy-model": {
      displayName: "Legacy Alias",
      contextWindow: 64_000,
      supportedThinkingLevels: ["low", "high"],
      vision: "enabled",
      toolCalling: "disabled",
    },
  });
  const model = customEndpointModel(endpoint!, "legacy-model");
  expect(model).toMatchObject({
    name: "Legacy Alias",
    contextWindow: 64_000,
    maxTokens: DEFAULT_MAX_TOKENS,
    input: ["text", "image"],
    supportsTools: false,
  });
});

test("finalize preserves model overrides unless the draft replaces or clears them", () => {
  const first = finalizeCustomEndpoint(
    {
      name: "Local",
      baseUrl: "http://192.168.1.10:8080/v1",
      models: "model-a\nmodel-b",
      fetchModels: false,
      modelOverrides: {
        "model-a": {
          displayName: "Model A",
          contextWindow: 256_000,
          supportedThinkingLevels: ["low", "high"],
          vision: "disabled",
          toolCalling: "disabled",
        },
      },
    },
    [],
  );
  expect(first.fetchModels).toBe(false);
  expect(first.modelOverrides).toEqual({
    "model-a": {
      displayName: "Model A",
      contextWindow: 256_000,
      supportedThinkingLevels: ["low", "high"],
      vision: "disabled",
      toolCalling: "disabled",
    },
  });
  const renamed = finalizeCustomEndpoint({ ...first, name: "Renamed" }, [first]);
  expect(renamed.modelOverrides).toEqual(first.modelOverrides);
  const cleared = finalizeCustomEndpoint({ ...first, modelOverrides: {} }, [first]);
  expect(cleared).not.toHaveProperty("modelOverrides");
});

test("builds custom endpoint models with exact per-model overrides and sparse thinking levels", () => {
  const endpoint = finalizeCustomEndpoint(
    {
      name: "Local",
      baseUrl: "http://192.168.1.10:8080/v1",
      models: "reasoner\nminimal\nplain",
      vision: false,
      reasoning: true,
      localCompat: true,
      modelOverrides: {
        reasoner: {
          displayName: "Reasoner Alias",
          contextWindow: 256_000,
          supportedThinkingLevels: ["low", "high", "xhigh"],
          vision: "enabled",
          toolCalling: "disabled",
        },
        minimal: {
          supportedThinkingLevels: ["off"],
        },
      },
    },
    [],
  );
  const reasoner = customEndpointModel(endpoint, "reasoner");
  expect(reasoner).toMatchObject({
    id: "reasoner",
    name: "Reasoner Alias",
    provider: "local",
    contextWindow: 256_000,
    maxTokens: DEFAULT_MAX_TOKENS,
    reasoning: true,
    input: ["text", "image"],
    inputModalitiesKnown: true,
    supportsTools: false,
    compat: { ...LOCAL_OPENAI_COMPAT, supportsReasoningEffort: true },
  });
  expect(getSupportedThinkingLevels(reasoner)).toEqual(["low", "high", "xhigh"]);
  expect(modelAllowsTools(reasoner)).toBe(false);

  const minimal = customEndpointModel(endpoint, "minimal");
  expect(minimal).toMatchObject({
    id: "minimal",
    name: "minimal",
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: DEFAULT_MAX_TOKENS,
    reasoning: false,
    input: ["text"],
    compat: LOCAL_OPENAI_COMPAT,
    supportsTools: true,
  });
  expect(minimal).not.toHaveProperty("inputModalitiesKnown");
  expect(getSupportedThinkingLevels(minimal)).toEqual(["off"]);
  expect(modelAllowsTools(minimal)).toBe(true);

  const plain = customEndpointModel(endpoint, "plain");
  expect(plain).toMatchObject({
    id: "plain",
    name: "plain",
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: DEFAULT_MAX_TOKENS,
    reasoning: true,
    input: ["text"],
    compat: LOCAL_OPENAI_COMPAT,
    supportsTools: true,
  });
  expect(getSupportedThinkingLevels(plain)).toEqual(["off", "minimal", "low", "medium", "high"]);
  expect(endpoint.modelOverrides).not.toHaveProperty("reason");
  expect(modelAllowsTools(undefined)).toBe(true);
});

test("vision and tool overrides inherit endpoint defaults unless explicitly set", () => {
  const endpoint = finalizeCustomEndpoint(
    {
      name: "Visual",
      baseUrl: "http://192.168.1.10:8080/v1",
      models: "disabled\ninherited\nenabled",
      vision: true,
      reasoning: false,
      modelOverrides: {
        disabled: { vision: "disabled", toolCalling: "disabled" },
        inherited: { vision: "inherit", toolCalling: "inherit" },
      },
    },
    [],
  );
  const disabled = customEndpointModel(endpoint, "disabled");
  expect(disabled.input).toEqual(["text"]);
  expect(disabled.inputModalitiesKnown).toBe(true);
  expect(modelAllowsTools(disabled)).toBe(false);
  const inherited = customEndpointModel(endpoint, "inherited");
  expect(inherited.input).toEqual(["text", "image"]);
  expect(inherited.inputModalitiesKnown).toBe(true);
  expect(modelAllowsTools(inherited)).toBe(true);
  const enabled = customEndpointModel(
    finalizeCustomEndpoint(
      {
        name: "Text Only",
        baseUrl: "http://192.168.1.10:8080/v2",
        models: "enabled",
        vision: false,
        modelOverrides: { enabled: { vision: "enabled" } },
      },
      [],
    ),
    "enabled",
  );
  expect(enabled.input).toEqual(["text", "image"]);
  expect(enabled.inputModalitiesKnown).toBe(true);
});

test("registry applies per-provider model overrides and lists manual ids without /models", () => {
  const endpointA = finalizeCustomEndpoint(
    {
      name: "Worker A",
      baseUrl: "https://a.example.com/v1",
      models: "model-x\nmodel-y",
      vision: false,
      modelOverrides: {
        "model-x": {
          displayName: "A X",
          contextWindow: 512_000,
          supportedThinkingLevels: ["medium", "high"],
          vision: "enabled",
          toolCalling: "disabled",
        },
      },
    },
    [],
  );
  const endpointB = finalizeCustomEndpoint(
    {
      name: "Worker B",
      baseUrl: "https://b.example.com/v1",
      models: "model-x",
      vision: false,
      modelOverrides: {
        "model-x": { displayName: "B X", contextWindow: 64_000 },
      },
    },
    [],
  );
  const registry = new ProviderRegistry(
    new PortableCredentialStore(null),
    () => ({ [endpointA.id]: ["manual-id"] }),
    new InMemoryModelsStore(),
    () => [endpointA, endpointB],
  );
  expect(registry.getModels(endpointA.id).map((model) => model.id)).toEqual([
    "model-x",
    "manual-id",
    "model-y",
  ]);
  const modelA = registry.resolveModelStrict(endpointA.id, "model-x");
  expect(modelA).toMatchObject({
    id: "model-x",
    name: "A X",
    provider: endpointA.id,
    contextWindow: 512_000,
    maxTokens: DEFAULT_MAX_TOKENS,
    input: ["text", "image"],
    inputModalitiesKnown: true,
  });
  expect(getSupportedThinkingLevels(modelA)).toEqual(["medium", "high"]);
  expect(modelAllowsTools(modelA)).toBe(false);

  const modelB = registry.resolveModelStrict(endpointB.id, "model-x");
  expect(modelB).toMatchObject({
    id: "model-x",
    name: "B X",
    provider: endpointB.id,
    contextWindow: 64_000,
    maxTokens: DEFAULT_MAX_TOKENS,
    input: ["text"],
  });
  expect(getSupportedThinkingLevels(modelB)).toEqual(["off", "minimal", "low", "medium", "high"]);
  expect(modelAllowsTools(modelB)).toBe(true);

  const manual = registry.resolveModelStrict(endpointA.id, "manual-id");
  expect(manual).toMatchObject({
    id: "manual-id",
    name: "manual-id",
    provider: endpointA.id,
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: DEFAULT_MAX_TOKENS,
    input: ["text"],
    supportsTools: true,
  });
  expect(manual).not.toHaveProperty("inputModalitiesKnown");
  expect(getSupportedThinkingLevels(manual)).toEqual(["off", "minimal", "low", "medium", "high"]);
});
