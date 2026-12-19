import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { expect, test } from "vitest";
import { PortableCredentialStore } from "../src/platform/credentials";
import { finalizeCustomEndpoint } from "../src/providers/customEndpoints";
import { ProviderRegistry } from "../src/providers/providerRegistry";
import {
  createSubagentTool,
  type SubagentModelResolution,
  type SubagentProfile,
} from "../src/session/subagents";
import { resolveSubagentModel } from "../src/session/subagentModels";
import { runTool } from "./toolHarness";

test("subagent model resolution keeps inheritance and clamps its thinking level", async () => {
  const credentials = new PortableCredentialStore(null);
  const registry = new ProviderRegistry(credentials);
  const faux = fauxProvider({ models: [{ id: "reasoner", reasoning: true }] });
  registry.register(faux.provider);

  expect(
    await resolveSubagentModel(undefined, { thinkingLevel: "medium" }, registry),
  ).toBeUndefined();
  expect(
    await resolveSubagentModel(
      { providerId: faux.provider.id, modelId: "reasoner", thinkingLevel: "low" },
      { thinkingLevel: "medium" },
      registry,
    ),
  ).toEqual({
    providerId: faux.provider.id,
    modelId: "reasoner",
    thinkingLevel: "low",
    supportsTools: true,
  });
  expect(
    await resolveSubagentModel(
      { providerId: faux.provider.id, modelId: "reasoner" },
      { thinkingLevel: "high" },
      registry,
    ),
  ).toEqual({
    providerId: faux.provider.id,
    modelId: "reasoner",
    thinkingLevel: "high",
    supportsTools: true,
  });
});

test("subagent model resolution rejects unavailable providers and account models", async () => {
  const registry = new ProviderRegistry(new PortableCredentialStore(null));
  await expect(
    resolveSubagentModel(
      { providerId: "missing-provider", modelId: "model" },
      { thinkingLevel: "medium" },
      registry,
    ),
  ).rejects.toThrow(/provider "missing-provider" is not available/);
  await expect(
    resolveSubagentModel(
      { providerId: "openrouter", modelId: "bad id" },
      { thinkingLevel: "medium" },
      registry,
    ),
  ).rejects.toThrow(/not valid/);
  await expect(
    resolveSubagentModel(
      { providerId: "chatgpt", modelId: "gpt-5.4" },
      { thinkingLevel: "medium" },
      registry,
    ),
  ).rejects.toThrow(/not available for this chatgpt account/);
});

test("a replayed subagent call reuses its child without applying new model settings", async () => {
  let resolved = 0;
  let configured = 0;
  const tool = createSubagentTool(
    () => [],
    () => {
      resolved += 1;
      throw new Error("must not resolve a model for an existing child");
    },
  );
  const tx = {
    doc: async () => ({ model: { provider: "saved", modelId: "original" }, thinkingLevel: "high" }),
    scanConversations: async () => ({ items: [{ id: 42 }] }),
    createConversation: async () => {
      throw new Error("must reuse the existing child");
    },
    configure: async () => {
      configured += 1;
    },
  };
  const output = await runTool(
    tool,
    { task: "Continue the same task.", agent: "explore" },
    {
      api: {
        readSignal: async () => undefined,
        commit: async (callback: (transaction: typeof tx) => Promise<number>) => callback(tx),
        conversation: async () => ({ submit: async () => undefined }),
      } as never,
    },
  );
  expect(resolved).toBe(0);
  expect(configured).toBe(0);
  expect(output.isError).toBeUndefined();
  expect(output.details).toEqual({
    conversationId: 42,
    providerId: "saved",
    modelId: "original",
    thinkingLevel: "high",
    agent: "explore",
    task: "Continue the same task.",
  });
});

test("subagent model resolution runs outside commits and a failed refresh creates no child", async () => {
  let insideCommit = false;
  let created = 0;
  const tx = {
    scanConversations: async () => ({ items: [] }),
    createConversation: async () => {
      created += 1;
      return { id: 42 };
    },
  };
  const tool = createSubagentTool(
    () => [],
    async () => {
      expect(insideCommit).toBe(false);
      await Promise.resolve();
      throw new Error("model settings could not be refreshed");
    },
  );
  const commit = async (callback: (transaction: typeof tx) => Promise<number>) => {
    insideCommit = true;
    try {
      return await callback(tx);
    } finally {
      insideCommit = false;
    }
  };
  await expect(
    runTool(
      tool,
      { task: "Do the task.", agent: "general" },
      {
        api: {
          readSignal: async () => undefined,
          commit,
          conversation: async () => ({ submit: async () => undefined }),
        } as never,
      },
    ),
  ).rejects.toThrow("model settings could not be refreshed");
  expect(created).toBe(0);
});

test("a child created during model resolution is reused on the second lookup", async () => {
  let insideCommit = false;
  let scans = 0;
  let created = 0;
  let configured = 0;
  const tx = {
    scanConversations: async () => {
      scans += 1;
      return { items: scans === 1 ? [] : [{ id: 73 }] };
    },
    doc: async () => ({
      model: { provider: "stored-provider", modelId: "stored-model" },
      thinkingLevel: "high",
    }),
    createConversation: async () => {
      created += 1;
      return { id: 42 };
    },
    configure: async () => {
      configured += 1;
    },
  };
  const tool = createSubagentTool(
    () => [],
    async () => {
      expect(insideCommit).toBe(false);
      await Promise.resolve();
      return {
        providerId: "refreshed-provider",
        modelId: "refreshed-model",
        thinkingLevel: "low",
        supportsTools: false,
      };
    },
  );
  const commit = async (callback: (transaction: typeof tx) => Promise<number>) => {
    insideCommit = true;
    try {
      return await callback(tx);
    } finally {
      insideCommit = false;
    }
  };
  const output = await runTool(
    tool,
    { task: "Do the task.", agent: "general" },
    {
      api: {
        readSignal: async () => undefined,
        commit,
        conversation: async () => ({ submit: async () => undefined }),
      } as never,
    },
  );
  expect(scans).toBe(2);
  expect(created).toBe(0);
  expect(configured).toBe(0);
  expect(output.isError).toBeUndefined();
  expect(output.details).toEqual({
    conversationId: 73,
    providerId: "stored-provider",
    modelId: "stored-model",
    thinkingLevel: "high",
    agent: "general",
    task: "Do the task.",
  });
});

test("subagent model resolution reports tool-disabled overrides", async () => {
  const endpoint = finalizeCustomEndpoint(
    {
      name: "Worker",
      baseUrl: "https://worker.example/v1",
      models: "no-tools-model",
      modelOverrides: {
        "no-tools-model": { toolCalling: "disabled" },
        "tools-model": { toolCalling: "enabled" },
      },
    },
    [],
  );
  const registry = new ProviderRegistry(
    new PortableCredentialStore(null),
    undefined,
    undefined,
    () => [endpoint],
  );
  expect(
    await resolveSubagentModel(
      { providerId: endpoint.id, modelId: "no-tools-model" },
      { thinkingLevel: "medium" },
      registry,
    ),
  ).toEqual({
    providerId: endpoint.id,
    modelId: "no-tools-model",
    thinkingLevel: "medium",
    supportsTools: false,
  });
  expect(
    await resolveSubagentModel(
      { providerId: endpoint.id, modelId: "tools-model" },
      { thinkingLevel: "medium" },
      registry,
    ),
  ).toEqual({
    providerId: endpoint.id,
    modelId: "tools-model",
    thinkingLevel: "medium",
    supportsTools: true,
  });
});

test("subagent model resolution rejects stale explicit and inherited thinking levels", async () => {
  const endpoint = finalizeCustomEndpoint(
    {
      name: "Worker",
      baseUrl: "https://worker.example/v1",
      models: "sparse-model\nsole-model",
      modelOverrides: {
        "sparse-model": { supportedThinkingLevels: ["low", "medium"] },
        "sole-model": { supportedThinkingLevels: ["high"] },
      },
    },
    [],
  );
  const registry = new ProviderRegistry(
    new PortableCredentialStore(null),
    undefined,
    undefined,
    () => [endpoint],
  );
  await expect(
    resolveSubagentModel(
      { providerId: endpoint.id, modelId: "sparse-model", thinkingLevel: "off" },
      { thinkingLevel: "medium" },
      registry,
    ),
  ).rejects.toThrow(
    "Thinking level Off is not supported by sparse-model. Choose a supported level: Low, Med.",
  );
  await expect(
    resolveSubagentModel(
      { providerId: endpoint.id, modelId: "sparse-model" },
      { thinkingLevel: "high" },
      registry,
    ),
  ).rejects.toThrow(
    "Inherited thinking level High is not supported by sparse-model. Choose a supported thinking level for this subagent model: Low, Med.",
  );
  const auto = await resolveSubagentModel(
    { providerId: endpoint.id, modelId: "sole-model", thinkingLevel: "off" },
    { thinkingLevel: "medium" },
    registry,
  );
  expect(auto).toMatchObject({
    providerId: endpoint.id,
    modelId: "sole-model",
    thinkingLevel: "high",
    supportsTools: true,
  });
  expect(auto?.thinkingNotice).toBe(
    "Thinking level Off is not supported by sole-model. High is the only supported level, so it was selected.",
  );
  await expect(
    resolveSubagentModel(
      { providerId: endpoint.id, modelId: "sole-model" },
      { thinkingLevel: "medium" },
      registry,
    ),
  ).rejects.toThrow(
    "Inherited thinking level Med is not supported by sole-model. Choose a supported thinking level for this subagent model: High.",
  );
});

test("creating a subagent applies its configured tool support and thinking notice", async () => {
  const resolutions: Record<string, SubagentModelResolution> = {
    explore: {
      providerId: "worker",
      modelId: "no-tools-model",
      thinkingLevel: "high",
      supportsTools: false,
      thinkingNotice: "Thinking level Off was replaced by High.",
    },
    general: {
      providerId: "worker",
      modelId: "tools-model",
      thinkingLevel: "medium",
      supportsTools: true,
    },
  };
  const tool = createSubagentTool(
    () => [],
    (profile: SubagentProfile) => resolutions[profile],
  );
  const states: Array<Record<string, unknown>> = [];
  let submitted = 0;
  const tx = {
    scanConversations: async () => ({ items: [] }),
    createConversation: async () => ({ id: 42 }),
    doc: async () => {
      const state: Record<string, unknown> = {};
      states.push(state);
      return state;
    },
  };
  for (const agent of ["explore", "general"] as const) {
    const output = await runTool(
      tool,
      { task: "Do the task.", agent },
      {
        api: {
          readSignal: async () => undefined,
          commit: async (callback: (transaction: typeof tx) => Promise<number>) => callback(tx),
          conversation: async () => ({
            submit: async () => {
              submitted += 1;
            },
          }),
        } as never,
      },
    );
    expect(output.isError).toBeUndefined();
    expect(output.details).toMatchObject({ agent, conversationId: 42 });
    if (agent === "explore")
      expect(output.details).toHaveProperty(
        "thinkingNotice",
        "Thinking level Off was replaced by High.",
      );
    else expect(output.details).not.toHaveProperty("thinkingNotice");
  }
  expect(states).toEqual([
    {
      model: { provider: "worker", modelId: "no-tools-model" },
      thinkingLevel: "high",
      modelTools: [],
      tools: [],
      instructions: expect.any(String),
    },
    {
      model: { provider: "worker", modelId: "tools-model" },
      thinkingLevel: "medium",
      tools: [],
      instructions: expect.any(String),
    },
  ]);
  expect(submitted).toBe(2);
});
