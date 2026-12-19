import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelSelection, SubagentModelConfig } from "../core/types";
import { modelAllowsTools } from "../providers/customEndpoints";
import type { ProviderRegistry } from "../providers/providerRegistry";
import { resolveThinkingSelection, thinkingLevelLabel } from "../providers/thinkingLevels";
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
  const explicit = config.thinkingLevel !== undefined;
  const requested = config.thinkingLevel ?? (parent.thinkingLevel as ModelThinkingLevel);
  const resolution = resolveThinkingSelection(model, requested, { allowAutoSole: explicit });
  if (resolution.kind === "needs-selection") {
    throw new Error(
      explicit
        ? resolution.notice
        : `Inherited thinking level ${thinkingLevelLabel(requested)} is not supported by ${model.name || model.id}. Choose a supported thinking level for this subagent model: ${resolution.supported.map(thinkingLevelLabel).join(", ")}.`,
    );
  }
  return {
    providerId: model.provider,
    modelId: model.id,
    thinkingLevel: resolution.level,
    ...(resolution.kind === "auto" ? { thinkingNotice: resolution.notice } : {}),
    supportsTools: modelAllowsTools(model),
  };
}
