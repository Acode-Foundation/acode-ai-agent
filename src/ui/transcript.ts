import type { ToolActivity, TranscriptMessage } from "../core/types";

type AgentMessage = TranscriptMessage;
import { userPartsFromMessage, type UserPart } from "./composerDraft";

export type WorkStatus = "running" | "done" | "error";
export type ToolKind =
  | "read"
  | "change"
  | "search"
  | "web"
  | "list"
  | "terminal"
  | "think"
  | "other";

export type WorkEntry = {
  id: string;
  type: "tool" | "thinking" | "note";
  kind: ToolKind;
  name: string;
  label: string;
  detail?: string;
  status: WorkStatus;
  output?: string;
  args?: Record<string, unknown>;
  /** When the live tool call started (Pi's tool activity); absent for replayed history. */
  startedAt?: number;
  /** How long the finished call ran, as Pi recorded it. */
  durationMs?: number;
  /** The tool's own details, kept for tools whose rows draw them (scripts). */
  details?: unknown;
  /** Images a script showed with `image()`, drawn under its output. */
  images?: Array<{ data: string; mimeType: string }>;
};

export type ChatTurn = {
  id: string;
  /** Pi entry id of the turn's user message; keys the turn's recorded file edits. */
  entryId?: number;
  user?: string;
  userParts?: UserPart[];
  work: WorkEntry[];
  answer?: string;
  notice?: { kind: "compaction"; text: string };
  error?: string;
  /** Pi recorded this turn's prompt as aborted: stopped, or discarded after an interruption. */
  stopped?: boolean;
  streaming?: boolean;
  startedAt?: number;
  endedAt?: number;
};

export function buildTurns(
  messages: AgentMessage[],
  streamingMessage?: AgentMessage,
  activities: ToolActivity[] = [],
  isRunning = false,
): ChatTurn[] {
  const transcript = [...messages];
  if (streamingMessage && !transcript.includes(streamingMessage)) {
    const last = transcript[transcript.length - 1];
    if (
      last &&
      last.role === streamingMessage.role &&
      "timestamp" in last &&
      last.timestamp === streamingMessage.timestamp
    ) {
      transcript[transcript.length - 1] = streamingMessage;
    } else {
      transcript.push(streamingMessage);
    }
  }

  const turns: ChatTurn[] = [];
  let bucket: AgentMessage[] = [];

  const flushBucket = () => {
    if (!bucket.length) return;
    turns.push(
      projectTurn(
        bucket,
        isRunning && streamingMessage !== undefined && bucket.includes(streamingMessage),
      ),
    );
    bucket = [];
  };

  for (const message of transcript) {
    if (message.role === "compactionSummary") {
      flushBucket();
      turns.push(noticeTurn(message));
      continue;
    }
    if (message.role === "user") {
      flushBucket();
      bucket = [message];
      continue;
    }
    // A stop marker closes its turn; a marker without a turn has nothing to annotate.
    if (message.role === "runNotice" && !bucket.length) continue;
    if (!bucket.length) bucket = [];
    bucket.push(message);
  }
  flushBucket();

  const last = turns[turns.length - 1];
  if (last && isRunning && isLiveCurrentTurn(last, transcript)) {
    last.streaming = true;
    const priorWorkIds = new Set(
      turns.slice(0, -1).flatMap((turn) => turn.work.map((entry) => entry.id)),
    );
    mergeActivities(last, activities, priorWorkIds);
  }
  for (const turn of turns) settleStoppedWork(turn);

  return turns;
}

function settleStoppedWork(turn: ChatTurn): void {
  if (turn.streaming) return;
  for (const entry of turn.work) {
    if (entry.status === "running") entry.status = "done";
  }
}

function isLiveCurrentTurn(turn: ChatTurn, transcript: AgentMessage[]): boolean {
  if (turn.streaming) return true;
  const lastMessage = transcript[transcript.length - 1];
  if (!lastMessage) return false;
  if (lastMessage.role === "user" || lastMessage.role === "toolResult") return true;
  if (
    lastMessage.role === "assistant" &&
    Array.isArray(lastMessage.content) &&
    lastMessage.content.some((part) => part.type === "toolCall")
  )
    return true;
  return turn.work.some((entry) => entry.status === "running");
}

export function formatWorkDuration(durationMs: number): string {
  const totalSeconds = Math.round(durationMs / 1_000);
  if (totalSeconds < 1) return "under a second";
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 && hours === 0) parts.push(`${seconds}s`);
  return parts.join(" ");
}

function validTimestamp(timestamp: number | undefined): timestamp is number {
  return (
    typeof timestamp === "number" && timestamp > 0 && Number.isFinite(new Date(timestamp).getTime())
  );
}

/** Short message time: "10:42 AM" today, "Oct 3, 10:42 AM" this year, with the year otherwise. */
export function formatMessageTime(timestamp: number | undefined, now = Date.now()): string {
  if (!validTimestamp(timestamp)) return "";
  const date = new Date(timestamp);
  const today = new Date(now);
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (date.toDateString() === today.toDateString()) return time;
  const day = date.toLocaleDateString(
    undefined,
    date.getFullYear() === today.getFullYear()
      ? { month: "short", day: "numeric" }
      : { month: "short", day: "numeric", year: "numeric" },
  );
  return `${day}, ${time}`;
}

/** Full message date and time, shown when the short time is tapped. */
export function formatMessageDateTime(timestamp: number | undefined): string {
  if (!validTimestamp(timestamp)) return "";
  return new Date(timestamp).toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function turnDurationMs(turn: ChatTurn, now = Date.now()): number | undefined {
  if (typeof turn.startedAt !== "number") return undefined;
  const end = turn.streaming ? now : (turn.endedAt ?? now);
  const duration = end - turn.startedAt;
  return duration > 0 && duration <= 24 * 60 * 60 * 1_000 ? duration : undefined;
}

export function presentTool(
  name: string,
  args: Record<string, unknown> = {},
  output?: string,
): { kind: ToolKind; label: string; detail?: string } {
  const path = firstString(args, ["path", "file_path", "filePath", "filename", "target"]);
  const query = firstString(args, ["query", "pattern", "search", "needle"]);
  switch (name) {
    case "read":
      return { kind: "read", label: "Read file", detail: readDetail(path, args, output) };
    case "list_dir":
      return {
        kind: "list",
        label: "Listed folder",
        detail: path && path !== "." ? path : undefined,
      };
    case "grep":
      return { kind: "search", label: "Searched files", detail: query };
    case "glob":
      return { kind: "search", label: "Found files", detail: query ?? path };
    case "web_search":
      return {
        kind: "web",
        label: "Searched the web",
        detail: webSearchDetail(args, query, output),
      };
    case "fetch_content":
      return {
        kind: "web",
        label: "Fetched page",
        detail: firstString(args, ["url"]) ?? fetchTitle(output),
      };
    case "write":
      return { kind: "change", label: "Wrote file", detail: path };
    case "edit":
      return { kind: "change", label: "Changed files", detail: path };
    case "move_path":
    case "copy_path":
      return {
        kind: "change",
        label: name === "move_path" ? "Moved" : "Copied",
        detail: arrowDetail(firstString(args, ["source"]), firstString(args, ["destination"])),
      };
    case "rename_path":
      return {
        kind: "change",
        label: "Renamed",
        detail: arrowDetail(path, firstString(args, ["new_name"])),
      };
    case "delete_path":
      return { kind: "change", label: "Deleted", detail: path };
    case "create_directory":
      return { kind: "change", label: "Created folder", detail: path };
    case "bash":
      return {
        kind: "terminal",
        label: "Ran command",
        detail: inlinePreview(firstString(args, ["command", "cmd"])),
      };
    case "thinking":
      return { kind: "think", label: "Reasoned", detail: undefined };
    case "todo_write":
      return { kind: "other", label: "Updated tasks", detail: todoWriteDetail(args, output) };
    case "subagent":
      return {
        kind: "other",
        label: args.agent === "general" ? "Delegated to a subagent" : "Explored with a subagent",
        detail: inlinePreview(firstString(args, ["task"])),
      };
    case "ask_user_question":
      return { kind: "other", label: "Asked you", detail: askDetail(args, output) };
    case "codemode":
      return { kind: "other", label: "Ran a script", detail: scriptToolsDetail(args) };
    case "models.generateImages":
      return { kind: "other", label: "Generated images", detail: firstString(args, ["model"]) };
    case "models.classify":
      return { kind: "other", label: "Classified", detail: firstString(args, ["model"]) };
    case "saveImage":
      return { kind: "change", label: "Saved image", detail: path };
    case "tool_search":
      return { kind: "search", label: "Loaded tools", detail: loadedToolsDetail(args, output) };
    default:
      return { kind: "other", label: humanize(name) || "Used tool", detail: path ?? query };
  }
}

export type WorkGroup =
  | { kind: "actions"; entries: WorkEntry[] }
  | { kind: "content"; entry: WorkEntry };

export type DirEntry = { kind: "dir" | "file"; name: string };
export type FileResult = { path: string; line?: number; preview?: string };

export function parseDirListing(output?: string): DirEntry[] | undefined {
  if (!output) return undefined;
  if (output === "Directory is empty.") return [];
  const entries = output.split("\n").flatMap((line): DirEntry[] => {
    const trimmed = line.trim();
    if (!trimmed || isToolNotice(trimmed)) return [];
    // Older sessions stored `d  path` / `f  path`; current output marks folders with a trailing slash.
    const legacy = /^([df])\s{2,}(\S.*)$/.exec(trimmed);
    const raw = legacy ? legacy[2]!.trim() : trimmed;
    const kind = legacy ? (legacy[1] === "d" ? "dir" : "file") : raw.endsWith("/") ? "dir" : "file";
    const name = raw.split("/").filter(Boolean).pop() ?? raw;
    return [{ kind, name }];
  });
  return entries.length ? entries : undefined;
}

/** Bracketed truncation / continuation notices that tools append after their results. */
function isToolNotice(line: string): boolean {
  return line.startsWith("[") && line.endsWith("]");
}

export function parseToolFileResults(name: string, output?: string): FileResult[] | undefined {
  if (!output) return undefined;
  if (name === "glob") {
    const matches = output
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !isToolNotice(line) && !/^No files matched\b/.test(line))
      .map((path) => ({ path }));
    return matches.length ? matches : [];
  }
  if (name !== "grep") return undefined;
  const matches = output.split("\n").flatMap((line) => {
    const match = /^(.+?):(\d+):\s?(.*)$/.exec(line);
    if (!match) return [];
    return [{ path: match[1]!, line: Number(match[2]), preview: match[3]?.trim() || undefined }];
  });
  if (matches.length) return matches;
  return /^No matches found\b/.test(output) ? [] : undefined;
}

export function splitWorkBurst(
  entries: WorkEntry[],
  live: boolean,
): { featured: WorkEntry[]; grouped: WorkEntry[] } {
  if (!entries.length) return { featured: [], grouped: [] };
  const running = live ? entries.filter((entry) => entry.status === "running") : [];
  if (running.length) {
    const featuredIds = new Set(running.map((entry) => entry.id));
    return {
      featured: running,
      grouped: entries.filter((entry) => !featuredIds.has(entry.id)),
    };
  }
  return {
    featured: [entries[entries.length - 1]!],
    grouped: entries.slice(0, -1),
  };
}

export function groupWorkEntries(entries: WorkEntry[]): WorkGroup[] {
  const groups: WorkGroup[] = [];
  let burst: WorkEntry[] = [];
  const flush = () => {
    if (!burst.length) return;
    groups.push({ kind: "actions", entries: burst });
    burst = [];
  };
  for (const entry of entries) {
    if (entry.type === "tool") {
      burst.push(entry);
      continue;
    }
    flush();
    groups.push({ kind: "content", entry });
  }
  flush();
  return groups;
}

function noticeTurn(message: AgentMessage): ChatTurn {
  const kind = "compaction" as const;
  const text = "summary" in message && typeof message.summary === "string" ? message.summary : "";
  const timestamp = "timestamp" in message ? message.timestamp : Date.now();
  return {
    id: `${kind}-${timestamp}`,
    work: [],
    notice: { kind, text },
    startedAt: timestamp,
    endedAt: timestamp,
  };
}

function projectTurn(allMessages: AgentMessage[], streaming: boolean): ChatTurn {
  const notice = [...allMessages].reverse().find((message) => message.role === "runNotice");
  const messages = allMessages.filter((message) => message.role !== "runNotice");
  const userCandidate = messages.find((message) => message.role === "user");
  const user = userCandidate && !isReminderMessage(userCandidate) ? userCandidate : undefined;
  const parts = flatten(messages);
  let lastWork = -1;
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    if (parts[index]!.kind !== "text") {
      lastWork = index;
      break;
    }
  }

  const work: WorkEntry[] = [];
  const answer: string[] = [];
  const tools = new Map<string, WorkEntry>();

  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    const inWork = lastWork >= 0 && index <= lastWork;
    if (part.kind === "thinking") {
      work.push({
        id: `thinking-${index}`,
        type: "thinking",
        kind: "think",
        name: "thinking",
        label: "Reasoned",
        status: "done",
        output: part.text,
      });
      continue;
    }
    if (part.kind === "tool") {
      const presented = presentTool(part.name, part.args);
      const entry: WorkEntry = {
        id: part.id,
        type: "tool",
        kind: presented.kind,
        name: part.name,
        label: presented.label,
        detail: presented.detail,
        status: "running",
        args: part.args,
      };
      tools.set(part.id, entry);
      work.push(entry);
      continue;
    }
    if (part.kind === "result") {
      const existing = tools.get(part.id);
      if (existing) {
        existing.status = part.error ? "error" : "done";
        existing.output = part.text;
        existing.details = part.details;
        existing.durationMs = part.durationMs;
        existing.images = part.images;
        existing.detail =
          presentTool(part.name, existing.args ?? {}, part.text).detail ?? existing.detail;
      } else {
        const presented = presentTool(part.name, {}, part.text);
        work.push({
          id: part.id,
          type: "tool",
          kind: presented.kind,
          name: part.name,
          label: presented.label,
          detail: presented.detail,
          status: part.error ? "error" : "done",
          output: part.text,
          details: part.details,
          durationMs: part.durationMs,
        });
      }
      continue;
    }
    if (inWork) {
      work.push({
        id: `note-${index}`,
        type: "note",
        kind: "other",
        name: "note",
        label: "Note",
        status: "done",
        output: part.text,
      });
    } else if (part.text.trim()) {
      answer.push(part.text);
    }
  }

  // The stop marker's time ends the turn, so its duration is how long it ran before the stop.
  const lastMessage = allMessages[allMessages.length - 1];
  const visibleAnswer = answer.join("\n\n").trim() || undefined;
  return {
    id: user ? `user-${user.timestamp}` : `turn-${messages[0]?.timestamp ?? 0}`,
    entryId: user && "entryId" in user ? user.entryId : undefined,
    user: user ? userText(user) : undefined,
    userParts: user ? userPartsFromMessage(user.content) : undefined,
    work,
    answer: visibleAnswer,
    error: turnError(messages, work, visibleAnswer, streaming),
    stopped: notice ? true : undefined,
    streaming,
    startedAt: user?.timestamp ?? messages[0]?.timestamp,
    endedAt: lastMessage && "timestamp" in lastMessage ? lastMessage.timestamp : undefined,
  };
}

function turnError(
  messages: AgentMessage[],
  work: WorkEntry[],
  answer: string | undefined,
  streaming: boolean,
): string | undefined {
  if (streaming) return undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role !== "assistant") continue;
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      return (
        message.errorMessage?.trim() ||
        (message.stopReason === "aborted"
          ? "The model request was cancelled."
          : "The model request failed.")
      );
    }
    if (
      (message.stopReason === "stop" || message.stopReason === "length") &&
      !answer &&
      !work.length
    ) {
      return "The model returned an empty response. Try another model, or turn thinking off.";
    }
    break;
  }
  return undefined;
}

type FlatPart =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "tool"; id: string; name: string; args: Record<string, unknown> }
  | {
      kind: "result";
      id: string;
      name: string;
      text: string;
      error: boolean;
      details?: unknown;
      durationMs?: number;
      images?: Array<{ data: string; mimeType: string }>;
    };

function flatten(messages: AgentMessage[]): FlatPart[] {
  const parts: FlatPart[] = [];
  for (const message of messages) {
    if (message.role === "user") continue;
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part.type === "thinking" && part.thinking.trim())
          parts.push({ kind: "thinking", text: part.thinking });
        else if (part.type === "toolCall")
          parts.push({ kind: "tool", id: part.id, name: part.name, args: part.arguments ?? {} });
        else if (part.type === "text" && part.text.trim())
          parts.push({ kind: "text", text: part.text });
      }
      continue;
    }
    if (message.role === "toolResult") {
      parts.push({
        kind: "result",
        id: message.toolCallId,
        name: message.toolName,
        text: toolMessageText(message),
        error: message.isError,
        details:
          message.toolName === "codemode" || message.toolName === "subagent"
            ? message.details
            : undefined,
        durationMs: message.durationMs,
        images:
          message.toolName === "codemode"
            ? message.content.flatMap((part) =>
                part.type === "image" ? [{ data: part.data, mimeType: part.mimeType }] : [],
              )
            : undefined,
      });
    }
  }
  return parts;
}

function mergeActivities(
  turn: ChatTurn,
  activities: ToolActivity[],
  priorWorkIds: Set<string>,
): void {
  for (const activity of activities) {
    const presented = presentTool(activity.name, activity.args);
    const existing = turn.work.find((entry) => entry.id === activity.id);
    if (existing) {
      existing.startedAt = activity.startedAt;
      if (activity.details !== undefined) existing.details = activity.details;
      if (activity.status === "running") existing.status = "running";
      if (activity.status === "error") existing.status = "error";
      if (activity.summary && (!existing.output || existing.status === "running"))
        existing.output = activity.summary;
      // The transcript's own call args are complete; the activity's may be missing or sanitized.
      existing.detail =
        presentTool(activity.name, existing.args ?? activity.args, existing.output).detail ??
        existing.detail;
      continue;
    }
    if (priorWorkIds.has(activity.id)) continue;
    turn.work.push({
      id: activity.id,
      type: "tool",
      kind: presented.kind,
      name: activity.name,
      label: presented.label,
      detail: presented.detail,
      status: activity.status,
      output: activity.summary,
      args: activity.args,
      startedAt: activity.startedAt,
      details: activity.details,
    });
  }
}

function isReminderMessage(message: AgentMessage): boolean {
  return userText(message).trim().startsWith("<system-reminder>");
}

function userText(message: AgentMessage): string {
  if (message.role !== "user") return "";
  if (typeof message.content === "string") return message.content;
  return message.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");
}

function toolMessageText(message: Extract<AgentMessage, { role: "toolResult" }>): string {
  return message.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("")
    .trim();
}

function webSearchDetail(
  args: Record<string, unknown>,
  query?: string,
  output?: string,
): string | undefined {
  const header = output ? /^Web search via (\S+)/.exec(output) : undefined;
  const via = header?.[1];
  if (query && via) return `${query} · ${via}`;
  return query ?? via;
}

function askDetail(args: Record<string, unknown>, output?: string): string | undefined {
  if (output?.startsWith("User declined")) return "Skipped";
  if (output?.startsWith("User has answered")) return "Answered";
  const questions = args.questions;
  if (!Array.isArray(questions) || questions.length === 0) return undefined;
  const headers = questions.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const header = (item as { header?: unknown }).header;
    return typeof header === "string" && header.trim() ? [header.trim()] : [];
  });
  if (headers.length === 1) return headers[0];
  if (headers.length) return `${headers[0]} · ${headers.length} questions`;
  return `${questions.length} question${questions.length === 1 ? "" : "s"}`;
}

function todoWriteDetail(args: Record<string, unknown>, output?: string): string | undefined {
  const summary = output
    ?.split("\n")
    .find((line) => line.trim())
    ?.trim();
  if (summary && !summary.startsWith("#") && !summary.startsWith("warning:"))
    return summary.slice(0, 80);
  const todos = args.todos;
  if (!Array.isArray(todos) || todos.length === 0) return "Cleared";
  return `${todos.length} task${todos.length === 1 ? "" : "s"}`;
}

function fetchTitle(output?: string): string | undefined {
  if (!output) return undefined;
  const first = output.split("\n").find((line) => {
    const trimmed = line.trim();
    return trimmed && !/^https?:\/\//i.test(trimmed) && !trimmed.startsWith("Error:");
  });
  return first?.trim().slice(0, 80);
}

function arrowDetail(from?: string, to?: string): string | undefined {
  return from && to ? `${from} → ${to}` : (from ?? to);
}

function firstString(args: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

export type ScriptCall = {
  name: string;
  args: Record<string, unknown>;
  status: "running" | "waiting" | "ok" | "error" | "cancelled";
  durationMs?: number;
  error?: string;
};

/** The nested calls a codemode script recorded in its details; unknown shapes give none. */
export function scriptCalls(details: unknown): { calls: ScriptCall[]; omitted: number } {
  if (!details || typeof details !== "object") return { calls: [], omitted: 0 };
  const { calls, omitted } = details as { calls?: unknown; omitted?: unknown };
  const statuses = new Set(["running", "waiting", "ok", "error", "cancelled"]);
  const valid = Array.isArray(calls)
    ? calls.flatMap((call): ScriptCall[] => {
        if (!call || typeof call !== "object") return [];
        const { name, args, status, durationMs, error } = call as Record<string, unknown>;
        if (typeof name !== "string" || !statuses.has(String(status))) return [];
        return [
          {
            name,
            args: args && typeof args === "object" ? (args as Record<string, unknown>) : {},
            status: status as ScriptCall["status"],
            durationMs: typeof durationMs === "number" ? durationMs : undefined,
            error: typeof error === "string" ? error : undefined,
          },
        ];
      })
    : [];
  return { calls: valid, omitted: typeof omitted === "number" && omitted > 0 ? omitted : 0 };
}

/**
 * Split a codemode result ("Script completed|failed", wall time, "Output:", then the output and
 * any "Script error:") into what the work log shows. A result without that header (the harness
 * stopped the call, or the script was rejected before it ran) is all error when the call failed.
 */
export function parseScriptResult(
  text: string | undefined,
  failed = false,
): { output?: string; error?: string; wallTimeMs?: number } {
  const value = (text ?? "").replace(/<\/?harness>/g, "").trim();
  const header = /^Script (?:completed|failed)\nWall time ([\d.]+) seconds\nOutput:\n?/.exec(value);
  if (!header) {
    const cleaned = value.replace(/^\[error\]\s*/m, "").trim();
    return failed ? { error: cleaned || undefined } : { output: cleaned || undefined };
  }
  const body = value.slice(header[0].length);
  const marker = body.lastIndexOf("Script error:\n");
  const output = (marker >= 0 ? body.slice(0, marker) : body).trim();
  // The model gets a summary of the calls made before the failure; the work log lists them.
  const error =
    marker >= 0
      ? body
          .slice(marker + "Script error:\n".length)
          .replace(
            /\n*(?:Tool calls made before the failure \(they are not undone\): .*|No tool calls were made\.)$/,
            "",
          )
          .trim()
      : undefined;
  return {
    output: output || undefined,
    error: error || undefined,
    wallTimeMs: Math.round(Number(header[1]) * 1_000),
  };
}

/** The tools a `tool_search` call loaded, or its query while it runs or when nothing matched. */
function loadedToolsDetail(args: Record<string, unknown>, output?: string): string | undefined {
  const loaded = [...(output ?? "").matchAll(/^- ([\w-]+):/gm)].map((match) => match[1]);
  return loaded.length ? loaded.join(", ") : inlinePreview(firstString(args, ["query"]));
}

/** The tools a script calls, in order of first use: "read, grep". */
function scriptToolsDetail(args: Record<string, unknown>): string | undefined {
  const code = firstString(args, ["code"]);
  if (!code) return undefined;
  const names = new Set<string>();
  for (const match of code.matchAll(
    /\b(?:tools\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*["']([^"']+)["']\s*\])|(models\.[A-Za-z]+|saveImage)\s*\()/g,
  ))
    names.add(match[1] ?? match[2] ?? match[3]!);
  return names.size
    ? [...names].join(", ")
    : inlinePreview(code.replace(/^\/\/ @options:.*$/m, ""));
}

function inlinePreview(value: string | undefined): string | undefined {
  return value?.replace(/\s+/g, " ").trim() || undefined;
}

export function splitReadOutput(output?: string): { body: string; notice?: string } {
  if (!output) return { body: "" };
  const leading =
    /^\[((?:Showing lines |\d+ more lines in file|Line \d+ exceeds)[^\]]*)\]\n\n/.exec(output);
  if (leading) return { body: output.slice(leading[0].length), notice: leading[1] };
  const trailing =
    /\n\n\[((?:Showing lines |\d+ more lines in file|Line \d+ exceeds)[^\]]*)\]\s*$/.exec(output);
  if (trailing) return { body: output.slice(0, trailing.index), notice: trailing[1] };
  return { body: output };
}

function readDetail(
  path: string | undefined,
  args: Record<string, unknown>,
  output?: string,
): string | undefined {
  if (!path) return undefined;
  const showing = /Showing lines (\d+)-(\d+) of (\d+)/.exec(output ?? "");
  if (showing) return `${path}:${showing[1]}-${showing[2]} of ${showing[3]}`;
  const offset = asPositiveInt(args.offset);
  const limit = asPositiveInt(args.limit);
  if (offset === undefined && limit === undefined) return path;
  const start = offset ?? 1;
  return limit === undefined ? `${path}:${start}` : `${path}:${start}-${start + limit - 1}`;
}

function asPositiveInt(value: unknown): number | undefined {
  const number =
    typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isFinite(number) || number < 1) return undefined;
  return Math.floor(number);
}

function humanize(value: string): string {
  const leaf = value.split(/[.:/]/).pop() ?? value;
  const words = leaf.replace(/[_-]+/g, " ").trim();
  return words ? `${words[0]!.toUpperCase()}${words.slice(1)}` : "";
}
