import type { AnyModel } from "@earendil-works/pi-ai";

/**
 * Google's documented placeholder for a function call that has no thought signature of its own,
 * such as one made by another model or provider earlier in the same chat.
 */
export const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

type GooglePart = { functionCall?: unknown; thoughtSignature?: string };
type GoogleContent = { role?: string; parts?: GooglePart[] };

export function isGoogleApi(model: AnyModel): boolean {
  return model.api === "google-generative-ai" || model.api === "google-vertex";
}

/**
 * The placeholder is documented for the Gemini API only; Vertex AI rejects it as invalid bytes.
 */
export function acceptsSignaturePlaceholder(model: AnyModel): boolean {
  return model.api === "google-generative-ai";
}

/**
 * Gemini 3 rejects a request whose model turns contain function calls without a thought
 * signature. Pi drops signatures from turns another provider or model produced (switching from
 * OpenRouter to a direct Gemini key, or between Gemini models), so give each such turn's first
 * function call the placeholder signature Google accepts. Only the first call of a turn gets it:
 * Gemini signs just the first of parallel calls, so the rest stay unsigned.
 */
export function withFunctionCallSignatures<T>(payload: T): T {
  const contents = (payload as { contents?: unknown } | undefined)?.contents;
  if (!Array.isArray(contents)) return payload;
  let changed = false;
  const next = (contents as GoogleContent[]).map((content) => {
    if (content?.role !== "model" || !Array.isArray(content.parts)) return content;
    const calls = content.parts.filter((part) => part?.functionCall);
    if (calls.length === 0 || calls.some((part) => part.thoughtSignature)) return content;
    const first = content.parts.indexOf(calls[0]);
    changed = true;
    return {
      ...content,
      parts: content.parts.map((part, index) =>
        index === first ? { ...part, thoughtSignature: SKIP_THOUGHT_SIGNATURE } : part,
      ),
    };
  });
  return changed ? ({ ...payload, contents: next } as T) : payload;
}
