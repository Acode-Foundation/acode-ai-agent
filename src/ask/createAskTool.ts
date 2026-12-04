import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { ANSWER_KEY, decodeAnswer, QuestionnaireAnswer, type QuestionGate } from "./questionGate";
import { buildQuestionnaireResponse, textResult } from "./response";
import { ASK_TOOL_NAME, MAX_OPTIONS, MAX_QUESTIONS, MIN_OPTIONS } from "./types";
import { parseQuestions, validateQuestionnaire } from "./validate";
import { arr, bool, obj, opt, str } from "@earendil-works/pi-schema";

const DESCRIPTION = [
  "Ask the user a structured choice instead of guessing. 1-4 questions, 2-4 options each, with a short label and a trade-off description.",
  "Users can pick options, type their own answer, or skip. Do not author Other or Type something. Put (Recommended) on your first option when you have a preference.",
  "Use multiSelect when several answers can apply. Optional preview (mockup or code) on single-select options. Group every clarifying question into one call.",
].join("\n");

export function createAskTool(gate: QuestionGate): ToolRegistration {
  return defineTool({
    name: ASK_TOOL_NAME,
    description: DESCRIPTION,
    parameters: obj({
      questions: arr(
        obj({
          question: str({ description: "Full question, ending with ?" }),
          header: str({ description: "Short chip, max 16 characters" }),
          options: arr(
            obj({
              label: str({ description: "1-5 words, max 60 characters" }),
              description: str({ description: "What this choice means or costs" }),
              preview: opt(str({ description: "Optional mockup or code" })),
            }),
            { minItems: MIN_OPTIONS, maxItems: MAX_OPTIONS },
          ),
          multiSelect: opt(bool({ description: "Allow more than one option" })),
        }),
        { minItems: 1, maxItems: MAX_QUESTIONS },
      ),
    }),
    executionMode: "sequential",
    // Showing the questions is idempotent, so a call cut off before it parked shows them again.
    replay: "safe",
    execute: async (params, api, context) => {
      const parsed = parseQuestions((params as { questions?: unknown }).questions);
      const validation = validateQuestionnaire(parsed);
      if (!validation.ok)
        return textResult(validation.message, {
          answers: [],
          cancelled: true,
          error: validation.error,
        });
      const reply = await api.readSignal(QuestionnaireAnswer, ANSWER_KEY, context);
      if (reply) {
        gate.dismiss(api.taskId);
        return buildQuestionnaireResponse(
          reply.kind === "value" ? decodeAnswer(reply.value) : { answers: [], cancelled: true },
        );
      }
      if (!gate.show(api.taskId, validation.questions))
        return textResult("Error: a questionnaire is already waiting for the user.", {
          answers: [],
          cancelled: true,
          error: "busy",
        });
      // Park until the user replies: the call holds no process meanwhile, and survives a reload.
      return { kind: "sleep", signals: [QuestionnaireAnswer.key(ANSWER_KEY)] };
    },
    // The call was stopped while waiting: take its questions off the screen.
    cancel: async (_params, api) => {
      gate.dismiss(api.taskId);
    },
  });
}
