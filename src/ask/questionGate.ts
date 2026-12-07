import { defineSignal, type TaskId } from "@earendil-works/pi-durable";
import { bool, obj, str } from "@earendil-works/pi-schema";
import { Signal } from "../core/events";
import type {
  QuestionAnswer,
  QuestionData,
  QuestionnairePrompt,
  QuestionnaireResult,
} from "./types";

/**
 * The user's reply to an `ask_user_question` call, delivered to the parked call's task. `answers`
 * is the JSON of `QuestionAnswer[]`.
 */
export const QuestionnaireAnswer = defineSignal({
  name: "acode.ask.answer",
  version: 1,
  schema: obj({ cancelled: bool(), answers: str() }),
});
export const ANSWER_KEY = "answer";

export function encodeAnswer(result: QuestionnaireResult) {
  return { cancelled: result.cancelled, answers: JSON.stringify(result.answers) };
}

export function decodeAnswer(value: { cancelled: boolean; answers: string }): QuestionnaireResult {
  let answers: QuestionAnswer[] = [];
  try {
    const parsed: unknown = JSON.parse(value.answers);
    if (Array.isArray(parsed)) answers = parsed as QuestionAnswer[];
  } catch {
    // A malformed reply reads as skipped.
  }
  return { answers, cancelled: value.cancelled || !answers.length };
}

/** Hands the user's reply to the parked call, as a Pi signal. */
export type AnswerDelivery = (taskId: TaskId, result: QuestionnaireResult) => Promise<void>;

/**
 * The questionnaire on screen. An `ask_user_question` call shows it and parks; the reply goes to
 * that call's task, so the question outlives a WebView reload and is shown again when the chat
 * reopens with the call still parked. One questionnaire at a time.
 */
export class QuestionGate {
  readonly changes = new Signal<QuestionnairePrompt | undefined>();
  #pending?: { prompt: QuestionnairePrompt; taskId: TaskId };
  #deliver?: AnswerDelivery;
  /**
   * Calls already answered or stopped. Their task still reads as parked until Pi wakes it, so a
   * view update in that window must not put their questions back on screen.
   */
  readonly #settled = new Set<TaskId>();

  get pending(): QuestionnairePrompt | undefined {
    return this.#pending?.prompt;
  }

  /** Where replies go: the session's Harness. */
  connect(deliver: AnswerDelivery): void {
    this.#deliver = deliver;
  }

  /** Show `questions` for the call of task `taskId`. False while another call's questions are open. */
  show(taskId: TaskId, questions: QuestionData[]): boolean {
    if (this.#pending) return this.#pending.taskId === taskId;
    if (this.#settled.has(taskId)) return false;
    this.#pending = { prompt: { id: `ask:${taskId}`, questions }, taskId };
    this.changes.emit(this.#pending.prompt);
    return true;
  }

  submit(answers: QuestionAnswer[]): void {
    this.#settle({ answers, cancelled: false });
  }

  /** The user skipped the questions: the call answers that they declined. */
  cancel(): void {
    this.#settle({ answers: [], cancelled: true });
  }

  /** Close the questions of task `taskId` without replying, when its call ended or was stopped. */
  dismiss(taskId: TaskId): void {
    this.#settled.delete(taskId);
    if (this.#pending?.taskId === taskId) this.clear();
  }

  /**
   * The run was stopped: close the questions and keep them closed while the call is cancelled.
   * Returns the task whose questions were withdrawn, so a stop that fails can `dismiss` it and let
   * the still-parked call show them again.
   */
  withdraw(): TaskId | undefined {
    const taskId = this.#pending?.taskId;
    if (taskId) this.#settled.add(taskId);
    this.clear();
    return taskId;
  }

  /** Close whatever is shown without replying; a still-parked call shows it again later. */
  clear(): void {
    if (!this.#pending) return;
    this.#pending = undefined;
    this.changes.emit(undefined);
  }

  dispose(): void {
    this.clear();
    this.#settled.clear();
    this.changes.clear();
  }

  #settle(result: QuestionnaireResult): void {
    const pending = this.#pending;
    if (!pending) return;
    this.#pending = undefined;
    this.#settled.add(pending.taskId);
    this.changes.emit(undefined);
    void this.#deliver?.(pending.taskId, result).catch((error: unknown) => {
      // The reply never reached the call, so it may ask again.
      this.#settled.delete(pending.taskId);
      console.warn("Question reply", error);
    });
  }
}
