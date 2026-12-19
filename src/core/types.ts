import type {
  AssistantMessage,
  ImageContent,
  Model,
  ModelThinkingLevel,
  ToolResultMessage,
  Transport,
  UserMessage,
} from "@earendil-works/pi-ai";
import type { QueueMode } from "@earendil-works/pi-durable";
import type { QuestionnairePrompt } from "../ask/types";
import type { PermissionMode } from "./schema";
import type { SlashCommand } from "./slashCommands";
import type { CustomEndpoint } from "../providers/customEndpoints";
import type { Task } from "../tasks/types";

/** Built-ins use known IDs; extensions may register any stable provider ID. */
export type ProviderId = string;

export type { PermissionMode };

/** The model one chat runs on. The settings hold the choice new chats start with. */
export type ModelSelection = Pick<AgentSettings, "providerId" | "modelId" | "thinkingLevel">;

export type SubagentProfileId = "explore" | "general";

/** An explicit model choice for one kind of subagent; absent fields inherit the parent. */
export type SubagentModelConfig = {
  providerId: ProviderId;
  modelId: string;
  /** Unset inherits the parent conversation's thinking level; unsupported values are errors. */
  thinkingLevel?: ModelThinkingLevel;
};

export type SubagentModelSettings = Partial<Record<SubagentProfileId, SubagentModelConfig>>;

export type AgentSettings = {
  providerId: ProviderId;
  modelId: string;
  thinkingLevel: ModelThinkingLevel;
  permissionMode: PermissionMode;
  includeSelection: boolean;
  hideThinkingBlock: boolean;
  autoCompaction: boolean;
  compactionReserveTokens: number;
  compactionKeepRecentTokens: number;
  retryEnabled: boolean;
  retryMaxRetries: number;
  retryBaseDelayMs: number;
  providerTimeoutMs: number;
  providerMaxRetries: number;
  providerMaxRetryDelayMs: number;
  transport: Transport;
  steeringMode: QueueMode;
  followUpMode: QueueMode;
  enableSkillCommands: boolean;
  autocompleteMaxVisible: number;
  imageAutoResize: boolean;
  /** Offer the `codemode` tool: scripts that call other tools in a sandbox. */
  codemode: boolean;
  blockImages: boolean;
  globalSkillRoots: string[];
  maxHistoryMessages: number;
  /** Tool rounds one run may take before it stops for the user; 0 means no limit. */
  maxTurns: number;
  maxWalkFiles: number;
  showTaskTray: boolean;
  activeWorkspaceId: string;
  activeChatId: string;
  customModels: Record<string, string[]>;
  customEndpoints: CustomEndpoint[];
  /** Per-profile subagent models. A missing profile inherits the conversation's model. */
  subagentModels: SubagentModelSettings;
};

/** A compaction summary in the transcript; Pi stores it as a `pi.compaction` entry. */
export type CompactionNotice = {
  role: "compactionSummary";
  summary: string;
  timestamp: number;
};

/** Ends a turn whose prompt Pi recorded as aborted (Stop, or Discard after an interruption). */
export type RunNotice = {
  role: "runNotice";
  timestamp: number;
};

/** What the chat UI renders: model messages from the active transcript, plus notices. */
export type TranscriptMessage =
  | (UserMessage & { entryId?: number })
  | AssistantMessage
  | ToolResultMessage
  | CompactionNotice
  | RunNotice;

/** One file a run changed, with line counts against its content before the run. */
export type RunEditFile = {
  path: string;
  added: number;
  removed: number;
  /** Did not exist before the run; undo removes it. */
  created: boolean;
  /** Too large or unreadable when recorded; undo leaves it alone. */
  skipped: boolean;
};

/** Files a run's `write` and `edit` calls changed, keyed in state by the run's user entry id. */
export type RunEditSummary = {
  files: RunEditFile[];
  added: number;
  removed: number;
  reverted: boolean;
};

export type ChatSummary = {
  id: string;
  title: string;
  workspaceId: string;
  workspaceName: string;
  updatedAt: number;
  running: boolean;
};

export type WorkspaceInfo = {
  id: string;
  name: string;
  rootUri: string;
  scheme: string;
  remote: boolean;
};

export type ToolActivity = {
  id: string;
  name: string;
  args: Record<string, unknown>;
  status: "running" | "done" | "error";
  summary?: string;
  error?: string;
  /** The running call's details, for tools whose progress the work log draws (scripts). */
  details?: unknown;
  startedAt: number;
  endedAt?: number;
};

export type MutationRequest = {
  id: string;
  toolName: string;
  path: string;
  title: string;
  preview: string;
  /** Asks every time: "Allow this session" is not offered. */
  once?: boolean;
  resolve: (decision: MutationDecision) => void;
};

export type MutationDecision = "allow" | "allow-session" | "deny";

export type QueuedPrompt = {
  text: string;
  mode: "steer" | "followUp";
  images?: number;
};

export type RestoredPrompt = {
  text: string;
  images: ImageContent[];
};

/** Durable work the last app session left unfinished; it continues only when the user resumes it. */
export type RunRecovery = {
  kind: "interrupted";
  operation: "run" | "compaction";
  message: string;
};

/** The newest run ended without an answer; Pi can continue it from the context as it is. */
export type RunFailureNotice = {
  title: string;
  /** Shown when no turn already shows the provider's error. */
  message: string;
  /** Continuing can help: the run failed, it was not stopped or reset by the user. */
  retryable: boolean;
  /** The failure reads as an expired or rejected sign-in. */
  signIn: boolean;
};

export type RunRetry = {
  attempt: number;
  maxAttempts: number;
  errorMessage: string;
};

export type SessionTreeItem = {
  id: string;
  parentId: string | null;
  type: string;
  kind: "user" | "assistant" | "tool" | "state" | "summary";
  text: string;
  timestamp: string;
  active: boolean;
  current: boolean;
  label?: string;
};

export type PublicAgentState = {
  status: "booting" | "ready" | "running" | "error";
  messages: TranscriptMessage[];
  streamingMessage?: AssistantMessage;
  activities: ToolActivity[];
  queued: QueuedPrompt[];
  compacting: boolean;
  approval?: MutationRequest;
  questionnaire?: QuestionnairePrompt;
  workspace?: WorkspaceInfo;
  model?: Model<any>;
  models: Model<any>[];
  /** App settings, with the active chat's own provider, model, and thinking level. */
  settings: AgentSettings;
  usage: { tokens: number; cost: number };
  contextTokens: number;
  /** Explicit notice when a model choice changed or invalidated the selected thinking level. */
  modelNotice?: string;
  error?: string;
  chats: ChatSummary[];
  commands: SlashCommand[];
  tasks: Task[];
  edits: Record<string, RunEditSummary>;
  recovery?: RunRecovery;
  retry?: RunRetry;
  failure?: RunFailureNotice;
  /** The active chat's own auto-compaction choice; undefined follows Pi settings. */
  chatAutoCompaction?: boolean;
  /** Older turns of the active chat exist that are not loaded yet. */
  hasEarlier?: boolean;
  activeChatId?: string;
  authFlow?: {
    providerId: ProviderId;
    status: "waiting" | "connecting" | "connected" | "error";
    browserReturned?: boolean;
    /** Credentials are saved; cancelling now would not undo the sign-in. */
    signedIn?: boolean;
    userCode?: string;
    verificationUri?: string;
    message?: string;
    prompt?: {
      type: "text" | "secret" | "select" | "manual_code";
      message: string;
      placeholder?: string;
      options?: Array<{ id: string; label: string; description?: string }>;
    };
  };
};

export type AgentFeature = {
  id: string;
  label: string;
  description: string;
  available: (context: FeatureContext) => boolean;
};

export type FeatureContext = {
  workspace?: WorkspaceInfo;
  hasProviderCredential: boolean;
};

export type Disposable = { dispose(): void | Promise<void> };
