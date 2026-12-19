import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelSelection, SubagentModelConfig } from "../core/types";
import type { ProviderRegistry } from "../providers/providerRegistry";
import type { SubagentModelResolution } from "./subagents";

/**
 * Resolve the configured model for one subagent profile. Absent config means inherit the
 * parent conversation. A configured model must exist exactly; there is no silent fallback.
 */
export async function resolveSubagentModel(
  config: SubagentModelConfig | undefined,
  parent: Pick<ModelSelection, "thinkingLevel">,
  providers: ProviderRegistry,
): Promise<SubagentModelResolution | undefined> {
  if (!config) return undefined;
  await providers.refreshModelAvailability(config.providerId);
  const model = providers.resolveModelStrict(config.providerId, config.modelId);
  const requested = config.thinkingLevel ?? (parent.thinkingLevel as ModelThinkingLevel);
  return {
    providerId: model.provider,
    modelId: model.id,
    thinkingLevel: clampThinkingLevel(model, requested),
  };
}
