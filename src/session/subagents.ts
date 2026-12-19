import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage, Message, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import {
  AgentDoc,
  AssistantEntry,
  configure,
  defineTool,
  type ConversationId,
  type EntryId,
  SubmissionSettled,
  type TaskId,
  type ToolExecutionApi,
  type ToolRegistration,
  type Tx,
} from "@earendil-works/pi-durable";

export const SUBAGENT_TOOL_NAME = "subagent";

/** The key a subagent call sleeps on until its child's submission settles. */
const SETTLED_KEY = "answered";

/** Model turns a subagent gets before it is told to stop using tools and report. */
export const SUBAGENT_STEP_BUDGET = 30;

/**
 * After the budget, each request reminds the subagent to wrap up. Counted from the
 * request's own messages, so it holds across restarts.
 */
export function wrapUpReminder(messages: readonly Message[]): Message | undefined {
  const steps = messages.filter((message) => message.role === "assistant").length;
  if (steps < SUBAGENT_STEP_BUDGET) return undefined;
  return {
    role: "user",
    content:
      `<system-reminder>You have used your ${SUBAGENT_STEP_BUDGET}-step budget. Stop calling tools now and ` +
      "write your report from what you found, including what you could not confirm.</system-reminder>",
    timestamp: Date.now(),
  };
}

/** Answers longer than this are cut so one delegation cannot flood the parent's context. */
const MAX_ANSWER_CHARS = 16_000;

/** Tools a child never gets: no nested delegation, and no talking to the user or their task list. */
const PARENT_ONLY_TOOLS = new Set([
  SUBAGENT_TOOL_NAME,
  "todo_write",
  "ask_user_question",
  // A child's tools are a fixed list that already includes the parent's deferred tools.
  "tool_search",
]);

/**
 * Tools an `explore` child may use: it reads and searches, and never changes the workspace. Its
 * codemode scripts can call only these tools, so they batch its reads without widening them.
 */
const READ_ONLY_TOOLS = new Set([
  "codemode",
  "read",
  "list_dir",
  "grep",
  "glob",
  "load_skill",
  "web_search",
  "fetch_content",
  "list_sessions",
  "read_session",
  "acode_guide",
  "acode_settings",
  "acode_commands",
]);

type Profile = { tools: (name: string) => boolean; instructions: string };

const PROFILES = {
  explore: {
    tools: (name) => READ_ONLY_TOOLS.has(name),
    instructions:
      "You are a read-only subagent exploring for another agent. Find what the task asks for with targeted searches " +
      "and reads, then reply with a compact report: exact workspace paths and line numbers, the relevant code, and " +
      "what you could not confirm. You cannot change files.",
  },
  general: {
    tools: (name) => !PARENT_ONLY_TOOLS.has(name),
    instructions:
      "You are a subagent doing one self-contained task for another agent. Stay inside the task, make the smallest " +
      "correct change, and reply with a compact report: what you did, files changed, how you checked it, and anything " +
      "left open. Ask nothing; if a decision is missing, stop and say so in the report.",
  },
} satisfies Record<string, Profile>;

export type SubagentProfile = keyof typeof PROFILES;

/** The model a newly created child runs on, resolved from the user's subagent settings. */
export type SubagentModelResolution = {
  providerId: string;
  modelId: string;
  thinkingLevel: ModelThinkingLevel;
  /** Set when a sole supported level was selected instead of a stale configured level. */
  thinkingNotice?: string;
  supportsTools?: boolean;
};

/** What the running call reports so the UI can follow the child. */
export type SubagentDetails = {
  conversationId: number;
  agent: SubagentProfile;
  task: string;
  providerId?: string;
  modelId?: string;
  thinkingLevel?: ModelThinkingLevel;
  thinkingNotice?: string;
};

/**
 * Pi's subagent pattern: the call creates a child conversation it owns, runs the task there,
 * and returns the child's answer. Because the call owns the child, stopping the parent stops
 * the child, and the parent waits for it. The call is replay-safe: after a crash the rerun
 * finds the same child and the same submission, so the child continues instead of restarting.
 * Several calls in one turn run in parallel.
 */
export function createSubagentTool(
  tools: () => readonly ToolRegistration[],
  resolveModel?: (
    profile: SubagentProfile,
  ) => SubagentModelResolution | undefined | Promise<SubagentModelResolution | undefined>,
): ToolRegistration {
  return defineTool({
    name: SUBAGENT_TOOL_NAME,
    description:
      "Delegate a self-contained task to a subagent with its own context and get its report back. " +
      "Use agent=explore (default) to search and read without filling your context, for example to map a feature or " +
      "find every caller; use agent=general for a separable change. Write a complete task: the child sees none of " +
      "this conversation. Several subagent calls in one turn run in parallel. Subagents cannot ask the user, keep " +
      "the task list, or start subagents; their edits still need the user's approval.",
    parameters: obj({
      task: str({ description: "Complete instructions; the subagent sees nothing else" }),
      agent: opt(
        oneOf(["explore", "general"], {
          description: "explore: read-only research (default). general: may edit and run commands.",
        }),
      ),
    }),
    executionMode: "parallel",
    replay: "safe",
    execute: async (args, api, callContext) => {
      // Woken by the child's answer: report it.
      const settledState = await api.readSignal(SubmissionSettled, SETTLED_KEY, callContext);
      if (settledState) {
        if (settledState.kind !== "value") throw new Error("The subagent never reported back.");
        const settled = settledState.value;
        if (settled.status !== "done" || settled.type !== "input")
          throw new Error(
            `The subagent did not finish (${settled.status === "unanswered" ? settled.reason : settled.status}).`,
          );
        const text = await answerText(api, settled.answer, callContext);
        return {
          output: [{ type: "text", text: capAnswer(text) }],
          details: (api.checkpoint ?? null) as SubagentDetails | null,
        };
      }
      const agent: SubagentProfile = args.agent ?? "explore";
      const profile: Profile = PROFILES[agent];
      // Ownership records the child, so a rerun of this call reuses it without resolving settings.
      let child = await api.commit((tx) => findOwnedSubagent(tx, api.taskId), callContext);
      if (!child) {
        // Resolving may refresh network credentials, so it must never run on the Session commit line.
        const resolvedModel = await resolveModel?.(agent);
        child = await api.commit(async (tx) => {
          // Another parallel call may have created the owned child while resolution was in flight.
          const existing = await findOwnedSubagent(tx, api.taskId);
          if (existing) return existing;

          const created = await tx.createConversation({
            ownership: { kind: "task", taskId: api.taskId },
          });
          // The child starts as a copy of this conversation's agent: model, thinking level, extensions.
          // Omitted model fields keep that inheritance; an explicit choice replaces just those fields.
          await configure(tx, created.id, {
            ...(resolvedModel
              ? {
                  model: { provider: resolvedModel.providerId, modelId: resolvedModel.modelId },
                  thinkingLevel: resolvedModel.thinkingLevel,
                  modelTools: resolvedModel.supportsTools === false ? [] : null,
                }
              : {}),
            tools: tools().filter((tool) => profile.tools(tool.name)),
            instructions: profile.instructions,
          });
          return {
            conversationId: created.id,
            modelDetails: resolvedModel,
          };
        }, callContext);
      }
      const { conversationId: childId, modelDetails } = child;
      const details: SubagentDetails = {
        conversationId: childId,
        agent,
        task: args.task,
        ...(modelDetails
          ? {
              providerId: modelDetails.providerId,
              modelId: modelDetails.modelId,
              thinkingLevel: modelDetails.thinkingLevel,
              ...(modelDetails.thinkingNotice
                ? { thinkingNotice: modelDetails.thinkingNotice }
                : {}),
            }
          : {}),
      };
      await api.details(details, callContext);

      const handle = await api.conversation(childId, callContext);
      if (!handle) throw new Error("The subagent conversation is missing.");
      // The request ID makes a rerun find the same submission; it signals this call when it settles.
      await handle.submit(
        {
          type: "input",
          content: args.task,
          requestId: `subagent:${api.taskId}`,
          notify: { taskId: api.taskId, key: SETTLED_KEY },
        },
        callContext,
      );
      // Park until the child answers: the call holds no process while the child works.
      return { kind: "sleep", checkpoint: details, signals: [SubmissionSettled.key(SETTLED_KEY)] };
    },
  });
}

type OwnedSubagent = {
  conversationId: ConversationId;
  modelDetails?: Partial<SubagentModelResolution>;
};

async function findOwnedSubagent(tx: Tx, taskId: TaskId): Promise<OwnedSubagent | undefined> {
  const existing = (await tx.scanConversations({ ownerTaskId: taskId }, 1)).items[0];
  if (!existing) return undefined;
  const { model, thinkingLevel } = await tx.doc(AgentDoc, existing.id);
  return {
    conversationId: existing.id,
    ...(model
      ? { modelDetails: { providerId: model.provider, modelId: model.modelId, thinkingLevel } }
      : {}),
  };
}

async function answerText(
  api: ToolExecutionApi,
  answer: EntryId,
  context: Context,
): Promise<string> {
  const entry = await api.commit((tx) => tx.entry(AssistantEntry, answer), context);
  const message = entry?.model?.[0] as AssistantMessage | undefined;
  const text = (message?.content ?? [])
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("")
    .trim();
  return text || "The subagent finished without a written report.";
}

function capAnswer(text: string): string {
  if (text.length <= MAX_ANSWER_CHARS) return text;
  return `${text.slice(0, MAX_ANSWER_CHARS)}\n\n[Subagent report cut at ${MAX_ANSWER_CHARS} characters.]`;
}

export function isSubagentDetails(value: unknown): value is SubagentDetails {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    typeof (value as { conversationId?: unknown }).conversationId === "number"
  );
}
