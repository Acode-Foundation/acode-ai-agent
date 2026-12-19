import {
  clampThinkingLevel as clampModelThinkingLevel,
  getSupportedThinkingLevels,
  type Model,
  type ModelThinkingLevel,
} from "@earendil-works/pi-ai";

const THINKING_LABELS: Record<ModelThinkingLevel, string> = {
  off: "Off",
  minimal: "Min",
  low: "Low",
  medium: "Med",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

export function thinkingLevelLabel(level: ModelThinkingLevel): string {
  return THINKING_LABELS[level] ?? level;
}

export function thinkingLevelsFor(
  model?: Model<any>,
): Array<{ id: ModelThinkingLevel; label: string }> {
  if (!model) return [];
  const supported = getSupportedThinkingLevels(model);
  if (!supported.some((level) => level !== "off")) return [];
  return supported.map((id) => ({ id, label: THINKING_LABELS[id] }));
}

/** Every level the model supports, including Off on its own (used by subagent pickers). */
export function supportedThinkingLevelsFor(
  model?: Model<any>,
): Array<{ id: ModelThinkingLevel; label: string }> {
  if (!model) return [];
  return getSupportedThinkingLevels(model).map((id) => ({ id, label: THINKING_LABELS[id] }));
}

/** Legacy Pi clamp helper, kept for callers that still need best-effort mapping. */
export function clampThinkingLevel(
  model: Model<any> | undefined,
  level: ModelThinkingLevel,
): ModelThinkingLevel {
  return model ? clampModelThinkingLevel(model, level) : level;
}

export function isThinkingLevelSupported(
  model: Model<any> | undefined,
  level: ModelThinkingLevel,
): boolean {
  if (!model) return true;
  // Built-in and unconfigured models keep Pi's legacy clamp behavior.
  if (!(model as Model<any> & { customThinkingLevels?: boolean }).customThinkingLevels) return true;
  return getSupportedThinkingLevels(model).includes(level);
}

export type ThinkingSelectionResolution =
  | { kind: "ok"; level: ModelThinkingLevel }
  | { kind: "auto"; level: ModelThinkingLevel; notice: string }
  | {
      kind: "needs-selection";
      level: ModelThinkingLevel;
      notice: string;
      supported: ModelThinkingLevel[];
    };

/**
 * Resolve a stored level without silently clamping it. A model with only one supported level
 * selects it with an explicit notice; otherwise a stale selection stays visible as an error
 * until the user chooses a supported level.
 */
export function resolveThinkingSelection(
  model: Model<any>,
  requested: ModelThinkingLevel,
  options: { allowAutoSole?: boolean } = {},
): ThinkingSelectionResolution {
  if (!(model as Model<any> & { customThinkingLevels?: boolean }).customThinkingLevels) {
    return { kind: "ok", level: clampThinkingLevel(model, requested) };
  }
  const supported = getSupportedThinkingLevels(model);
  if (supported.includes(requested)) return { kind: "ok", level: requested };
  const modelName = model.name || model.id;
  if (supported.length === 1 && options.allowAutoSole !== false) {
    const level = supported[0];
    return {
      kind: "auto",
      level,
      notice: `Thinking level ${thinkingLevelLabel(requested)} is not supported by ${modelName}. ${thinkingLevelLabel(level)} is the only supported level, so it was selected.`,
    };
  }
  const available = supported.map(thinkingLevelLabel).join(", ");
  return {
    kind: "needs-selection",
    level: requested,
    supported,
    notice: `Thinking level ${thinkingLevelLabel(requested)} is not supported by ${modelName}. Choose a supported level: ${available}.`,
  };
}
