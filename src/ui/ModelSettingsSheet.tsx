import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { render, type ComponentChildren } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { ChevronLeft, RotateCcw } from "lucide-preact";
import {
  CONTEXT_WINDOW_PRESETS,
  DEFAULT_CONTEXT_WINDOW,
  MAX_MODEL_ALIAS_LENGTH,
  MAX_TOKEN_COUNT,
  MODEL_THINKING_LEVELS,
  modelOverrideError,
  type CustomModelOverride,
} from "../providers/customEndpoints";
import { thinkingLevelLabel } from "../providers/thinkingLevels";
import { Sheet } from "./Sheet";

type Props = {
  modelId: string;
  override?: CustomModelOverride;
  endpointReasoning: boolean;
  onSave: (override: CustomModelOverride | undefined) => void | Promise<void>;
  onClose: () => void;
};

function formatTokens(value: number): string {
  if (value >= 1_000_000 && value % 1_000_000 === 0) return `${value / 1_000_000}M`;
  if (value >= 1000 && value % 1000 === 0) return `${value / 1000}K`;
  return String(value);
}

function parseTokenField(raw: string, label: string): { value?: number; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  if (!/^\d+$/.test(trimmed)) return { error: `${label} must be a whole number.` };
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_TOKEN_COUNT)
    return { error: `${label} must be a positive whole number up to ${MAX_TOKEN_COUNT}.` };
  return { value };
}

function ResetField({
  label,
  disabled,
  onClick,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      class="model-settings-reset"
      disabled={disabled}
      aria-label={`Reset ${label}`}
      onClick={onClick}
    >
      <RotateCcw size={12} strokeWidth={2} aria-hidden="true" />
      Reset
    </button>
  );
}

function Portal({ children }: { children: ComponentChildren }) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const [host, setHost] = useState<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const root = anchorRef.current?.closest(".acode-agent-root");
    if (!root) return;
    const element = document.createElement("div");
    element.className = "model-settings-portal";
    root.appendChild(element);
    setHost(element);
    return () => {
      render(null, element);
      element.remove();
    };
  }, []);

  useLayoutEffect(() => {
    if (host) render(children, host);
  }, [host, children]);

  return <span ref={anchorRef} hidden />;
}

export function ModelSettingsSheet({
  modelId,
  override,
  endpointReasoning,
  onSave,
  onClose,
}: Props) {
  const [alias, setAlias] = useState(override?.displayName ?? "");
  const [contextInput, setContextInput] = useState(
    override?.contextWindow !== undefined ? String(override.contextWindow) : "",
  );
  const [levels, setLevels] = useState<ModelThinkingLevel[] | undefined>(
    override?.supportedThinkingLevels ? [...override.supportedThinkingLevels] : undefined,
  );
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState("");
  const context = parseTokenField(contextInput, "Context window");
  const aliasError =
    alias.trim().length > MAX_MODEL_ALIAS_LENGTH
      ? `Display name must be ${MAX_MODEL_ALIAS_LENGTH} characters or fewer.`
      : undefined;
  const fieldError = aliasError ?? context.error;

  const toggleLevel = (level: ModelThinkingLevel) => {
    setSaveError("");
    setLevels((current) => {
      const selected = new Set(current ?? []);
      if (selected.has(level)) selected.delete(level);
      else selected.add(level);
      if (!selected.size) return undefined;
      return MODEL_THINKING_LEVELS.filter((item) => selected.has(item));
    });
  };
  const resetAlias = () => {
    setAlias("");
    setSaveError("");
  };
  const resetContext = () => {
    setContextInput("");
    setSaveError("");
  };
  const resetLevels = () => {
    setLevels(undefined);
    setSaveError("");
  };
  const save = async () => {
    if (fieldError) return;
    const next: CustomModelOverride = {};
    if (alias.trim()) next.displayName = alias.trim();
    if (context.value !== undefined) next.contextWindow = context.value;
    if (levels?.length) next.supportedThinkingLevels = levels;
    // Fields without controls here keep whatever was saved before.
    if (override?.vision !== undefined) next.vision = override.vision;
    if (override?.toolCalling !== undefined) next.toolCalling = override.toolCalling;
    const validation = modelOverrideError(next);
    if (validation) {
      setSaveError(validation);
      return;
    }
    setBusy(true);
    setSaveError("");
    try {
      await onSave(Object.keys(next).length ? next : undefined);
    } catch (caught) {
      setSaveError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  const sheet = (
    <Sheet class="model-settings" onClose={onClose}>
      {(close) => (
        <>
          <header class="sheet-header with-back">
            <button type="button" class="sheet-back" onClick={close} aria-label="Back">
              <ChevronLeft size={20} strokeWidth={2} />
            </button>
            <h2>Model settings</h2>
          </header>
          <div class="model-settings-body">
            <div class="model-settings-id">
              <code>{modelId}</code>
            </div>

            <section class="model-settings-section">
              <header>
                <div>
                  <b>Display name</b>
                </div>
                <ResetField label="display name" disabled={alias === ""} onClick={resetAlias} />
              </header>
              <label class="field-label">
                <input
                  value={alias}
                  maxLength={MAX_MODEL_ALIAS_LENGTH + 10}
                  autoCapitalize="none"
                  autoCorrect="off"
                  aria-label="Display name"
                  onInput={(event) => {
                    setAlias(event.currentTarget.value);
                    setSaveError("");
                  }}
                />
              </label>
              {aliasError && (
                <p class="custom-model-error" role="alert">
                  {aliasError}
                </p>
              )}
            </section>

            <section class="model-settings-section">
              <header>
                <div>
                  <b>Context window</b>
                </div>
                <ResetField
                  label="context window"
                  disabled={contextInput === ""}
                  onClick={resetContext}
                />
              </header>
              <div class="config-pills">
                {CONTEXT_WINDOW_PRESETS.map((preset) => (
                  <button
                    type="button"
                    key={preset}
                    class={context.value === preset ? "selected mode" : ""}
                    onClick={() => {
                      setContextInput(String(preset));
                      setSaveError("");
                    }}
                  >
                    {formatTokens(preset)}
                  </button>
                ))}
              </div>
              <label class="field-label">
                <input
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  value={contextInput}
                  placeholder={`${DEFAULT_CONTEXT_WINDOW} (default)`}
                  aria-label="Context window"
                  onInput={(event) => {
                    setContextInput(event.currentTarget.value);
                    setSaveError("");
                  }}
                />
              </label>
              {context.error && (
                <p class="custom-model-error" role="alert">
                  {context.error}
                </p>
              )}
            </section>

            <section class="model-settings-section">
              <header>
                <div>
                  <b>Supported thinking levels</b>
                  <small>
                    {levels === undefined
                      ? endpointReasoning
                        ? "Default follows endpoint reasoning"
                        : "Default is Off only"
                      : `${levels.length} selected`}
                  </small>
                </div>
                <ResetField
                  label="supported thinking levels"
                  disabled={levels === undefined}
                  onClick={resetLevels}
                />
              </header>
              <div class="config-pills model-settings-levels">
                <button
                  type="button"
                  class={levels === undefined ? "selected effort" : ""}
                  aria-pressed={levels === undefined}
                  onClick={() => {
                    setLevels(undefined);
                    setSaveError("");
                  }}
                >
                  Default
                </button>
                {MODEL_THINKING_LEVELS.map((level) => (
                  <button
                    type="button"
                    key={level}
                    aria-pressed={levels?.includes(level) ?? false}
                    class={levels?.includes(level) ? "selected effort" : ""}
                    onClick={() => toggleLevel(level)}
                  >
                    {thinkingLevelLabel(level)}
                  </button>
                ))}
              </div>
            </section>

            {saveError && (
              <p class="custom-model-error" role="alert">
                {saveError}
              </p>
            )}

            <button
              class="endpoint-save"
              type="button"
              style={{ width: "100%" }}
              disabled={busy || Boolean(fieldError)}
              onClick={() => void save()}
            >
              {busy ? "Saving…" : "Save"}
            </button>
          </div>
        </>
      )}
    </Sheet>
  );

  return <Portal>{sheet}</Portal>;
}
