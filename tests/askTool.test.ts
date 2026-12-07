import { expect, test } from "vitest";
import { createAskTool } from "../src/ask/createAskTool.ts";
import type { TaskId } from "@earendil-works/pi-durable";
import { decodeAnswer, encodeAnswer, QuestionGate } from "../src/ask/questionGate.ts";
import { legacyTool } from "./toolHarness.ts";

const questions = [
  {
    question: "Which cache?",
    header: "Cache",
    options: [
      { label: "Memory (Recommended)", description: "Fast, process-local" },
      { label: "Redis", description: "Shared across instances" },
    ],
  },
];

test("answers cross the signal as JSON and a malformed one reads as skipped", () => {
  const answers = [
    { questionIndex: 0, question: "Which cache?", kind: "option" as const, answer: "Redis" },
  ];
  expect(decodeAnswer(encodeAnswer({ answers, cancelled: false }))).toEqual({
    answers,
    cancelled: false,
  });
  expect(decodeAnswer({ cancelled: false, answers: "{" })).toEqual({
    answers: [],
    cancelled: true,
  });
});

test("the gate shows one call's questions and sends the reply to that call", async () => {
  const gate = new QuestionGate();
  const replies: unknown[] = [];
  gate.connect(async (taskId, result) => {
    replies.push([taskId, result.cancelled]);
  });
  expect(gate.show("t1" as TaskId, questions)).toBe(true);
  expect(gate.show("t1" as TaskId, questions)).toBe(true);
  expect(gate.show("t2" as TaskId, questions)).toBe(false);
  gate.dismiss("t2" as TaskId);
  expect(gate.pending?.id).toBe("ask:t1");
  gate.cancel();
  expect(gate.pending).toBeUndefined();
  expect(replies).toEqual([["t1", true]]);
  gate.show("t3" as TaskId, questions);
  gate.clear();
  expect(replies).toHaveLength(1);
});

test("withdrawn questions stay closed until their call is dismissed", () => {
  const gate = new QuestionGate();
  expect(gate.withdraw()).toBeUndefined();
  gate.show("t1" as TaskId, questions);
  expect(gate.withdraw()).toBe("t1");
  expect(gate.pending).toBeUndefined();
  // The call still reads as parked until its cancel runs: a view update must not reopen it.
  expect(gate.show("t1" as TaskId, questions)).toBe(false);
  expect(gate.show("t2" as TaskId, questions)).toBe(true);
  gate.clear();
  // A stop that failed dismisses it, so the still-parked call can show its questions again.
  gate.dismiss("t1" as TaskId);
  expect(gate.show("t1" as TaskId, questions)).toBe(true);
});

test("ask_user_question rejects invalid questionnaires without opening the UI", async () => {
  const gate = new QuestionGate();
  const tool = legacyTool(createAskTool(gate));
  const result = await tool.execute("q4", {
    questions: [{ question: "A?", header: "A", options: [{ label: "Only", description: "Nope" }] }],
  });
  expect(gate.pending).toBeUndefined();
  expect(result.content[0]).toMatchObject({
    type: "text",
    text: expect.stringContaining("Error:"),
  });
});
