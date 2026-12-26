import {
  Bot,
  Braces,
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Eye,
  File,
  Folder,
  FolderOpen,
  FolderPlus,
  Globe,
  Image as ImageIcon,
  ListPlus,
  LoaderCircle,
  Minus,
  Pencil,
  Scale,
  Search,
  ShieldQuestion,
  Sparkles,
  Square,
  SquareTerminal,
  Trash2,
  Wrench,
  X,
} from "lucide-preact";
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { Collapse, RotateIcon } from "./Collapse";
import { Markdown } from "./markdown";
import { ErrorNotice } from "./ErrorNotice";
import type { WorkspaceInfo } from "../core/types";
import type { SubagentDetails } from "../session/subagents";
import { openCustomTab } from "../platform/authTab";
import { openWorkspaceFile } from "../platform/editorNavigation";
import { loadDiffViewRuntime } from "../platform/pluginAssets";
import { editPairs } from "../tools/textEdits";
import { parseWebSearchOutput } from "../tools/web/format";
import {
  formatWorkDuration,
  groupWorkEntries,
  parseDirListing,
  parseToolFileResults,
  parseScriptResult,
  presentTool,
  scriptCalls,
  splitWorkBurst,
  turnDurationMs,
  type ChatTurn,
  type DirEntry,
  type FileResult,
  type ToolKind,
  type WorkEntry,
} from "./transcript";

/** Survives WorkLog remounts when a stream tick rebuilds the turn tree. */
const workRowOpen = new Map<string, boolean>();

/** Stops one running tool call (a subagent or a script) without stopping the run. */
type StopTool = (callId: string) => void;

export function WorkLog({
  turn,
  workspace,
  onStopTool,
}: {
  turn: ChatTurn;
  workspace?: WorkspaceInfo;
  onStopTool?: StopTool;
}) {
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (turn.streaming) setExpanded(false);
  }, [turn.streaming]);

  if (!turn.work.length) return null;

  const groups = groupWorkEntries(turn.work);
  const duration = turnDurationMs(turn);
  const body = (
    <div class={turn.streaming ? "work-stream" : "work-list"}>
      {groups.map((group, index) =>
        group.kind === "content" ? (
          <WorkContent
            key={group.entry.id}
            turnId={turn.id}
            entry={group.entry}
            workspace={workspace}
            onStopTool={onStopTool}
          />
        ) : (
          <WorkBurst
            key={`burst-${group.entries[0]?.id ?? index}`}
            turnId={turn.id}
            entries={group.entries}
            workspace={workspace}
            live={turn.streaming}
            onStopTool={onStopTool}
          />
        ),
      )}
    </div>
  );

  if (turn.streaming) return body;

  return (
    <section class="work-log settled" aria-label="Work log">
      <button
        type="button"
        class="work-summary"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        <span>
          {duration === undefined ? "Worked" : `Worked for ${formatWorkDuration(duration)}`}
          {turn.stopped && <span class="work-stopped"> · Stopped</span>}
        </span>
        <RotateIcon open={expanded} class="work-chevron">
          <ChevronRight size={14} strokeWidth={2} />
        </RotateIcon>
      </button>
      <Collapse open={expanded}>{body}</Collapse>
    </section>
  );
}

export function WorkingIndicator({ startedAt, label }: { startedAt?: number; label?: string }) {
  const labelRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const started =
      typeof startedAt === "number" && Number.isFinite(startedAt) ? startedAt : Date.now();
    const update = () => {
      if (!labelRef.current) return;
      const seconds = Math.max(0, Math.floor((Date.now() - started) / 1_000));
      const elapsed = seconds > 0 ? formatWorkDuration(seconds * 1_000) : "";
      if (label) labelRef.current.textContent = elapsed ? `${label} · ${elapsed}` : label;
      else labelRef.current.textContent = elapsed ? `Working for ${elapsed}` : "Working";
    };
    update();
    const timer = window.setInterval(update, 1_000);
    return () => window.clearInterval(timer);
  }, [startedAt, label]);
  return (
    <div class="typing" aria-live="polite">
      <span class="work-dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      <span ref={labelRef} class="shimmer-text">
        {label || "Working"}
      </span>
    </div>
  );
}

/**
 * Live seconds since a tool call started. Hidden for the first two seconds so quick calls
 * don't flash a timer; ticks its own text so the turn tree doesn't re-render every second.
 */
function Elapsed({ since, prefix = "" }: { since?: number; prefix?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (typeof since !== "number" || !Number.isFinite(since)) return;
    const update = () => {
      if (!ref.current) return;
      const seconds = Math.floor((Date.now() - since) / 1_000);
      ref.current.textContent =
        seconds >= 2 ? `${prefix}${formatWorkDuration(seconds * 1_000)}` : "";
    };
    update();
    const timer = window.setInterval(update, 1_000);
    return () => window.clearInterval(timer);
  }, [since, prefix]);
  if (typeof since !== "number") return null;
  return <span ref={ref} class="work-elapsed" />;
}

function WorkBurst({
  turnId,
  entries,
  workspace,
  live,
  onStopTool,
}: {
  turnId: string;
  entries: WorkEntry[];
  workspace?: WorkspaceInfo;
  live?: boolean;
  onStopTool?: StopTool;
}) {
  const [showPrevious, setShowPrevious] = useState(false);
  const { featured, grouped } = splitWorkBurst(entries, Boolean(live));
  if (!featured.length) return null;
  return (
    <div class="work-burst">
      <Collapse open={showPrevious}>
        {grouped.map((entry) => (
          <WorkRow
            key={entry.id}
            turnId={turnId}
            entry={entry}
            workspace={workspace}
            onStopTool={onStopTool}
          />
        ))}
      </Collapse>
      {featured.map((entry) => (
        <WorkRow
          key={entry.id}
          turnId={turnId}
          entry={entry}
          workspace={workspace}
          onStopTool={onStopTool}
        />
      ))}
      {grouped.length > 0 && (
        <button
          type="button"
          class="work-more"
          aria-expanded={showPrevious}
          onClick={() => setShowPrevious((value) => !value)}
        >
          <RotateIcon open={showPrevious} degrees={180} class="work-more-icon">
            <ChevronDown size={14} strokeWidth={2} />
          </RotateIcon>
          <span>
            {showPrevious
              ? "Show fewer tool calls"
              : `+${grouped.length} previous tool ${grouped.length === 1 ? "call" : "calls"}`}
          </span>
        </button>
      )}
    </div>
  );
}

function WorkContent({
  turnId,
  entry,
  workspace,
  onStopTool,
}: {
  turnId: string;
  entry: WorkEntry;
  workspace?: WorkspaceInfo;
  onStopTool?: StopTool;
}) {
  if (entry.type === "note")
    return (
      <div class="work-note">
        <Markdown text={entry.output ?? ""} workspace={workspace} />
      </div>
    );
  return <WorkRow turnId={turnId} entry={entry} workspace={workspace} onStopTool={onStopTool} />;
}

function WorkRow({
  turnId,
  entry,
  workspace,
  onStopTool,
}: {
  turnId: string;
  entry: WorkEntry;
  workspace?: WorkspaceInfo;
  onStopTool?: StopTool;
}) {
  if (entry.name === "subagent")
    return <SubagentCard turnId={turnId} entry={entry} workspace={workspace} onStop={onStopTool} />;
  if (entry.name === "codemode")
    return <ScriptCard turnId={turnId} entry={entry} workspace={workspace} onStop={onStopTool} />;
  return <ToolRow turnId={turnId} entry={entry} workspace={workspace} />;
}

/**
 * A subagent call as a two-line row: its kind and task, then live progress or how it ended.
 * Stop ends only this subagent. Tapping shows the full task and, once done, its report.
 */
function SubagentCard({
  turnId,
  entry,
  workspace,
  onStop,
}: {
  turnId: string;
  entry: WorkEntry;
  workspace?: WorkspaceInfo;
  onStop?: StopTool;
}) {
  const key = `${turnId}:${entry.id}`;
  const [open, setOpen] = useState(() => workRowOpen.get(key) ?? false);
  const [stopping, setStopping] = useState(false);
  const running = entry.status === "running";
  const agent = entry.args?.agent === "general" ? "General" : "Explore";
  const task = typeof entry.args?.task === "string" ? entry.args.task : (entry.detail ?? "");
  const state = running ? "Working" : subagentState(entry);
  const details =
    entry.details && typeof entry.details === "object"
      ? (entry.details as SubagentDetails)
      : undefined;
  const modelId = typeof details?.modelId === "string" ? details.modelId : undefined;
  const modelLabel = modelId
    ? `${typeof details?.providerId === "string" ? `${details.providerId}/` : ""}${modelId}`
    : undefined;
  const thinkingLevel =
    typeof details?.thinkingLevel === "string" ? details.thinkingLevel : undefined;
  const thinkingNotice =
    typeof details?.thinkingNotice === "string" ? details.thinkingNotice : undefined;
  const report = state === "Done" ? entry.output?.trim() : undefined;
  // Pi wraps tool failures in a <harness> block; a stop needs no reason, a failure a short one.
  const failure =
    state === "Failed"
      ? entry.output
          ?.replace(/<\/?harness>/g, "")
          .replace(/^\[error\]\s*/m, "")
          .trim()
      : undefined;
  const meta = running
    ? [entry.output || "Starting", modelLabel].filter(Boolean).join(" · ")
    : [state, modelLabel, took(entry.durationMs)].filter(Boolean).join(" · ");
  const toggle = () =>
    setOpen((current) => {
      workRowOpen.set(key, !current);
      return !current;
    });
  return (
    <div class={`agent-run ${entry.status}`}>
      <div class="agent-run-row">
        <button type="button" class="agent-run-toggle" aria-expanded={open} onClick={toggle}>
          <span class="agent-run-icon" aria-hidden="true">
            {running ? (
              <LoaderCircle class="work-spin" size={14} strokeWidth={2.4} />
            ) : (
              <Bot size={14} strokeWidth={2} />
            )}
          </span>
          <span class="agent-run-text">
            <span class="agent-run-title">
              <span class="agent-run-kind">{agent}</span>
              <span class="agent-run-task">{task.split("\n")[0]}</span>
            </span>
            <span class="agent-run-meta">
              {meta}
              {running && <Elapsed since={entry.startedAt} prefix=" · " />}
            </span>
          </span>
          <RotateIcon open={open} class="work-row-chevron">
            <ChevronRight size={14} strokeWidth={2} />
          </RotateIcon>
        </button>
        {running && onStop && (
          <button
            type="button"
            class="agent-run-stop"
            disabled={stopping}
            onClick={() => {
              setStopping(true);
              onStop(entry.id);
            }}
          >
            <Square size={11} strokeWidth={2.6} aria-hidden="true" />
            {stopping ? "Stopping" : "Stop"}
          </button>
        )}
      </div>
      <Collapse open={open}>
        <div class="agent-run-body">
          <p class="agent-run-fulltask">{task}</p>
          {modelLabel && (
            <p class="agent-run-model">
              Model: {modelLabel}
              {thinkingLevel ? ` · Thinking ${thinkingLevel}` : ""}
            </p>
          )}
          {thinkingNotice && (
            <p class="custom-model-warning config-warning" role="status">
              {thinkingNotice}
            </p>
          )}
          {report && (
            <div class="agent-run-report">
              <Markdown text={report} workspace={workspace} />
            </div>
          )}
          {failure && <p class="agent-run-failure">{failure}</p>}
        </div>
      </Collapse>
    </div>
  );
}

/**
 * A codemode script as a two-line row: the tools it calls, then the call in progress or how it
 * ended. Opening it lists every nested call with its result and time, the script's output, and
 * the script itself on request.
 */
function ScriptCard({
  turnId,
  entry,
  workspace,
  onStop,
}: {
  turnId: string;
  entry: WorkEntry;
  workspace?: WorkspaceInfo;
  onStop?: StopTool;
}) {
  const key = `${turnId}:${entry.id}`;
  const [open, setOpen] = useState(() => workRowOpen.get(key) ?? entry.status === "error");
  const [showCode, setShowCode] = useState(false);
  const [stopping, setStopping] = useState(false);
  const running = entry.status === "running";
  const { calls, omitted } = scriptCalls(entry.details);
  const result = running ? undefined : parseScriptResult(entry.output, entry.status === "error");
  const code = stringArg(entry.args, "code");
  const awaiting = calls.find((call) => call.status === "waiting");
  const current = awaiting ?? [...calls].reverse().find((call) => call.status === "running");
  const stopped = !running && entry.status === "error" && /\babort/i.test(entry.output ?? "");
  const durationMs = entry.durationMs ?? result?.wallTimeMs;
  const callCount = calls.length + omitted;
  const meta = running
    ? awaiting
      ? `Waiting for approval · ${callLine(awaiting.name, awaiting.args)}`
      : current
        ? callLine(current.name, current.args)
        : callCount
          ? `${callCount} call${callCount === 1 ? "" : "s"}`
          : "Starting"
    : [
        stopped ? "Stopped" : entry.status === "error" ? "Failed" : undefined,
        callCount ? `${callCount} call${callCount === 1 ? "" : "s"}` : "No tool calls",
        durationMs !== undefined ? formatCallDuration(durationMs) : undefined,
      ]
        .filter(Boolean)
        .join(" · ");
  const toggle = () =>
    setOpen((value) => {
      workRowOpen.set(key, !value);
      return !value;
    });
  return (
    <div class={`agent-run script-run ${entry.status}${running && awaiting ? " awaiting" : ""}`}>
      <div class="agent-run-row">
        <button type="button" class="agent-run-toggle" aria-expanded={open} onClick={toggle}>
          <span class="agent-run-icon" aria-hidden="true">
            {running && awaiting ? (
              <ShieldQuestion size={14} strokeWidth={2} />
            ) : running ? (
              <LoaderCircle class="work-spin" size={14} strokeWidth={2.4} />
            ) : (
              <Braces size={14} strokeWidth={2} />
            )}
          </span>
          <span class="agent-run-text">
            <span class="agent-run-title">
              <span class="agent-run-kind">Script</span>
              <span class="agent-run-task">{scriptTools(calls) || entry.detail}</span>
            </span>
            <span class="agent-run-meta">
              {meta}
              {running && <Elapsed since={entry.startedAt} prefix=" · " />}
            </span>
          </span>
          <RotateIcon open={open} class="work-row-chevron">
            <ChevronRight size={14} strokeWidth={2} />
          </RotateIcon>
        </button>
        {running && onStop && (
          <button
            type="button"
            class="agent-run-stop"
            disabled={stopping}
            onClick={() => {
              setStopping(true);
              onStop(entry.id);
            }}
          >
            <Square size={11} strokeWidth={2.6} aria-hidden="true" />
            {stopping ? "Stopping" : "Stop"}
          </button>
        )}
      </div>
      <Collapse open={open}>
        <div class="agent-run-body script-body">
          {calls.length > 0 && (
            <ul class="script-calls">
              {calls.map((call, index) => {
                const presented = presentTool(call.name, call.args);
                // Labels are past tense ("Wrote file"); a call that did not finish shows its tool.
                const label = call.status === "ok" ? presented.label : call.name;
                return (
                  <li class={`script-call ${call.status}`} key={index}>
                    <span class="script-call-status" aria-label={call.status}>
                      {call.status === "running" ? (
                        <LoaderCircle class="work-spin" size={11} strokeWidth={2.6} />
                      ) : call.status === "waiting" ? (
                        <ShieldQuestion size={11} strokeWidth={2.4} />
                      ) : call.status === "ok" ? (
                        <Check size={11} strokeWidth={2.6} />
                      ) : call.status === "error" ? (
                        <X size={11} strokeWidth={2.6} />
                      ) : (
                        <Minus size={11} strokeWidth={2.6} />
                      )}
                    </span>
                    <span class={`work-kind ${presented.kind}`} aria-hidden="true">
                      {kindIcon(presented.kind, call.name)}
                    </span>
                    <span class="script-call-text">
                      <span class="script-call-line">
                        <span class={`script-call-label${call.status === "ok" ? "" : " is-tool"}`}>
                          {label}
                        </span>
                        {presented.detail && (
                          <span class="script-call-detail">{presented.detail}</span>
                        )}
                      </span>
                      {call.status === "waiting" && (
                        <span class="script-call-note">Waiting for your approval</span>
                      )}
                      {call.error && <span class="script-call-error">{call.error}</span>}
                    </span>
                    {call.durationMs !== undefined && (
                      <span class="script-call-time">{formatCallDuration(call.durationMs)}</span>
                    )}
                  </li>
                );
              })}
              {omitted > 0 && (
                <li class="script-call more">
                  {omitted} more call{omitted === 1 ? "" : "s"}
                </li>
              )}
            </ul>
          )}
          {result?.output && (
            <section class="script-section">
              <p class="work-io-label">Output</p>
              <pre class="work-body script-output">{readableOutput(result.output)}</pre>
            </section>
          )}
          {entry.images && entry.images.length > 0 && (
            <div class="script-images">
              {entry.images.slice(0, 8).map((image, index) => (
                <img
                  key={index}
                  src={`data:${image.mimeType};base64,${image.data}`}
                  alt={`Image ${index + 1} from the script`}
                  loading="lazy"
                />
              ))}
            </div>
          )}
          {result?.error && (
            <section class="script-section">
              <p class="work-io-label">{stopped ? "Stopped" : "Error"}</p>
              <pre class="work-body script-error">{result.error}</pre>
            </section>
          )}
          {code && (
            <section class="script-section">
              <button
                type="button"
                class="script-code-toggle"
                aria-expanded={showCode}
                onClick={() => setShowCode((value) => !value)}
              >
                <RotateIcon open={showCode} class="work-row-chevron">
                  <ChevronRight size={12} strokeWidth={2} />
                </RotateIcon>
                {showCode ? "Hide script" : `Show script · ${lineCount(code)}`}
              </button>
              <Collapse open={showCode}>
                <div class="script-code">
                  <Markdown text={codeFence(code)} workspace={workspace} />
                </div>
              </Collapse>
            </section>
          )}
        </div>
      </Collapse>
    </div>
  );
}

/** "read ×3 · grep": the tools a script called, in first-call order. */
function scriptTools(calls: readonly { name: string }[]): string {
  const counts = new Map<string, number>();
  for (const call of calls) counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
  return [...counts].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name)).join(" · ");
}

/** A script that returned one JSON value reads better indented. */
function readableOutput(output: string): string {
  if (output.length > 200_000 || !/^[[{]/.test(output)) return output;
  try {
    return JSON.stringify(JSON.parse(output), null, 2);
  } catch {
    return output;
  }
}

/** The call in progress, by tool name: it may still be waiting for approval. */
function callLine(name: string, args: Record<string, unknown>): string {
  const detail = presentTool(name, args).detail;
  return detail ? `${name} ${detail}` : name;
}

/** A finished step's recorded run time, shown from one second up so quick steps stay quiet. */
function took(ms: number | undefined): string | undefined {
  return ms !== undefined && ms >= 1_000 ? formatCallDuration(ms) : undefined;
}

function formatCallDuration(ms: number): string {
  if (ms < 1_000) return `${Math.max(0, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  return formatWorkDuration(ms);
}

function lineCount(code: string): string {
  const lines = code.trimEnd().split("\n").length;
  return `${lines} line${lines === 1 ? "" : "s"}`;
}

/** A fence longer than any backtick run in the code, so the code cannot close it. */
function codeFence(code: string): string {
  const longestRun = Math.max(0, ...[...code.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}js\n${code}\n${fence}`;
}

function subagentState(entry: WorkEntry): string {
  if (entry.status === "running") return "Working";
  if (entry.status !== "error") return "Done";
  // Pi's result for a stopped call says the tool was aborted.
  return /\babort/i.test(entry.output ?? "") ? "Stopped" : "Failed";
}

function ToolRow({
  turnId,
  entry,
  workspace,
}: {
  turnId: string;
  entry: WorkEntry;
  workspace?: WorkspaceInfo;
}) {
  const key = `${turnId}:${entry.id}`;
  const [open, setOpen] = useState(() => workRowOpen.get(key) ?? entry.status === "error");
  useEffect(() => {
    setOpen(workRowOpen.get(key) ?? entry.status === "error");
  }, [key, entry.status]);
  const listing = entry.kind === "list" ? parseDirListing(entry.output) : undefined;
  const fileResults = parseToolFileResults(entry.name, entry.output);
  const webSearch = entry.name === "web_search" ? parseWebSearchOutput(entry.output) : undefined;
  const path = toolPath(entry);
  const directFileAction =
    entry.type === "tool" &&
    entry.name === "read" &&
    entry.status !== "error" &&
    Boolean(path && workspace);
  const hasBody =
    entry.type === "tool"
      ? hasToolBody(entry, listing, fileResults, webSearch)
      : Boolean(entry.output);
  const toggle = () => {
    setOpen((current) => {
      const next = !current;
      workRowOpen.set(key, next);
      return next;
    });
  };
  const summary = (tail?: ComponentChildren) => (
    <>
      <span
        class={`work-kind ${entry.kind} ${entry.status}${entry.name === "todo_write" ? " plan" : ""}${entry.name === "ask_user_question" ? " ask" : ""}`}
        aria-hidden="true"
      >
        {kindIcon(entry.kind, entry.name)}
      </span>
      <strong>{entry.label}</strong>
      {entry.detail && <span class="work-detail">{entry.detail}</span>}
      {entry.status === "running" ? (
        <span class="work-live">
          <Elapsed since={entry.startedAt} />
          <LoaderCircle class="work-spin" size={12} strokeWidth={2.4} aria-hidden="true" />
        </span>
      ) : took(entry.durationMs) ? (
        <span class="work-tail">
          <span class="work-took" title="How long this step ran">
            {took(entry.durationMs)}
          </span>
          {tail}
        </span>
      ) : (
        tail
      )}
    </>
  );
  if (directFileAction && path) {
    return (
      <div class={`work-row ${entry.status}`}>
        <button
          type="button"
          class="work-row-toggle work-file-action"
          onClick={() => openWorkspaceFile(path, workspace)}
          title={`Open ${path} in editor`}
        >
          {summary(
            <ExternalLink class="work-tail-icon" size={12} strokeWidth={2} aria-hidden="true" />,
          )}
        </button>
      </div>
    );
  }
  if (!hasBody)
    return (
      <div class={`work-row ${entry.status}`}>
        <div class="work-row-toggle">{summary()}</div>
      </div>
    );
  return (
    <div class={`work-row ${entry.status}${open ? " open" : ""}`}>
      <button type="button" class="work-row-toggle" aria-expanded={open} onClick={toggle}>
        {summary(
          <RotateIcon open={open} class="work-row-chevron">
            <ChevronRight size={12} strokeWidth={2} />
          </RotateIcon>,
        )}
      </button>
      <Collapse open={open}>
        {entry.type === "tool" ? (
          <ToolBody
            entry={entry}
            listing={listing}
            fileResults={fileResults}
            webSearch={webSearch}
            workspace={workspace}
          />
        ) : (
          <div class="work-prose">
            <Markdown text={entry.output ?? ""} workspace={workspace} />
          </div>
        )}
      </Collapse>
    </div>
  );
}

function ToolBody({
  entry,
  listing,
  fileResults,
  webSearch,
  workspace,
}: {
  entry: WorkEntry;
  listing: DirEntry[] | undefined;
  fileResults: FileResult[] | undefined;
  webSearch: ReturnType<typeof parseWebSearchOutput>;
  workspace?: WorkspaceInfo;
}) {
  if (entry.status === "error") return <ToolError output={entry.output} />;
  if (entry.kind === "change") return <ChangeBody entry={entry} workspace={workspace} />;
  if (listing)
    return (
      <DirListing
        entries={listing}
        empty={entry.output === "Directory is empty."}
        basePath={stringArg(entry.args, "path")}
        workspace={workspace}
      />
    );
  if (fileResults) return <FileResults entries={fileResults} workspace={workspace} />;
  if (webSearch) return <WebSearchBody parsed={webSearch} />;
  if (entry.name === "fetch_content")
    return (
      <div class="work-prose">
        <Markdown text={entry.output ?? ""} workspace={workspace} />
      </div>
    );
  if (entry.name === "todo_write" || entry.name === "ask_user_question")
    return <pre class="work-body">{entry.output}</pre>;
  if (entry.kind === "terminal") return <TerminalBody output={entry.output} />;
  return <GenericToolBody entry={entry} />;
}

function hasToolBody(
  entry: WorkEntry,
  listing: DirEntry[] | undefined,
  fileResults: FileResult[] | undefined,
  webSearch: ReturnType<typeof parseWebSearchOutput>,
): boolean {
  if (entry.status === "error") return true;
  if (entry.name === "read") return false;
  if (entry.name === "todo_write" || entry.name === "ask_user_question")
    return Boolean(entry.output);
  if (entry.kind === "change") return Boolean(changeInput(entry));
  if (listing || fileResults || webSearch) return true;
  return Boolean(entry.output || (entry.args && Object.keys(entry.args).length));
}

function DirListing({
  entries,
  empty,
  basePath,
  workspace,
}: {
  entries: DirEntry[];
  empty: boolean;
  basePath?: string;
  workspace?: WorkspaceInfo;
}) {
  if (empty || !entries.length) return <div class="dir-list empty">Folder is empty</div>;
  return (
    <ul class="dir-list">
      {entries.map((entry) => (
        <li
          class={`dir-entry ${entry.kind === "dir" ? "is-folder" : "is-doc"}`}
          key={`${entry.kind}:${entry.name}`}
        >
          {entry.kind === "dir" ? (
            <>
              <Folder size={14} strokeWidth={2} aria-hidden="true" />
              <span class="dir-name">{entry.name}</span>
            </>
          ) : (
            <button
              type="button"
              class="tool-file-link"
              onClick={() => openWorkspaceFile(joinPath(basePath, entry.name), workspace)}
            >
              <File size={14} strokeWidth={2} aria-hidden="true" />
              <span class="dir-name">{entry.name}</span>
              <ExternalLink size={11} strokeWidth={2} aria-hidden="true" />
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}

function FileResults({ entries, workspace }: { entries: FileResult[]; workspace?: WorkspaceInfo }) {
  if (!entries.length) return <div class="tool-empty">No matches found</div>;
  return (
    <ul class="file-results">
      {entries.map((entry, index) => (
        <li key={`${entry.path}:${entry.line ?? 0}:${index}`}>
          <button
            type="button"
            class="file-result-link"
            onClick={() => openWorkspaceFile(entry.path, workspace)}
          >
            <span class="file-result-location">
              <File size={13} strokeWidth={2} aria-hidden="true" />
              {entry.path}
              {entry.line ? <b>:{entry.line}</b> : null}
            </span>
            {entry.preview && <span class="file-result-preview">{entry.preview}</span>}
            <ExternalLink class="file-result-open" size={11} strokeWidth={2} aria-hidden="true" />
          </button>
        </li>
      ))}
    </ul>
  );
}

function ChangeBody({ entry, workspace }: { entry: WorkEntry; workspace?: WorkspaceInfo }) {
  const input = changeInput(entry);
  if (!input) return <GenericToolBody entry={entry} />;
  return (
    <div class="change-card">
      <div class="change-card-head">
        <span>{entry.name === "edit" ? "Edit preview" : "Written contents"}</span>
        <button
          type="button"
          class="change-open-file"
          onClick={() => openWorkspaceFile(input.path, workspace)}
          title={`Open ${input.path} in editor`}
        >
          <span>{input.path}</span>
          <ExternalLink size={11} strokeWidth={2} aria-hidden="true" />
        </button>
      </div>
      <CodeMirrorDiff
        path={input.path}
        oldContents={input.oldContents}
        newContents={input.newContents}
      />
    </div>
  );
}

function CodeMirrorDiff({
  path,
  oldContents,
  newContents,
}: {
  path: string;
  oldContents: string;
  newContents: string;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  useEffect(() => {
    let disposed = false;
    let cleanUp: (() => void) | undefined;
    setState("loading");
    void loadDiffViewRuntime()
      .then((runtime) => {
        if (disposed || !hostRef.current) return;
        cleanUp = runtime.mount(hostRef.current, { path, oldContents, newContents });
        setState("ready");
      })
      .catch(() => {
        if (!disposed) setState("error");
      });
    return () => {
      disposed = true;
      cleanUp?.();
    };
  }, [path, oldContents, newContents]);
  return (
    <div class={`code-diff ${state}`}>
      {state === "loading" && (
        <div class="diff-status">
          <LoaderCircle class="work-spin" size={13} strokeWidth={2.4} /> Loading diff…
        </div>
      )}
      {state === "error" && <div class="diff-status error">Diff preview unavailable</div>}
      <div ref={hostRef} class="code-diff-host" />
    </div>
  );
}

function TerminalBody({ output }: { output?: string }) {
  return (
    <pre class={`terminal-output${output ? "" : " empty"}`}>
      {output || "Command finished with no output."}
    </pre>
  );
}

function ToolError({ output }: { output?: string }) {
  return (
    <ErrorNotice
      title="Tool failed"
      message={output || "The tool failed without an error message."}
    />
  );
}

function GenericToolBody({ entry }: { entry: WorkEntry }) {
  const hasArgs = Boolean(entry.args && Object.keys(entry.args).length);
  return (
    <div class="work-io generic-tool-io">
      {hasArgs && <pre class="work-input-body">{formatArgs(entry.args ?? {})}</pre>}
      {entry.output && <pre class="work-body">{entry.output}</pre>}
    </div>
  );
}

function WebSearchBody({
  parsed,
}: {
  parsed: NonNullable<ReturnType<typeof parseWebSearchOutput>>;
}) {
  return (
    <div class="web-search">
      {parsed.answer && <p class="web-search-answer">{parsed.answer}</p>}
      <ol class="web-sources">
        {parsed.results.map((result) => (
          <li class="web-source" key={result.url}>
            <button
              type="button"
              class="web-source-link"
              onClick={() => void openCustomTab(result.url).catch(() => undefined)}
            >
              <span class="web-source-title">{result.title}</span>
              <small>{hostOf(result.url)}</small>
            </button>
            {result.snippet && <p>{result.snippet}</p>}
          </li>
        ))}
      </ol>
    </div>
  );
}

function changeInput(
  entry: WorkEntry,
): { path: string; oldContents: string; newContents: string } | undefined {
  const path = toolPath(entry);
  if (!path) return undefined;
  if (entry.name === "edit") {
    const pairs = editPairs(entry.args);
    if (!pairs.length) return undefined;
    return {
      path,
      oldContents: pairs.map((pair) => pair.oldText).join("\n\n"),
      newContents: pairs.map((pair) => pair.newText).join("\n\n"),
    };
  }
  if (entry.name === "write") {
    const newContents = stringArg(entry.args, "content");
    if (newContents === undefined) return undefined;
    return { path, oldContents: "", newContents };
  }
  return undefined;
}

function toolPath(entry: WorkEntry): string | undefined {
  return stringArg(entry.args, "path", "file_path", "filePath", "filename", "target");
}

function stringArg(
  args: Record<string, unknown> | undefined,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const value = args?.[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function joinPath(base: string | undefined, name: string): string {
  const cleanBase =
    base
      ?.trim()
      .replace(/^\.\/?$/, "")
      .replace(/\/$/, "") ?? "";
  return cleanBase ? `${cleanBase}/${name}` : name;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

function kindIcon(kind: ToolKind, name?: string) {
  const props = { size: 13, strokeWidth: 2 } as const;
  if (name === "todo_write") return <ListPlus {...props} />;
  if (name === "ask_user_question") return <AskIcon />;
  if (name === "delete_path") return <Trash2 {...props} />;
  if (name === "models.generateImages" || name === "saveImage") return <ImageIcon {...props} />;
  if (name === "models.classify") return <Scale {...props} />;
  if (name === "create_directory") return <FolderPlus {...props} />;
  switch (kind) {
    case "read":
      return <Eye {...props} />;
    case "change":
      return <Pencil {...props} />;
    case "search":
      return <Search {...props} />;
    case "web":
      return <Globe {...props} />;
    case "list":
      return <FolderOpen {...props} />;
    case "terminal":
      return <SquareTerminal {...props} />;
    case "think":
      return <Sparkles {...props} />;
    default:
      return <Wrench {...props} />;
  }
}

function AskIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M9.6 9.6a2.4 2.4 0 1 1 3.3 2.2c-.8.4-1.4 1-1.4 1.8" />
      <path d="M12 17.2h.01" />
    </svg>
  );
}

function formatArgs(args: Record<string, unknown>): string {
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
}
