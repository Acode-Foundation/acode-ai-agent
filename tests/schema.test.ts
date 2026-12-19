import { DEFAULT_COMPACTION_POLICY as DEFAULT_COMPACTION_SETTINGS } from "@earendil-works/pi-durable";
import { expect, test } from "vitest";
import { isPermissionMode, parseSettings } from "../src/core/schema.ts";
import { DEFAULT_SETTINGS } from "../src/core/settings.ts";

test("settings accept permission modes and migrate unknown junk", () => {
  const settings = parseSettings({
    providerId: "openrouter",
    modelId: "x",
    permissionMode: "full-access",
    customModels: { openrouter: ["a/b"] },
  });
  expect(settings.permissionMode).toBe("full-access");
  expect(settings.customModels.openrouter).toEqual(["a/b"]);
  expect(isPermissionMode("ask")).toBe(true);
  expect(isPermissionMode("root")).toBe(false);
  expect(parseSettings({ permissionMode: "root", maxWalkFiles: 9_999 })).toMatchObject({
    permissionMode: "ask",
    maxWalkFiles: 200,
  });
});

test("compaction defaults come from Pi instead of a local copy", () => {
  expect(DEFAULT_SETTINGS.autoCompaction).toBe(DEFAULT_COMPACTION_SETTINGS.enabled);
  expect(DEFAULT_SETTINGS.compactionReserveTokens).toBe(DEFAULT_COMPACTION_SETTINGS.reserveTokens);
  expect(DEFAULT_SETTINGS.compactionKeepRecentTokens).toBe(
    DEFAULT_COMPACTION_SETTINGS.keepRecentTokens,
  );
  expect(parseSettings({}).compactionReserveTokens).toBe(DEFAULT_COMPACTION_SETTINGS.reserveTokens);
  expect(parseSettings({}).showTaskTray).toBe(true);
  expect(DEFAULT_SETTINGS.showTaskTray).toBe(true);
  expect(parseSettings({}).customEndpoints).toEqual([]);
  expect(DEFAULT_SETTINGS.customEndpoints).toEqual([]);
});

test("retired Acode selections fall back to OpenRouter without changing other settings", () => {
  expect(DEFAULT_SETTINGS.providerId).toBe("openrouter");
  expect(parseSettings({}).providerId).toBe("openrouter");
  for (const modelId of ["free", "deepseek-paid"]) {
    expect(
      parseSettings({ providerId: "acode", modelId, permissionMode: "allow-edits" }),
    ).toMatchObject({
      providerId: DEFAULT_SETTINGS.providerId,
      modelId: DEFAULT_SETTINGS.modelId,
      permissionMode: "allow-edits",
    });
  }
  expect(parseSettings({ providerId: "openai", modelId: "gpt-custom" })).toMatchObject({
    providerId: "openai",
    modelId: "gpt-custom",
  });
});

test("subagent model settings are parsed per profile without losing valid entries", () => {
  expect(parseSettings({}).subagentModels).toEqual({});
  expect(DEFAULT_SETTINGS.subagentModels).toEqual({});
  const settings = parseSettings({
    subagentModels: {
      explore: {
        providerId: "  openai  ",
        modelId: " gpt-5.4 ",
        thinkingLevel: "high",
      },
      general: { providerId: "openai", modelId: "bad id with spaces", thinkingLevel: "max" },
      other: { providerId: "openai", modelId: "gpt-5.4" },
    },
  });
  expect(settings.subagentModels).toEqual({
    explore: { providerId: "openai", modelId: "gpt-5.4", thinkingLevel: "high" },
  });
  expect(
    parseSettings({
      subagentModels: {
        general: { providerId: "custom", modelId: "my/model:latest", thinkingLevel: "turbo" },
      },
    }).subagentModels,
  ).toEqual({ general: { providerId: "custom", modelId: "my/model:latest" } });
});
