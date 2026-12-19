import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { expect, test } from "vitest";
import { PortableCredentialStore } from "../src/platform/credentials";
import { ProviderRegistry } from "../src/providers/providerRegistry";
import { createSubagentTool } from "../src/session/subagents";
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
