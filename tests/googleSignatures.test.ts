import { expect, test } from "vitest";
import {
  SKIP_THOUGHT_SIGNATURE,
  withFunctionCallSignatures,
} from "../src/providers/googleSignatures";
import { redactJsonl } from "../src/platform/secretRedaction";

test("adds the placeholder signature to unsigned function-call turns", () => {
  const payload = {
    model: "gemini-3-pro-preview",
    contents: [
      { role: "user", parts: [{ text: "hi" }] },
      {
        role: "model",
        parts: [
          { text: "running" },
          { functionCall: { name: "bash", args: {} } },
          { functionCall: { name: "read", args: {} } },
        ],
      },
      { role: "user", parts: [{ functionResponse: { name: "bash", response: {} } }] },
    ],
  };
  const next = withFunctionCallSignatures(payload);
  const parts = next.contents[1].parts as Array<Record<string, unknown>>;
  expect(parts[0].thoughtSignature).toBeUndefined();
  expect(parts[1].thoughtSignature).toBe(SKIP_THOUGHT_SIGNATURE);
  expect(parts[2].thoughtSignature).toBeUndefined();
  expect(payload.contents[1].parts[1]).not.toHaveProperty("thoughtSignature");
});

test("keeps turns that already carry a real signature untouched", () => {
  const payload = {
    contents: [
      {
        role: "model",
        parts: [
          { functionCall: { name: "bash", args: {} }, thoughtSignature: "AAAA" },
          { functionCall: { name: "read", args: {} } },
        ],
      },
    ],
  };
  expect(withFunctionCallSignatures(payload)).toBe(payload);
});

test("chat redaction leaves thought signatures intact", () => {
  const signature = `AIza${"b".repeat(40)}`;
  const line = JSON.stringify({
    content: [{ type: "toolCall", thoughtSignature: signature, arguments: { key: signature } }],
  });
  const record = JSON.parse(redactJsonl(line));
  expect(record.content[0].thoughtSignature).toBe(signature);
  expect(record.content[0].arguments.key).toBe("[REDACTED_API_KEY]");
});

test("chat redaction still redacts signature-named fields outside content parts", () => {
  const key = `sk-${"a".repeat(20)}`;
  const line = JSON.stringify({
    content: [
      {
        type: "toolCall",
        thoughtSignature: { key },
        arguments: { thoughtSignature: key, nested: { textSignature: key } },
      },
      { type: "text", text: "hi", thoughtSignature: key },
    ],
  });
  const record = JSON.parse(redactJsonl(line));
  expect(record.content[0].thoughtSignature.key).toBe("[REDACTED_API_KEY]");
  expect(record.content[0].arguments.thoughtSignature).toBe("[REDACTED_API_KEY]");
  expect(record.content[0].arguments.nested.textSignature).toBe("[REDACTED_API_KEY]");
  expect(record.content[1].thoughtSignature).toBe("[REDACTED_API_KEY]");
});

test("chat redaction keeps thinking and text signatures on their parts", () => {
  const signature = `AIza${"c".repeat(40)}`;
  const line = JSON.stringify({
    content: [
      { type: "thinking", thinking: "x", thinkingSignature: signature },
      { type: "text", text: "y", textSignature: signature },
    ],
  });
  const record = JSON.parse(redactJsonl(line));
  expect(record.content[0].thinkingSignature).toBe(signature);
  expect(record.content[1].textSignature).toBe(signature);
});
