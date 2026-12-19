import {
  ArrowDownToLine,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Ellipsis,
  Folder,
  GitFork,
  Pencil,
  Plus,
  RotateCcw,
  Settings as SettingsIcon,
  Trash2,
  X,
} from "lucide-preact";
import type { Model } from "@earendil-works/pi-ai";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { AgentController, CommandPanelData } from "../app/agentController";
import type { ComposerRequest } from "../app/agentActions";
import type { Mailbox } from "../core/events";
import { PERMISSION_MODES } from "../core/schema";
import type {
  ChatSummary,
  MutationDecision,
  MutationRequest,
  ProviderId,
  PublicAgentState,
  SubagentModelConfig,
  SubagentModelSettings,
  SubagentProfileId,
  WorkspaceInfo,
} from "../core/types";
import {
  modelAllowsTools,
  parseCustomModelOverrides,
  parseModelIdList,
  isLoopbackUrl,
  type CustomEndpoint,
  type CustomModelOverride,
  type CustomModelOverrides,
} from "../providers/customEndpoints";
import { sanitizeModelId } from "../providers/customModels";
import { providerDescriptors } from "../providers/providerRegistry";
import {
  isThinkingLevelSupported,
  resolveThinkingSelection,
  supportedThinkingLevelsFor,
  thinkingLevelLabel,
  thinkingLevelsFor,
} from "../providers/thinkingLevels";
import { ModelSettingsSheet } from "./ModelSettingsSheet";
import { backActionId, useBackAction } from "./actionStack";
import { Collapse } from "./Collapse";
import { Combobox } from "./Combobox";
import { Composer, UserMessage, type ComposerHandle } from "./Composer";
import { CopyButton, copyText } from "./CopyButton";
import { MessageAction, MessageMeta, VersionSwitcher } from "./MessageMeta";
import { ErrorNotice } from "./ErrorNotice";
import { fadeInUp, fadeSlide } from "./motion";
import { Markdown } from "./markdown";
import { Sheet } from "./Sheet";
import { TreeSheet } from "./TreeSheet";
import { newestOffBranch, promptVersions, type PromptVersions } from "./sessionTree";
import { buildTurns, formatWorkDuration, turnDurationMs, type ChatTurn } from "./transcript";
import { useChatScroll } from "./useChatScroll";
import { AskCard } from "./AskCard";
import { TaskSheet, TaskTray, taskStatusLine } from "./TaskTray";
import { ChangedFiles } from "./ChangedFiles";
import { shareFileIconStyles } from "./hostIcons";
import { WorkingIndicator, WorkLog } from "./WorkLog";
import { openCustomTab } from "../platform/authTab";
import { previewImageInAcode } from "../platform/deviceImage";
import { pickAcodeSelect } from "../platform/acodeSelect";
import { modelAcceptsImages } from "../platform/promptImages";
import { draftFromParts, promptTextFromDraft, type ComposerDraft } from "./composerDraft";
import { parseSlashCommand } from "../core/slashCommands";
import { showToast } from "../platform/toast";
import { useProviderCredential } from "./useProviderCredential";
import { CHATGPT_USAGE_URL, type ChatGPTRegistration } from "../providers/chatgptOAuth";
import { AgentIcon } from "./AgentIcon";
import { useSponsor } from "./useSponsor";
import { SponsoredCard, SponsorOptIn } from "./SponsoredCard";
import { SponsorSettings } from "./SponsorSettings";

type Props = {
  controller: AgentController;
  isTabActive(): boolean;
  onActiveChatChange?: (chatId: string) => void;
  /** Requests from the editor and terminal menus. */
  inbox?: Mailbox<ComposerRequest>;
};

export function App({ controller, isTabActive, onActiveChatChange, inbox }: Props) {
  const [state, setState] = useState<PublicAgentState>(controller.state);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [piSettingsOpen, setPiSettingsOpen] = useState(false);
  const [configView, setConfigView] = useState<"main" | "models" | null>(null);
  const [chatsOpen, setChatsOpen] = useState(false);
  const [commandPanel, setCommandPanel] = useState<CommandPanelData | null>(null);
  const [treeMode, setTreeMode] = useState<"tree" | "fork" | null>(null);
  const [preview, setPreview] = useState<{
    name: string;
    content: string;
    encoding?: "text" | "base64";
  } | null>(null);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [dismissedTray, setDismissedTray] = useState("");
  const [resuming, setResuming] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [composing, setComposing] = useState(false);
  const composerRef = useRef<ComposerHandle>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  // File rows use Acode's own (or the icon theme's) file icons inside the tab's shadow root.
  useEffect(() => (shellRef.current ? shareFileIconStyles(shellRef.current) : undefined), []);
  const bindingReady = useRef(false);

  useEffect(() => controller.changes.subscribe(setState), [controller]);
  useEffect(() => {
    if (!bindingReady.current) {
      bindingReady.current = true;
      return;
    }
    if (state.activeChatId) onActiveChatChange?.(state.activeChatId);
  }, [state.activeChatId, onActiveChatChange]);
  const connected = useProviderCredential(
    controller,
    state.settings.providerId,
    state.settings.customEndpoints,
  );
  const provider = controller.listProviders().find((item) => item.id === state.settings.providerId);
  const running = state.status === "running";
  const waitingOnAsk = Boolean(state.questionnaire);
  const workingLabel = state.retry
    ? `Connection interrupted · retrying ${state.retry.attempt} of ${state.retry.maxAttempts}`
    : waitingOnAsk
      ? "Waiting for your answer"
      : taskStatusLine(state.tasks);
  const trayKey = `${state.activeChatId ?? ""}:${state.tasks.map((task) => task.id).join(",")}`;
  useEffect(() => {
    setDismissedTray("");
  }, [state.activeChatId]);
  const followKey = `${state.activeChatId}:${state.messages.length}:${running ? "run" : "idle"}:${state.queued.length}:${state.compacting ? "c" : ""}:${state.activities.length}:${state.activities.at(-1)?.status ?? ""}:${state.approval?.id ?? ""}:${state.questionnaire?.id ?? ""}:${state.recovery?.kind ?? ""}:${state.retry?.attempt ?? ""}`;
  const { showLatest, jumpToLatest, pin, captureThread } = useChatScroll(scrollRef, followKey);

  const turns = useMemo(() => {
    const built = buildTurns(
      state.messages,
      running ? state.streamingMessage : undefined,
      state.activities,
      running,
    );
    if (!state.settings.hideThinkingBlock) return built;
    return built.map((turn) => ({
      ...turn,
      work: turn.work.filter((item) => item.type !== "thinking"),
    }));
  }, [
    state.messages,
    state.streamingMessage,
    state.activities,
    state.settings.hideThinkingBlock,
    running,
  ]);

  /**
   * The earlier prompt loaded into the composer for editing, and the draft it set aside. The
   * chat does not change until the edit is sent; Cancel puts the set-aside draft back.
   */
  const [editing, setEditing] = useState<{
    turnId: string;
    entryId: string;
    saved: ComposerDraft;
  }>();
  const sponsor = useSponsor(
    scrollRef,
    state.activeChatId,
    running,
    turns,
    Boolean(
      settingsOpen ||
      piSettingsOpen ||
      configView ||
      chatsOpen ||
      commandPanel ||
      treeMode ||
      preview ||
      tasksOpen ||
      state.approval ||
      state.questionnaire ||
      editing,
    ),
    isTabActive,
    controller.sponsorBudget,
    composing,
  );
  useEffect(() => setEditing(undefined), [state.activeChatId]);

  const send = useCallback(
    async (draft: ComposerDraft, mode: "steer" | "followUp" = "steer") => {
      if (!draft.text.trim() && !draft.images.length && !draft.files.length) return;
      pin();
      try {
        const command = parseSlashCommand(draft.text);
        if (command) {
          if (draft.images.length || draft.files.length)
            throw new Error("Slash commands cannot include attachments.");
          const result = await controller.executeSlashCommand(command.name, command.args);
          if (result.copyText) await navigator.clipboard.writeText(result.copyText);
          if (result.action === "models") setConfigView("models");
          if (result.action === "settings") setSettingsOpen(true);
          if (result.action === "pi-settings") setPiSettingsOpen(true);
          if (result.action === "sessions") setChatsOpen(true);
          if (result.action === "tree" || result.action === "fork") setTreeMode(result.action);
          if (result.action === "tasks") setTasksOpen(true);
          if (result.panel) setCommandPanel(result.panel);
          if (result.message) showToast(result.message);
          return;
        }
        if (editing) {
          // Replace the edited prompt: branch just before it, then send the new draft there.
          await controller.navigateTree(editing.entryId);
          setEditing(undefined);
        }
        await controller.send(promptTextFromDraft(draft), mode, draft.images);
      } catch (error) {
        composerRef.current?.restore(draft);
        showToast(error instanceof Error ? error.message : String(error));
        throw error;
      }
    },
    [controller, pin, editing],
  );

  useEffect(
    () =>
      inbox?.receive(({ draft, submit }) => {
        // Queue behind a running turn instead of steering it; send() already toasts failures.
        if (submit) void send(draft, "followUp").catch(() => undefined);
        else composerRef.current?.insert(draft);
      }),
    [inbox, send],
  );

  const stop = useCallback(async () => {
    const restored = await controller.abort();
    if (!restored.length) return;
    const text = restored
      .map((item) => item.text)
      .filter(Boolean)
      .join("\n");
    composerRef.current?.restore(
      draftFromParts(
        text,
        restored.flatMap((item, index) =>
          item.images.map((image) => ({
            ...image,
            id: `${index}-${image.mimeType}-${image.data.length}`,
            name: "image",
          })),
        ),
      ),
    );
  }, [controller]);

  const revert = useCallback(
    async (entryId: string) => {
      const summary = state.edits[entryId];
      if (!summary) return;
      const files = summary.files.filter((file) => !file.skipped);
      try {
        const list = files.map((file) =>
          file.created ? `${file.path} (new, will be deleted)` : file.path,
        );
        const confirmed = await acode.confirm(
          "Undo changes",
          `Restore ${files.length} file${files.length === 1 ? "" : "s"} to how they were before this turn?\n\n${list.join("\n")}`,
        );
        if (!confirmed) return;
        let result = await controller.revertRun(entryId);
        if (result.conflicts.length) {
          const overwrite = await acode.confirm(
            "Edited since",
            `You or the agent changed these after this turn:\n\n${result.conflicts.join("\n")}\n\nUndo anyway and lose those later changes?`,
          );
          if (!overwrite) return;
          result = await controller.revertRun(entryId, true);
        }
        const skipped = result.skipped.length
          ? ` ${result.skipped.length} too large to restore.`
          : "";
        showToast(
          `Undid changes to ${result.reverted.length} file${result.reverted.length === 1 ? "" : "s"}.${skipped}`,
        );
      } catch (error) {
        showToast(error instanceof Error ? error.message : String(error));
      }
    },
    [controller, state.edits],
  );

  // Versions of edited or retried prompts, from the session tree, for the ‹ 1/2 › switcher.
  const [versions, setVersions] = useState<Map<string, PromptVersions>>(new Map());
  // On an empty branch of a chat that has history elsewhere: the newest entry to restore.
  const [elsewhere, setElsewhere] = useState<string>();
  const versionsKey = `${state.activeChatId}:${state.messages.length}:${state.messages.at(-1)?.timestamp ?? ""}`;
  useEffect(() => {
    if (running) return;
    let live = true;
    void controller
      .getTreeItems()
      .then((items) => {
        if (!live) return;
        setVersions(promptVersions(items));
        setElsewhere(newestOffBranch(items));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [controller, versionsKey, running]);

  /** Load a prompt into the composer, with its mentions, files, and images, for editing. */
  const startEdit = useCallback(
    async (turn: ChatTurn) => {
      try {
        const prompt = await controller.promptAt(String(turn.entryId));
        if (!prompt) return;
        const composer = composerRef.current;
        const saved = editing?.saved ?? composer?.getDraft() ?? { text: "", images: [], files: [] };
        composer?.restore(
          draftFromParts(
            prompt.text,
            prompt.images.map((image, index) => ({
              ...image,
              id: `edit-${index}-${image.mimeType}-${image.data.length}`,
              name: "image",
            })),
          ),
        );
        composer?.focus();
        setEditing({ turnId: turn.id, entryId: String(turn.entryId), saved });
      } catch (error) {
        showToast(error instanceof Error ? error.message : String(error));
      }
    },
    [controller, editing],
  );

  const cancelEdit = useCallback(() => {
    if (editing) composerRef.current?.restore(editing.saved);
    setEditing(undefined);
  }, [editing]);

  /**
   * Message actions, after Pi's `/tree` and `/fork`: retrying branches before a prompt and
   * sends it again; forking starts a new chat. Every earlier version stays reachable through the
   * switcher and `/tree`. Editing goes through the composer (`startEdit`).
   */
  const branchAction = useCallback(
    async (action: "fork" | "retry" | "fork-after", turn: ChatTurn, next?: ChatTurn) => {
      try {
        const id = String(turn.entryId);
        if (action === "retry") {
          const text = await controller.navigateTree(id);
          if (text) await controller.send(text);
        } else if (action === "fork") {
          const text = await controller.forkConversation(id);
          if (text) composerRef.current?.setText(text);
          showToast("Forked into a new chat");
        } else {
          // Everything through this answer: the history before the next prompt, or all of it.
          await controller.forkConversation(
            next?.entryId === undefined ? undefined : String(next.entryId),
          );
          showToast("Forked into a new chat");
        }
      } catch (error) {
        showToast(error instanceof Error ? error.message : String(error));
      }
    },
    [controller],
  );

  /**
   * Show another version of a prompt: the newest point of its branch. The switcher moves at
   * once, keyed by the version's prompt, so the row does not lose it while the branch loads.
   */
  const switchVersion = useCallback(
    async (current: PromptVersions, index: number) => {
      const target = current.targets[index];
      const prompt = current.ids[index];
      if (target === undefined || prompt === undefined) return;
      setVersions((map) => new Map(map).set(prompt, { ...current, index }));
      try {
        // A version that never got an answer ends at its prompt, which comes back for editing.
        const text = await controller.navigateTree(target);
        if (text) composerRef.current?.setText(text);
      } catch (error) {
        showToast(error instanceof Error ? error.message : String(error));
      }
    },
    [controller],
  );

  const restoreBranch = useCallback(
    async (target: string) => {
      try {
        await controller.navigateTree(target);
      } catch (error) {
        showToast(error instanceof Error ? error.message : String(error));
      }
    },
    [controller],
  );

  const resume = useCallback(async () => {
    setResuming(true);
    try {
      await controller.resume();
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    } finally {
      setResuming(false);
    }
  }, [controller]);

  // Older turns go above what is on screen; keep the view where it was.
  const loadEarlier = useCallback(async () => {
    const element = scrollRef.current;
    const fromEnd = element ? element.scrollHeight - element.scrollTop : 0;
    setLoadingEarlier(true);
    try {
      await controller.loadEarlier();
      requestAnimationFrame(() => {
        if (element) element.scrollTop = element.scrollHeight - fromEnd;
      });
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    } finally {
      setLoadingEarlier(false);
    }
  }, [controller]);

  const retryRun = useCallback(async () => {
    setRetrying(true);
    try {
      await controller.continueRun();
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    } finally {
      setRetrying(false);
    }
  }, [controller]);

  // The newest failure gets Retry (and Sign in for a rejected login) on whichever notice shows it.
  const failure = !running && !state.recovery ? state.failure : undefined;
  const failureActions = failure && {
    title: failure.title,
    action: failure.retryable
      ? {
          label: retrying ? "Retrying…" : "Retry",
          disabled: retrying,
          onClick: () => void retryRun(),
        }
      : undefined,
    secondaryAction: failure.signIn
      ? { label: "Sign in", onClick: () => setSettingsOpen(true) }
      : undefined,
  };
  const stateErrorShown = Boolean(state.error && !turns.some((turn) => turn.error === state.error));
  const lastTurnError = turns.at(-1)?.error;

  return (
    <div class="agent-shell" ref={shellRef}>
      <header class="agent-header">
        <button class="chat-trigger" type="button" onClick={() => setChatsOpen(true)}>
          <span>
            {state.chats.find((chat) => chat.id === state.activeChatId)?.title ?? "New chat"}
          </span>
          {state.chats.some((chat) => chat.running && chat.id !== state.activeChatId) && (
            <i class="bg-run" />
          )}
        </button>
        <button
          class="icon-button"
          type="button"
          onClick={() =>
            void controller
              .newConversation()
              .catch((error) => showToast(error instanceof Error ? error.message : String(error)))
          }
          aria-label="New chat"
        >
          <Plus size={18} strokeWidth={2} />
        </button>
        <button
          class="icon-button"
          type="button"
          onClick={() => setSettingsOpen(true)}
          aria-label="Provider access"
        >
          <Ellipsis size={18} strokeWidth={2} />
        </button>
      </header>

      <main class="conversation" ref={scrollRef}>
        {turns.length === 0 ? (
          <>
            {elsewhere && !running && (
              <div class="branch-restore" role="status">
                <span>Your earlier messages are on another branch.</span>
                <button type="button" onClick={() => void restoreBranch(elsewhere)}>
                  Restore
                </button>
              </div>
            )}
            <EmptyState
              hasWorkspace={Boolean(state.workspace)}
              onPrompt={(value) => composerRef.current?.setText(value)}
            />
          </>
        ) : (
          <div class="thread">
            {state.hasEarlier && (
              <button
                type="button"
                class="load-earlier"
                disabled={loadingEarlier}
                onClick={() => void loadEarlier()}
              >
                {loadingEarlier ? "Loading…" : "Show earlier messages"}
              </button>
            )}
            {turns.map((turn, turnIndex) => (
              <section class="turn" key={turn.id}>
                {(turn.userParts?.length || turn.user) && (
                  <div
                    class={`message from-user${editing?.turnId === turn.id ? " being-edited" : ""}`}
                  >
                    <UserMessage
                      parts={turn.userParts}
                      text={turn.user}
                      onOpenFile={(path) =>
                        void controller
                          .openWorkspaceFile(path)
                          .catch((error) =>
                            showToast(error instanceof Error ? error.message : String(error)),
                          )
                      }
                      onPreviewImage={(image) => {
                        void previewImageInAcode({ ...image, name: image.name || "image" }).catch(
                          (error) => {
                            showToast(error instanceof Error ? error.message : String(error));
                          },
                        );
                      }}
                      onPreviewAttachment={setPreview}
                    />
                    <MessageMeta
                      align="end"
                      timestamp={turn.startedAt}
                      copyText={turn.user}
                      copyLabel="Copy message"
                      actions={
                        turn.entryId !== undefined && (
                          <>
                            <MessageAction
                              label="Edit"
                              disabled={running}
                              onClick={() => void startEdit(turn)}
                            >
                              <Pencil size={14} strokeWidth={2} />
                            </MessageAction>
                            <MessageAction
                              label="Fork into a new chat"
                              disabled={running}
                              onClick={() => void branchAction("fork", turn)}
                            >
                              <GitFork size={14} strokeWidth={2} />
                            </MessageAction>
                            {turn.entryId !== undefined && versions.has(String(turn.entryId)) && (
                              <VersionSwitcher
                                versions={versions.get(String(turn.entryId))!}
                                disabled={running}
                                onSwitch={(index) =>
                                  void switchVersion(versions.get(String(turn.entryId))!, index)
                                }
                              />
                            )}
                          </>
                        )
                      }
                    />
                  </div>
                )}
                {turn.notice && (
                  <CompactNotice text={turn.notice.text} workspace={state.workspace} />
                )}
                <WorkLog
                  turn={turn}
                  workspace={state.workspace}
                  onStopTool={(callId) =>
                    void controller
                      .stopTool(callId)
                      .catch((error: unknown) =>
                        showToast(error instanceof Error ? error.message : String(error)),
                      )
                  }
                />
                {turn.answer && (
                  <div class="message from-assistant">
                    <article class={`bubble assistant${turn.streaming ? " streaming" : ""}`}>
                      <Markdown text={turn.answer} workspace={state.workspace} />
                    </article>
                    {!turn.streaming && (
                      <MessageMeta
                        timestamp={turn.endedAt}
                        detail={answerDuration(turn)}
                        copyText={turn.answer}
                        copyLabel="Copy response"
                        actions={
                          turn.entryId !== undefined && (
                            <>
                              {retryable(turn) && (
                                <MessageAction
                                  label="Retry"
                                  disabled={running}
                                  onClick={() => void branchAction("retry", turn)}
                                >
                                  <RotateCcw size={14} strokeWidth={2} />
                                </MessageAction>
                              )}
                              <MessageAction
                                label="Fork from here into a new chat"
                                disabled={running}
                                onClick={() =>
                                  void branchAction("fork-after", turn, turns[turnIndex + 1])
                                }
                              >
                                <GitFork size={14} strokeWidth={2} />
                              </MessageAction>
                            </>
                          )
                        }
                      />
                    )}
                  </div>
                )}
                {turn.error && (
                  <ErrorNotice
                    message={turn.error}
                    {...(turnIndex === turns.length - 1 && !stateErrorShown ? failureActions : {})}
                  />
                )}
                {!turn.streaming &&
                  turn.entryId !== undefined &&
                  state.edits[String(turn.entryId)] && (
                    <ChangedFiles
                      summary={state.edits[String(turn.entryId)]!}
                      disabled={running}
                      workspace={state.workspace}
                      onUndo={() => void revert(String(turn.entryId))}
                    />
                  )}
                {turn.stopped && !turn.work.length && <div class="turn-stopped">Stopped</div>}
                {turn.streaming && (
                  <WorkingIndicator startedAt={turn.startedAt} label={workingLabel} />
                )}
              </section>
            ))}
            {state.compacting && <div class="compact-status">Compacting earlier turns…</div>}
            {running &&
              !state.compacting &&
              !turns.some((turn) => turn.streaming) &&
              !turns.at(-1)?.answer && <WorkingIndicator label={workingLabel} />}
          </div>
        )}
        {stateErrorShown && <ErrorNotice message={state.error!} {...failureActions} />}
        {failure && !stateErrorShown && !lastTurnError && (
          <ErrorNotice message={failure.message} {...failureActions} />
        )}
        {state.recovery && (
          <ErrorNotice
            title={
              state.recovery.operation === "compaction"
                ? "Compaction interrupted"
                : "Run interrupted"
            }
            message={state.recovery.message}
            action={{
              label: resuming ? "Resuming…" : "Resume",
              disabled: resuming || running,
              onClick: () => void resume(),
            }}
            secondaryAction={{
              label: "Discard",
              disabled: resuming || running,
              onClick: () => void stop(),
            }}
          />
        )}
        <JumpLatest visible={showLatest} onJump={jumpToLatest} />
      </main>

      <div class="agent-dock">
        <div class="agent-dock-panels">
          {provider &&
            connected === false &&
            !state.settings.customEndpoints.some(
              (endpoint) => endpoint.id === state.settings.providerId,
            ) && (
              <div class="provider-setup">
                <AgentIcon size={22} />
                <div>
                  <b>Connect to {provider.name}</b>
                  <span>
                    {provider.subscriptionLabel ? "Sign in" : "Add an API key"} to start chatting.
                  </span>
                </div>
                <button type="button" onClick={() => setSettingsOpen(true)}>
                  Configure
                </button>
              </div>
            )}
          {state.questionnaire && (
            <AskCard
              prompt={state.questionnaire}
              onSubmit={(answers) => controller.answerQuestionnaire(answers)}
              onSkip={() => controller.skipQuestionnaire()}
            />
          )}
          {state.approval && !state.questionnaire && (
            <ApprovalPanel
              approval={state.approval}
              onApprove={(decision) => controller.approve(decision)}
            />
          )}
          {state.tasks.length > 0 && !state.questionnaire && dismissedTray !== trayKey && (
            <TaskTray
              tasks={state.tasks}
              running={running}
              onOpen={() => setTasksOpen(true)}
              onDismiss={() => setDismissedTray(trayKey)}
            />
          )}
        </div>

        {sponsor.placement && (
          <SponsoredCard placement={sponsor.placement} budget={controller.sponsorBudget} />
        )}
        {sponsor.showOptIn && <SponsorOptIn cardRef={sponsor.optInRef} />}
        {state.modelNotice && (
          <p class="model-notice" role="status">
            {state.modelNotice}
          </p>
        )}
        {state.model && !modelAllowsTools(state.model) && (
          <p class="model-notice" role="status">
            Tool calling is disabled for {state.model.name}. Tools are not offered to this model.
          </p>
        )}
        <Composer
          handleRef={composerRef}
          controller={controller}
          running={running}
          editing={editing ? { onCancel: cancelEdit } : undefined}
          disabled={!state.workspace || Boolean(state.recovery)}
          disabledReason={
            state.workspace && state.recovery
              ? "Resume or discard the interrupted run first"
              : undefined
          }
          permissionMode={state.settings.permissionMode}
          effort={state.settings.thinkingLevel}
          effortLevels={thinkingLevelsFor(state.model)}
          modelName={state.model?.name ?? "Model"}
          acceptsImages={modelAcceptsImages(state.model)}
          commands={state.commands}
          autocompleteMaxVisible={state.settings.autocompleteMaxVisible}
          onOpenConfig={() => setConfigView("main")}
          usage={state.usage}
          contextTokens={state.contextTokens}
          contextWindow={state.model?.contextWindow}
          queued={state.queued}
          onFocusComposer={captureThread}
          onDraftChange={setComposing}
          onSubmit={send}
          onStop={() => void stop()}
          onToast={showToast}
          onPreviewAttachment={setPreview}
        />
      </div>

      {chatsOpen && (
        <ChatSheet
          controller={controller}
          state={state}
          onClose={() => setChatsOpen(false)}
          onError={showToast}
        />
      )}
      {tasksOpen && (
        <TaskSheet
          controller={controller}
          tasks={state.tasks}
          onClose={() => setTasksOpen(false)}
          onToast={showToast}
        />
      )}
      {settingsOpen && (
        <SettingsSheet
          controller={controller}
          state={state}
          onClose={() => setSettingsOpen(false)}
          onOpenPiSettings={() => {
            setSettingsOpen(false);
            setPiSettingsOpen(true);
          }}
          onToast={showToast}
        />
      )}
      {piSettingsOpen && (
        <PiSettingsSheet
          controller={controller}
          state={state}
          onClose={() => setPiSettingsOpen(false)}
          onCredentials={() => {
            setPiSettingsOpen(false);
            setSettingsOpen(true);
          }}
          onPanel={setCommandPanel}
          onToast={showToast}
        />
      )}
      {configView && (
        <ConfigSheet
          controller={controller}
          state={state}
          initialView={configView}
          onClose={() => setConfigView(null)}
          onOpenPiSettings={() => {
            setConfigView(null);
            setPiSettingsOpen(true);
          }}
        />
      )}
      {commandPanel && (
        <CommandResultSheet
          panel={commandPanel}
          onClose={() => setCommandPanel(null)}
          onToast={showToast}
        />
      )}
      {treeMode && (
        <TreeSheet
          controller={controller}
          mode={treeMode}
          onClose={() => setTreeMode(null)}
          onError={showToast}
          onRestorePrompt={(text) => composerRef.current?.setText(text)}
        />
      )}
      {preview && <AttachmentPreviewSheet file={preview} onClose={() => setPreview(null)} />}
    </div>
  );
}

function ChatSheet({
  controller,
  state,
  onClose,
  onError,
}: {
  controller: AgentController;
  state: PublicAgentState;
  onClose: () => void;
  onError: (message: string) => void;
}) {
  const workspaces = controller.workspaces;
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [filter, setFilter] = useState<string>(state.workspace?.id ?? "all");
  const showFilter = workspaces.length > 0;
  useEffect(() => {
    if (filter !== "all" && !workspaces.some((workspace) => workspace.id === filter))
      setFilter("all");
  }, [filter, workspaces]);
  const chats = useMemo(
    () =>
      filter === "all" ? state.chats : state.chats.filter((chat) => chat.workspaceId === filter),
    [state.chats, filter],
  );
  const groups = useMemo(() => groupChatsByRecency(chats), [chats]);
  const fail = (error: unknown) => onError(error instanceof Error ? error.message : String(error));
  const chooseFilter = (next: string) => {
    setConfirmId(null);
    setFilter(next);
  };
  const startNew = (close: () => void) => {
    const create = () => controller.newConversation().then(close).catch(fail);
    if (filter !== "all" && filter !== state.workspace?.id) {
      void controller.selectWorkspace(filter).then(create).catch(fail);
      return;
    }
    void create();
  };
  return (
    <Sheet class="chats" onClose={onClose}>
      {(close) => (
        <>
          <header class="sheet-header chats-header">
            <h2>Sessions{chats.length > 0 && <small>{chats.length}</small>}</h2>
            <div class="sheet-header-actions">
              <button type="button" onClick={() => startNew(close)} aria-label="New session">
                <Plus size={16} strokeWidth={2} />
              </button>
            </div>
          </header>
          <div class="chats-body">
            {showFilter && (
              <ProjectFilter workspaces={workspaces} value={filter} onChange={chooseFilter} />
            )}
            {chats.length === 0 ? (
              <div class="chat-empty">
                <p>
                  {!state.workspace
                    ? "Open a folder to start a session."
                    : filter === "all"
                      ? "No sessions yet."
                      : "No sessions in this folder yet."}
                </p>
                {state.workspace && (
                  <button class="chat-empty-new" type="button" onClick={() => startNew(close)}>
                    Start a session
                  </button>
                )}
              </div>
            ) : (
              <div class="chat-list">
                {groups.map((group) => (
                  <section class="chat-group" key={group.id}>
                    <h3>{group.label}</h3>
                    {group.chats.map((chat) => (
                      <div
                        class={`chat-row${chat.id === state.activeChatId ? " selected" : ""}${chat.running ? " running" : ""}`}
                        key={chat.id}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setConfirmId(null);
                            void controller.selectChat(chat.id).then(close).catch(fail);
                          }}
                        >
                          <span class="chat-copy">
                            <b>{chat.title}</b>
                            <small class="chat-meta">
                              {filter === "all" && (
                                <>
                                  <span class="chat-project">
                                    {workspaceLabel(chat, workspaces)}
                                  </span>
                                  <span class="chat-sep">·</span>
                                </>
                              )}
                              <span class="chat-time">
                                {chat.running ? "Running" : formatChatTime(chat.updatedAt)}
                              </span>
                              {chat.id === state.activeChatId ? (
                                <span class="chat-current">· current</span>
                              ) : null}
                            </small>
                          </span>
                          {chat.running && <i class="run-dot" aria-hidden="true" />}
                        </button>
                        {confirmId === chat.id ? (
                          <button
                            type="button"
                            class="chat-delete confirm"
                            onClick={() =>
                              void controller
                                .deleteChat(chat.id)
                                .then(() => setConfirmId(null))
                                .catch(fail)
                            }
                          >
                            Delete
                          </button>
                        ) : (
                          <button
                            type="button"
                            class="chat-delete"
                            aria-label={`Delete ${chat.title}`}
                            onClick={() => setConfirmId(chat.id)}
                          >
                            <Trash2 size={14} strokeWidth={2} />
                          </button>
                        )}
                      </div>
                    ))}
                  </section>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </Sheet>
  );
}

function ProjectFilter({
  workspaces,
  value,
  onChange,
}: {
  workspaces: WorkspaceInfo[];
  value: string;
  onChange: (id: string) => void;
}) {
  const label =
    value === "all"
      ? "All folders"
      : (workspaces.find((workspace) => workspace.id === value)?.name ?? "Folder");
  const native = typeof acode?.select !== "function";
  const open = () => {
    void pickAcodeSelect(
      "Folder",
      [
        { value: "all", text: "All folders", icon: "folder-outline" },
        ...workspaces.map((workspace) => ({
          value: workspace.id,
          text: workspace.name,
          icon: "folder",
        })),
      ],
      value,
    ).then((picked) => {
      if (picked) onChange(picked);
    });
  };
  if (native) {
    return (
      <label class="project-select">
        <Folder size={14} strokeWidth={2} aria-hidden="true" />
        <select
          value={value}
          aria-label="Filter sessions by folder"
          onChange={(event) => onChange(event.currentTarget.value)}
        >
          <option value="all">All folders</option>
          {workspaces.map((workspace) => (
            <option value={workspace.id} key={workspace.id}>
              {workspace.name}
            </option>
          ))}
        </select>
        <ChevronDown size={14} strokeWidth={2} aria-hidden="true" />
      </label>
    );
  }
  return (
    <button
      type="button"
      class="project-select"
      title={label}
      aria-haspopup="listbox"
      aria-label="Filter sessions by folder"
      onClick={open}
    >
      <Folder size={14} strokeWidth={2} aria-hidden="true" />
      <span>{label}</span>
      <ChevronDown size={14} strokeWidth={2} aria-hidden="true" />
    </button>
  );
}

function EmptyState({
  hasWorkspace,
  onPrompt,
}: {
  hasWorkspace: boolean;
  onPrompt: (value: string) => void;
}) {
  const suggestions = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const buttons = suggestions.current?.querySelectorAll("button");
    if (!buttons?.length) return;
    buttons.forEach((button, index) => {
      void fadeInUp(button, index * 0.05);
    });
  }, [hasWorkspace]);
  return (
    <section class="empty-state">
      <h1>{hasWorkspace ? "What should we work on?" : "Open a folder first"}</h1>
      <p>
        {hasWorkspace
          ? "The agent can read the workspace, search the web, search files, and propose edits."
          : "Add a project folder in the Acode sidebar so the agent has a sandbox."}
      </p>
      {hasWorkspace && (
        <div class="suggestions" ref={suggestions}>
          <button
            type="button"
            onClick={() =>
              onPrompt("Map this project and explain how the main pieces fit together.")
            }
          >
            Map the project
          </button>
          <button
            type="button"
            onClick={() => onPrompt("Review the active file and fix the highest-impact issue.")}
          >
            Review the open file
          </button>
        </div>
      )}
    </section>
  );
}

function SettingsSheet({
  controller,
  state,
  onClose,
  onOpenPiSettings,
  onToast,
}: {
  controller: AgentController;
  state: PublicAgentState;
  onClose: () => void;
  onOpenPiSettings: () => void;
  onToast: (message: string) => void;
}) {
  const providers = providerDescriptors(state.settings.customEndpoints);
  const [providerId, setProviderId] = useState<ProviderId>(
    providers.some((item) => item.id === state.settings.providerId)
      ? state.settings.providerId
      : providers[0]!.id,
  );
  const [key, setKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [authPromptValue, setAuthPromptValue] = useState("");
  const connected = useProviderCredential(controller, providerId, state.settings.customEndpoints);
  const [chatgptAccount, setChatgptAccount] = useState<ChatGPTRegistration>();
  const [credentialAction, setCredentialAction] = useState<{
    providerId: ProviderId;
    kind: "disconnect" | "remove";
  }>();
  const credentialActionPending = useRef(false);
  const changeCredential = async (kind: "disconnect" | "remove") => {
    if (credentialActionPending.current) return;
    credentialActionPending.current = true;
    setCredentialAction({ providerId, kind });
    try {
      if (kind === "remove") await controller.forgetChatGPTAccount();
      else await controller.removeCredential(providerId);
      onToast(
        kind === "remove"
          ? "ChatGPT account removed"
          : selectedEndpoint
            ? "API key removed"
            : `${provider.name} disconnected`,
      );
    } catch (error) {
      onToast(error instanceof Error ? error.message : String(error));
    } finally {
      credentialActionPending.current = false;
      setCredentialAction(undefined);
    }
  };
  useEffect(() => {
    if (providerId !== "chatgpt") return;
    let revision = 0;
    const refresh = () => {
      const current = ++revision;
      void controller.providers.chatgptAccount
        .state()
        .then(({ registration }) => {
          if (current === revision) setChatgptAccount(registration);
        })
        .catch(() => {
          if (current === revision) setChatgptAccount(undefined);
        });
    };
    const unsubscribe = controller.credentials.changes.subscribe((id) => {
      if (id === "chatgpt") refresh();
    });
    refresh();
    return () => {
      revision++;
      unsubscribe();
    };
  }, [controller, providerId]);
  const [endpointView, setEndpointView] = useState<{ endpoint?: CustomEndpoint } | null>(null);
  useEffect(() => {
    setKey("");
    setShowKey(false);
  }, [providerId, connected]);
  const provider = providers.find((item) => item.id === providerId) ?? providers[0]!;
  const selectedEndpoint = state.settings.customEndpoints.find(
    (endpoint) => endpoint.id === providerId,
  );
  const authFlow = state.authFlow?.providerId === providerId ? state.authFlow : undefined;
  const signingIn = authFlow?.status === "waiting" || authFlow?.status === "connecting";
  const disconnecting =
    credentialAction?.providerId === providerId && credentialAction.kind === "disconnect";
  const removing =
    credentialAction?.providerId === providerId && credentialAction.kind === "remove";
  const canContinueSignIn =
    authFlow?.status === "waiting" && authFlow.browserReturned && Boolean(authFlow.verificationUri);
  const authPromptKey = `${providerId}:${authFlow?.prompt?.type ?? ""}:${authFlow?.prompt?.message ?? ""}`;
  useEffect(() => setAuthPromptValue(""), [authPromptKey]);
  useBackAction(
    backActionId("settings-endpoint"),
    () => setEndpointView(null),
    Boolean(endpointView),
  );
  return (
    <Sheet class="provider-access" onClose={onClose}>
      {(close) =>
        endpointView ? (
          <>
            <header class="sheet-header with-back">
              <button
                type="button"
                class="sheet-back"
                onClick={() => setEndpointView(null)}
                aria-label="Back"
              >
                <ChevronLeft size={20} strokeWidth={2} />
              </button>
              <h2>{endpointView.endpoint ? "Edit endpoint" : "Custom endpoint"}</h2>
            </header>
            <EndpointForm
              controller={controller}
              state={state}
              endpoint={endpointView.endpoint}
              onSaved={(saved) => {
                setProviderId(saved.id);
                setEndpointView(null);
              }}
              onRemoved={() => {
                setEndpointView(null);
                setProviderId(providers.find((item) => item.id !== providerId)?.id ?? "openrouter");
                onToast("Endpoint removed");
              }}
            />
          </>
        ) : (
          <>
            <header class="sheet-header">
              <h2>Provider access</h2>
            </header>

            <Combobox
              label="Provider"
              value={providerId}
              options={[
                ...providers.map((item) => ({ value: item.id, label: item.name })),
                { value: "", label: "Add custom endpoint…" },
              ]}
              onChange={(next) => {
                if (next) setProviderId(next);
                else setEndpointView({});
              }}
            />

            <div
              class={`credential${providerId === "chatgpt" ? " chatgpt" : ""}${connected && !signingIn ? " connected" : ""}`}
            >
              {!signingIn && (
                <p class={connected ? "ok" : ""} role="status">
                  {connected === undefined
                    ? "Checking credentials…"
                    : selectedEndpoint
                      ? connected
                        ? "API key saved"
                        : "No API key configured"
                      : connected
                        ? `${provider.name} is connected`
                        : `Connect to ${provider.name}`}
                </p>
              )}
              {providerId === "chatgpt" && !signingIn && (chatgptAccount || connected) && (
                <div class="credential-details">
                  {chatgptAccount && (
                    <p>
                      {chatgptAccount.identity?.email ??
                        chatgptAccount.identity?.name ??
                        "Saved ChatGPT account"}
                    </p>
                  )}
                  {connected && <p class="ok">Using your ChatGPT plan</p>}
                </div>
              )}
              {provider.apiKey &&
                (connected === false || Boolean(selectedEndpoint)) &&
                !signingIn &&
                (!provider.subscriptionLabel || showKey) && (
                  <>
                    <div class="key-input">
                      <input
                        type="password"
                        aria-label={`${provider.name} API key`}
                        autoComplete="off"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellcheck={false}
                        value={key}
                        placeholder={provider.keyPlaceholder}
                        onInput={(event) => setKey(event.currentTarget.value)}
                      />
                      <button
                        type="button"
                        disabled={!key.trim()}
                        onClick={() =>
                          void controller
                            .saveApiKey(providerId, key)
                            .then(async () => {
                              setKey("");
                              await controller.selectProvider(providerId);
                              onToast("Credential saved");
                            })
                            .catch((error) => onToast(String(error)))
                        }
                      >
                        Save
                      </button>
                    </div>
                    {provider.keyUrl && (
                      <a
                        href={provider.keyUrl}
                        onClick={(event) => {
                          event.preventDefault();
                          void openCustomTab(provider.keyUrl!).catch((error) =>
                            onToast(error instanceof Error ? error.message : String(error)),
                          );
                        }}
                      >
                        Get an API key
                      </a>
                    )}
                  </>
                )}
              {provider.subscriptionLabel && (connected === false || signingIn) && !showKey && (
                <div class="subscription">
                  <button
                    type="button"
                    aria-live="polite"
                    disabled={Boolean(credentialAction) || (signingIn && !canContinueSignIn)}
                    onClick={() => {
                      if (canContinueSignIn) {
                        void (async () => {
                          if (authFlow.userCode) await copyText(authFlow.userCode);
                          await controller.openSignIn();
                        })().catch((error) => onToast(String(error)));
                        return;
                      }
                      void controller
                        .loginSubscription(providerId)
                        .then(() => {
                          if (
                            controller.state.authFlow?.providerId === providerId &&
                            controller.state.authFlow.status === "connected"
                          )
                            onToast(`${provider.name} connected`);
                        })
                        .catch((error) =>
                          onToast(error instanceof Error ? error.message : String(error)),
                        );
                    }}
                  >
                    {authFlow?.status === "connecting"
                      ? "Connecting…"
                      : authFlow?.status === "waiting" && !canContinueSignIn
                        ? "Authenticating…"
                        : canContinueSignIn
                          ? authFlow.userCode
                            ? "Copy code & sign in"
                            : "Continue sign-in"
                          : provider.subscriptionLabel}
                  </button>
                  {!signingIn && providerId === "github-copilot" && (
                    <button
                      type="button"
                      class="text-button"
                      onClick={() => {
                        void controller
                          .loginSubscription(providerId, false, true)
                          .catch((error) =>
                            onToast(error instanceof Error ? error.message : String(error)),
                          );
                      }}
                    >
                      Other sign-in options
                    </button>
                  )}
                  {authFlow && (
                    <div class={`device ${authFlow.status}`}>
                      {authFlow.userCode && <code>{authFlow.userCode}</code>}
                      {(authFlow.prompt || authFlow.verificationUri || !signingIn) && (
                        <p role="status">{authFlow.message}</p>
                      )}
                      {authFlow.prompt && (
                        <SubscriptionPrompt
                          prompt={authFlow.prompt}
                          value={authPromptValue}
                          onValue={setAuthPromptValue}
                          onSubmit={(value) => controller.submitSubscriptionPrompt(value)}
                        />
                      )}
                      {signingIn && !authFlow.signedIn && (
                        <button
                          type="button"
                          onClick={() => {
                            const flow = controller.state.authFlow;
                            if (
                              flow?.providerId === providerId &&
                              (flow.status === "waiting" || flow.status === "connecting") &&
                              !flow.signedIn
                            )
                              controller.cancelSubscriptionLogin();
                          }}
                        >
                          Cancel
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
              {provider.apiKey &&
                provider.subscriptionLabel &&
                connected === false &&
                !signingIn && (
                  <button class="text-button" type="button" onClick={() => setShowKey(!showKey)}>
                    {showKey ? "Use account sign-in" : "Use API key instead"}
                  </button>
                )}
              {!signingIn && (connected || providerId === "chatgpt" || disconnecting) && (
                <div class="credential-actions">
                  {(connected || disconnecting) && (
                    <button
                      class="text-button"
                      type="button"
                      disabled={Boolean(credentialAction)}
                      aria-busy={disconnecting}
                      aria-live="polite"
                      onClick={() => void changeCredential("disconnect")}
                    >
                      {selectedEndpoint
                        ? disconnecting
                          ? "Removing…"
                          : "Remove API key"
                        : disconnecting
                          ? "Disconnecting…"
                          : "Disconnect"}
                    </button>
                  )}
                  {providerId === "chatgpt" && (
                    <>
                      {connected === false && chatgptAccount && !disconnecting && (
                        <button
                          type="button"
                          class="text-button danger"
                          disabled={Boolean(credentialAction)}
                          aria-live="polite"
                          onClick={() => void changeCredential("remove")}
                        >
                          {removing ? "Removing…" : "Remove account"}
                        </button>
                      )}
                      <button
                        type="button"
                        class="text-button"
                        onClick={() =>
                          void openCustomTab(CHATGPT_USAGE_URL).catch((error) =>
                            onToast(String(error)),
                          )
                        }
                      >
                        Manage usage
                      </button>
                    </>
                  )}
                </div>
              )}
              {selectedEndpoint && (
                <button
                  class="text-button"
                  type="button"
                  onClick={() => setEndpointView({ endpoint: selectedEndpoint })}
                >
                  Edit endpoint
                </button>
              )}
            </div>

            <label class="toggle">
              <span>Include current selection</span>
              <input
                type="checkbox"
                checked={state.settings.includeSelection}
                onChange={(event) =>
                  controller.settings.update({ includeSelection: event.currentTarget.checked })
                }
              />
            </label>
            <SponsorSettings />
            <button
              class="config-nav"
              type="button"
              onClick={() => {
                close();
                onOpenPiSettings();
              }}
            >
              <div>
                <b>Pi settings</b>
                <small>Compaction, skills, message delivery, and display</small>
              </div>
              <ChevronRight size={18} strokeWidth={2} aria-hidden="true" />
            </button>
          </>
        )
      }
    </Sheet>
  );
}

function SubscriptionPrompt({
  prompt,
  value,
  onValue,
  onSubmit,
}: {
  prompt: NonNullable<NonNullable<PublicAgentState["authFlow"]>["prompt"]>;
  value: string;
  onValue: (value: string) => void;
  onSubmit: (value: string) => void;
}) {
  if (prompt.type === "select") {
    return (
      <div class="auth-options" role="group" aria-label={prompt.message}>
        {prompt.options?.map((option) => (
          <button type="button" key={option.id} onClick={() => onSubmit(option.id)}>
            <span>{option.label}</span>
            {option.description && <small>{option.description}</small>}
          </button>
        ))}
      </div>
    );
  }
  const required = prompt.type === "secret";
  return (
    <form
      class="auth-prompt-input"
      onSubmit={(event) => {
        event.preventDefault();
        if (!required || value.trim()) onSubmit(value);
      }}
    >
      <input
        type={prompt.type === "secret" ? "password" : "text"}
        value={value}
        placeholder={prompt.placeholder}
        aria-label={prompt.message}
        autoComplete="off"
        spellcheck={false}
        autoCapitalize="none"
        autoCorrect="off"
        onInput={(event) => onValue(event.currentTarget.value)}
      />
      <button type="submit" disabled={required && !value.trim()}>
        Continue
      </button>
    </form>
  );
}

function PiSettingsSheet({
  controller,
  state,
  onClose,
  onCredentials,
  onPanel,
  onToast,
}: {
  controller: AgentController;
  state: PublicAgentState;
  onClose: () => void;
  onCredentials: () => void;
  onPanel: (panel: CommandPanelData) => void;
  onToast: (message: string) => void;
}) {
  const [subagentModelsOpen, setSubagentModelsOpen] = useState(false);
  const settings = state.settings;
  const update = (patch: Partial<typeof settings>) => controller.settings.update(patch);
  const subagentCount = Object.keys(settings.subagentModels).length;
  const addSkills = () => {
    void controller
      .addGlobalSkillRoot()
      .then((loaded) => {
        if (!loaded) return;
        onClose();
        onPanel({
          title: "Pi resources",
          description: `${loaded.skills.length} skills · ${loaded.prompts.length} prompts`,
          body: loaded.skills.length
            ? loaded.skills.map((name) => `/skill:${name}`).join("\n")
            : "No valid skills were found in that folder.",
        });
      })
      .catch((error) => onToast(error instanceof Error ? error.message : String(error)));
  };
  return (
    <>
      <Sheet class="pi-settings" onClose={onClose}>
        {() => (
          <>
            <header class="sheet-header">
              <div>
                <h2>Pi settings</h2>
                <small>Pi defaults are used unless changed here</small>
              </div>
            </header>
            <div class="pi-settings-body">
              <SettingsToggle
                label="Auto-compact"
                hint="Automatically compact context when it gets too large"
                checked={settings.autoCompaction}
                onChange={(value) => update({ autoCompaction: value })}
              />
              <SettingsToggle
                label="Retry interrupted requests"
                hint="Retry transient provider and network failures automatically"
                checked={settings.retryEnabled}
                onChange={(value) => update({ retryEnabled: value })}
              />
              <SettingsSelect
                label="Retry attempts"
                hint="Maximum attempts for a temporarily failed model request"
                value={String(settings.retryMaxRetries)}
                options={[1, 2, 3, 5, 10].map((value) => ({
                  value: String(value),
                  label: String(value),
                }))}
                onChange={(value) => update({ retryMaxRetries: Number(value) })}
              />
              <SettingsSelect
                label="Tool rounds per run"
                hint="Stop a run after this many tool rounds; Retry continues it"
                value={String(settings.maxTurns)}
                options={[0, 10, 25, 50, 100, 200].map((value) => ({
                  value: String(value),
                  label: value ? String(value) : "No limit",
                }))}
                onChange={(value) => update({ maxTurns: Number(value) })}
              />
              <SettingsToggle
                label="Auto-resize images"
                hint="Resize large images for model compatibility"
                checked={settings.imageAutoResize}
                onChange={(value) => update({ imageAutoResize: value })}
              />
              <SettingsToggle
                label="Codemode"
                hint="Let the agent run scripts that call several tools in one step"
                checked={settings.codemode}
                onChange={(value) => update({ codemode: value })}
              />
              <SettingsToggle
                label="Skill commands"
                hint="Register discovered skills as /skill:name"
                checked={settings.enableSkillCommands}
                onChange={(value) => update({ enableSkillCommands: value })}
              />
              <SettingsSelect
                label="Steering mode"
                hint="How messages sent during a run are delivered"
                value={settings.steeringMode}
                options={[
                  { value: "one-at-a-time", label: "One at a time" },
                  { value: "all", label: "All" },
                ]}
                onChange={(value) =>
                  update({ steeringMode: value as typeof settings.steeringMode })
                }
              />
              <SettingsSelect
                label="Follow-up mode"
                hint="How queued follow-ups are delivered"
                value={settings.followUpMode}
                options={[
                  { value: "one-at-a-time", label: "One at a time" },
                  { value: "all", label: "All" },
                ]}
                onChange={(value) =>
                  update({ followUpMode: value as typeof settings.followUpMode })
                }
              />
              <SettingsToggle
                label="Hide thinking"
                hint="Hide thinking blocks in assistant responses"
                checked={settings.hideThinkingBlock}
                onChange={(value) => update({ hideThinkingBlock: value })}
              />
              <SettingsSelect
                label="Autocomplete max items"
                hint="Visible items in the @ and / picker"
                value={String(settings.autocompleteMaxVisible)}
                options={[7, 10, 15, 20].map((value) => ({
                  value: String(value),
                  label: String(value),
                }))}
                onChange={(value) => update({ autocompleteMaxVisible: Number(value) })}
              />

              <section class="settings-section">
                <header>
                  <b>Skills</b>
                  <small>
                    Project skills are detected automatically from .pi/skills and .agents/skills
                  </small>
                </header>
                {settings.globalSkillRoots.map((root) => (
                  <div class="skill-root" key={root}>
                    <code>{root}</code>
                    <button
                      type="button"
                      aria-label="Remove skills folder"
                      onClick={() =>
                        void controller
                          .removeGlobalSkillRoot(root)
                          .catch((error) => onToast(String(error)))
                      }
                    >
                      <Trash2 size={14} strokeWidth={2} />
                    </button>
                  </div>
                ))}
                <button class="settings-action" type="button" onClick={addSkills}>
                  <Folder size={15} strokeWidth={2} /> Add global skills folder
                </button>
              </section>
              <button class="config-nav" type="button" onClick={() => setSubagentModelsOpen(true)}>
                <div>
                  <b>Subagent models</b>
                  <small>Models for explore and general subagents</small>
                </div>
                <span class="config-nav-value">
                  {subagentCount ? `${subagentCount} custom` : "Main model"}
                </span>
                <ChevronRight size={18} strokeWidth={2} />
              </button>
              <button class="config-nav" type="button" onClick={onCredentials}>
                <div>
                  <b>Provider credentials</b>
                  <small>Sign in or manage API keys</small>
                </div>
                <ChevronRight size={18} strokeWidth={2} />
              </button>
            </div>
          </>
        )}
      </Sheet>
      {subagentModelsOpen && (
        <SubagentModelsSheet
          controller={controller}
          state={state}
          onClose={() => setSubagentModelsOpen(false)}
        />
      )}
    </>
  );
}

type SubagentView =
  | { name: "main" }
  | { name: "provider"; profile: SubagentProfileId }
  | { name: "model"; profile: SubagentProfileId; providerId: ProviderId };

const SUBAGENT_PROFILE_INFO: Record<SubagentProfileId, { name: string; hint: string }> = {
  explore: { name: "Explore", hint: "Read-only research and search" },
  general: { name: "General", hint: "Separable changes and commands" },
};

function SubagentModelsSheet({
  controller,
  state,
  onClose,
}: {
  controller: AgentController;
  state: PublicAgentState;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<SubagentModelSettings>(() =>
    Object.fromEntries(
      Object.entries(state.settings.subagentModels).map(([profile, config]) => [
        profile,
        { ...config },
      ]),
    ),
  );
  const [view, setView] = useState<SubagentView>({ name: "main" });
  const [models, setModels] = useState<Model<any>[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [editingModel, setEditingModel] = useState<{ providerId: ProviderId; modelId: string }>();
  const providers = providerDescriptors(state.settings.customEndpoints);
  const parentProvider = providers.find((item) => item.id === state.settings.providerId);
  const parentModelName = state.model?.name ?? state.settings.modelId;
  const back = () => {
    setError("");
    setView(view.name === "model" ? { name: "provider", profile: view.profile } : { name: "main" });
  };
  useBackAction(
    backActionId("subagent-models"),
    view.name === "main" ? onClose : back,
    !editingModel,
  );
  useEffect(() => {
    if (view.name !== "model") return;
    let cancelled = false;
    setLoading(true);
    setError("");
    setModels([]);
    void controller
      .listProviderModels(view.providerId)
      .then((items) => {
        if (!cancelled) setModels(items);
      })
      .catch((caught) => {
        if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [controller, view.name === "model" ? view.providerId : ""]);
  const setProfile = (profile: SubagentProfileId, config: SubagentModelConfig | undefined) =>
    setDraft((current) => {
      const next = { ...current };
      if (config) next[profile] = config;
      else delete next[profile];
      return next;
    });
  const chooseModel = (profile: SubagentProfileId, providerId: ProviderId, modelId: string) => {
    const existing = draft[profile];
    setProfile(
      profile,
      existing?.providerId === providerId && existing.modelId === modelId
        ? existing
        : { providerId, modelId },
    );
    setError("");
    setView({ name: "main" });
  };
  const profileStatus = (profile: SubagentProfileId) => {
    const info = SUBAGENT_PROFILE_INFO[profile];
    const config = draft[profile];
    const provider = config ? providers.find((item) => item.id === config.providerId) : undefined;
    const endpoint = config
      ? state.settings.customEndpoints.find((item) => item.id === config.providerId)
      : undefined;
    let model: Model<any> | undefined;
    if (config) {
      try {
        model = controller.providers.resolveModelStrict(config.providerId, config.modelId);
      } catch {
        model = undefined;
      }
    }
    const levels = supportedThinkingLevelsFor(model);
    const override = config && endpoint ? endpoint.modelOverrides?.[config.modelId] : undefined;
    const modelName =
      override?.displayName ?? model?.name ?? config?.modelId ?? "Same as main model";
    let thinking: ReturnType<typeof resolveThinkingSelection> | undefined;
    let thinkingValue = config?.thinkingLevel ?? "inherit";
    let thinkingNotice: string | undefined;
    let thinkingError: string | undefined;
    if (config && model) {
      const explicit = config.thinkingLevel !== undefined;
      const requested = config.thinkingLevel ?? state.settings.thinkingLevel;
      thinking = resolveThinkingSelection(model, requested, { allowAutoSole: explicit });
      if (thinking.kind === "auto") {
        thinkingValue = thinking.level;
        thinkingNotice = thinking.notice;
      } else if (thinking.kind === "needs-selection") {
        thinkingValue = config.thinkingLevel ?? "inherit";
        thinkingError = explicit
          ? thinking.notice
          : `Inherited thinking level ${thinkingLevelLabel(requested)} is not supported by ${modelName}. Choose a supported thinking level for this subagent model: ${thinking.supported.map(thinkingLevelLabel).join(", ")}.`;
      }
    }
    const toolsDisabled = Boolean(model && !modelAllowsTools(model));
    return {
      profile,
      info,
      config,
      provider,
      model,
      modelName,
      levels,
      thinking,
      thinkingValue,
      thinkingNotice,
      thinkingError,
      toolsDisabled,
    };
  };
  const profiles = Object.keys(SUBAGENT_PROFILE_INFO) as SubagentProfileId[];
  const statuses = profiles.map(profileStatus);
  const saveBlocked = statuses.some((status) => Boolean(status.thinkingError));
  const hasInherited = statuses.some((status) => !status.config);
  const save = () => {
    if (saveBlocked) return;
    const next: SubagentModelSettings = {};
    for (const status of statuses) {
      if (!status.config) continue;
      next[status.profile] =
        status.thinking?.kind === "auto"
          ? { ...status.config, thinkingLevel: status.thinking.level }
          : { ...status.config };
    }
    controller.settings.update({ subagentModels: next });
    onClose();
  };
  const editingTarget = editingModel
    ? {
        providerId: editingModel.providerId,
        modelId: editingModel.modelId,
        endpoint: state.settings.customEndpoints.find(
          (item) => item.id === editingModel.providerId,
        ),
      }
    : undefined;
  return (
    <>
      <Sheet class="config picker subagent-models" onClose={onClose}>
        {(close) => (
          <>
            <div class="sheet-view subagent-view">
              <header class={`sheet-header${view.name === "main" ? "" : " with-back"}`}>
                {view.name !== "main" && (
                  <button type="button" class="sheet-back" onClick={back} aria-label="Back">
                    <ChevronLeft size={20} strokeWidth={2} />
                  </button>
                )}
                <h2>
                  {view.name === "main"
                    ? "Subagent models"
                    : view.name === "provider"
                      ? `Provider · ${SUBAGENT_PROFILE_INFO[view.profile].name}`
                      : `Model · ${SUBAGENT_PROFILE_INFO[view.profile].name}`}
                </h2>
              </header>
              {view.name === "main" ? (
                <div class="subagent-main">
                  <div class="picker-body subagent-models-body">
                    <p class="custom-model-hint">
                      Defaults to the main model. Custom choices apply only to newly created
                      subagents; running or resumed subagents keep their model.
                    </p>
                    {hasInherited && state.model && !modelAllowsTools(state.model) && (
                      <p class="custom-model-warning config-warning" role="alert">
                        Tool calling is disabled for {state.model.name}. Subagents inheriting the
                        main model will run without tools.
                      </p>
                    )}
                    {statuses.map((status) => {
                      const {
                        profile,
                        info,
                        config,
                        provider,
                        model,
                        modelName,
                        levels,
                        thinkingValue,
                        thinkingNotice,
                        thinkingError,
                        toolsDisabled,
                      } = status;
                      const staleLevel =
                        thinkingError &&
                        config?.thinkingLevel &&
                        !levels.some((level) => level.id === config.thinkingLevel)
                          ? config.thinkingLevel
                          : undefined;
                      return (
                        <section class="subagent-profile" key={profile}>
                          <header>
                            <b>{info.name}</b>
                            <small>{info.hint}</small>
                          </header>
                          <button
                            class="config-nav"
                            type="button"
                            onClick={() => setView({ name: "provider", profile })}
                          >
                            <div>
                              <b>Model</b>
                              <small>
                                {config
                                  ? `${provider?.name ?? config.providerId} · ${config.modelId}`
                                  : `${parentProvider?.name ?? state.settings.providerId} · ${parentModelName}`}
                              </small>
                            </div>
                            <span class="config-nav-value">{modelName}</span>
                            <ChevronRight size={18} strokeWidth={2} aria-hidden="true" />
                          </button>
                          {config && model && levels.length > 0 && (
                            <SettingsSelect
                              label="Thinking"
                              hint="Unset follows the main conversation's level"
                              value={thinkingValue}
                              options={[
                                { value: "inherit", label: "Same as main model" },
                                ...(staleLevel
                                  ? [
                                      {
                                        value: staleLevel,
                                        label: `${thinkingLevelLabel(staleLevel)} (not supported)`,
                                      },
                                    ]
                                  : []),
                                ...levels.map((level) => ({
                                  value: level.id,
                                  label: level.label,
                                })),
                              ]}
                              onChange={(value) =>
                                setProfile(profile, {
                                  ...config,
                                  thinkingLevel:
                                    value === "inherit"
                                      ? undefined
                                      : (value as SubagentModelConfig["thinkingLevel"]),
                                })
                              }
                            />
                          )}
                          {thinkingNotice && (
                            <p class="custom-model-warning config-warning" role="status">
                              {thinkingNotice}
                            </p>
                          )}
                          {thinkingError && (
                            <p class="custom-model-error" role="alert">
                              {thinkingError}
                            </p>
                          )}
                          {toolsDisabled && (
                            <p class="custom-model-warning config-warning" role="alert">
                              Tool calling is disabled for {modelName}. This subagent will run
                              without tools.
                            </p>
                          )}
                          {config && (
                            <button
                              class="text-button subagent-reset"
                              type="button"
                              onClick={() => setProfile(profile, undefined)}
                            >
                              Use main model
                            </button>
                          )}
                        </section>
                      );
                    })}
                  </div>
                  <div class="subagent-actions">
                    <button class="endpoint-remove" type="button" onClick={close}>
                      Cancel
                    </button>
                    <button
                      class="endpoint-save"
                      type="button"
                      disabled={saveBlocked}
                      onClick={save}
                    >
                      Save
                    </button>
                  </div>
                </div>
              ) : view.name === "provider" ? (
                <div class="picker-body">
                  <ProviderPicker
                    state={state}
                    selectedProviderId={draft[view.profile]?.providerId}
                    error=""
                    onPick={(providerId) => {
                      setError("");
                      setView({ name: "model", profile: view.profile, providerId });
                    }}
                  />
                </div>
              ) : (
                <div class="picker-body">
                  {error && <p class="custom-model-error">{error}</p>}
                  {loading ? (
                    <p class="custom-model-hint">Loading models…</p>
                  ) : (
                    <SubagentModelPicker
                      providerId={view.providerId}
                      endpoint={state.settings.customEndpoints.find(
                        (item) => item.id === view.providerId,
                      )}
                      models={models}
                      selectedModelId={draft[view.profile]?.modelId}
                      onPick={(modelId) => chooseModel(view.profile, view.providerId, modelId)}
                      onEditModel={(modelId) =>
                        setEditingModel({ providerId: view.providerId, modelId })
                      }
                    />
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </Sheet>
      {editingTarget?.endpoint && (
        <ModelSettingsSheet
          key={`${editingTarget.endpoint.id}:${editingTarget.modelId}`}
          modelId={editingTarget.modelId}
          override={editingTarget.endpoint.modelOverrides?.[editingTarget.modelId]}
          endpointReasoning={editingTarget.endpoint.reasoning}
          onSave={async (override) => {
            const { providerId, modelId } = editingTarget;
            controller.setModelOverride(providerId, modelId, override);
            try {
              await controller.refreshModels();
              setModels(await controller.listProviderModels(providerId, false));
              setError("");
            } catch (caught) {
              setError(caught instanceof Error ? caught.message : String(caught));
            }
            setEditingModel(undefined);
          }}
          onClose={() => setEditingModel(undefined)}
        />
      )}
    </>
  );
}

function SubagentModelPicker({
  providerId,
  endpoint,
  models,
  selectedModelId,
  onPick,
  onEditModel,
}: {
  providerId: ProviderId;
  endpoint?: CustomEndpoint;
  models: Model<any>[];
  selectedModelId?: string;
  onPick: (modelId: string) => void;
  onEditModel: (modelId: string) => void;
}) {
  const [query, setQuery] = useState("");
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return models.filter((model) => {
      const name = endpoint?.modelOverrides?.[model.id]?.displayName ?? model.name;
      return !needle || `${name} ${model.name} ${model.id}`.toLowerCase().includes(needle);
    });
  }, [models, query, endpoint]);
  const pickCustom = () => {
    const id = sanitizeModelId(query);
    if (!id) return;
    onPick(id);
  };
  const customValid = Boolean(sanitizeModelId(query));
  return (
    <>
      <div class="custom-model">
        <input
          class="model-search"
          type="search"
          aria-label="Search models or enter a model id"
          value={query}
          placeholder={
            providerId === "openrouter"
              ? "Search or paste anthropic/claude-sonnet-4.6"
              : `Search ${models.length} models`
          }
          onInput={(event) => setQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && filtered.length === 0 && customValid) {
              event.preventDefault();
              pickCustom();
            }
          }}
        />
        <button type="button" disabled={!customValid} onClick={pickCustom}>
          Use this id
        </button>
      </div>
      <p class="custom-model-hint">Choose a model, or enter its ID above.</p>
      <div class="model-list">
        {filtered.map((model) => {
          const override = endpoint?.modelOverrides?.[model.id];
          const displayName = override?.displayName ?? model.name;
          return (
            <div
              class={`model-row${selectedModelId === model.id ? " selected" : ""}`}
              key={model.id}
            >
              <button type="button" onClick={() => onPick(model.id)}>
                <span>
                  <b>{displayName}</b>
                  {displayName !== model.id && <code>{model.id}</code>}
                </span>
                <small>
                  {selectedModelId === model.id ? (
                    <Check size={16} strokeWidth={2.2} aria-hidden="true" />
                  ) : (
                    formatTokenCount(model.contextWindow)
                  )}
                </small>
              </button>
              {endpoint && (
                <div class="model-row-actions">
                  <button
                    type="button"
                    class="model-settings-button"
                    aria-label={`Model settings for ${model.id}`}
                    title="Model settings"
                    onClick={() => onEditModel(model.id)}
                  >
                    <SettingsIcon size={15} strokeWidth={2} aria-hidden="true" />
                  </button>
                </div>
              )}
            </div>
          );
        })}
        {filtered.length === 0 && query.trim() && customValid && (
          <button class="use-query" type="button" onClick={pickCustom}>
            Use “{query.trim()}”
          </button>
        )}
        {filtered.length === 0 && !query.trim() && (
          <p class="custom-model-hint">
            {models.length
              ? "No models match that search."
              : "No models are listed. Enter a model ID above."}
          </p>
        )}
      </div>
    </>
  );
}

function SettingsToggle({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <label class="setting-row">
      <span>
        <b>{label}</b>
        <small>{hint}</small>
      </span>
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
    </label>
  );
}

function SettingsSelect({
  label,
  hint,
  value,
  options,
  onChange,
}: {
  label: string;
  hint: string;
  value: string;
  options: Array<{ value: string; label: string }>;
  onChange: (value: string) => void;
}) {
  const selected = options.find((option) => option.value === value)?.label ?? value;
  const choose = () => {
    void pickAcodeSelect(
      label,
      options.map((option) => ({ value: option.value, text: option.label })),
      value,
    ).then((next) => {
      if (next !== undefined) onChange(next);
    });
  };
  return (
    <div class="setting-row">
      <span>
        <b>{label}</b>
        <small>{hint}</small>
      </span>
      <button class="setting-choice" type="button" onClick={choose}>
        <span>{selected}</span>
        <ChevronDown size={14} strokeWidth={2} />
      </button>
    </div>
  );
}

function AttachmentPreviewSheet({
  file,
  onClose,
}: {
  file: { name: string; content: string; encoding?: "text" | "base64" };
  onClose: () => void;
}) {
  const body = file.encoding === "base64" ? "Binary attachment." : file.content;
  return (
    <Sheet class="command-result attachment-preview" onClose={onClose}>
      {() => (
        <>
          <header class="sheet-header">
            <div>
              <h2>{file.name}</h2>
              <small>Pasted content</small>
            </div>
            <div class="sheet-header-actions">
              <CopyButton getText={() => body} label="Copy pasted content" />
            </div>
          </header>
          <div class="command-result-body">
            <pre>{body}</pre>
          </div>
        </>
      )}
    </Sheet>
  );
}

function CommandResultSheet({
  panel,
  onClose,
  onToast,
}: {
  panel: CommandPanelData;
  onClose: () => void;
  onToast: (message: string) => void;
}) {
  const copy = () => {
    void navigator.clipboard
      .writeText(panel.copyText ?? panel.body ?? "")
      .then(() => onToast("Copied"));
  };
  return (
    <Sheet class="command-result" onClose={onClose}>
      {() => (
        <>
          <header class="sheet-header">
            <div>
              <h2>{panel.title}</h2>
              {panel.description && <small>{panel.description}</small>}
            </div>
          </header>
          <div class="command-result-body">
            {panel.rows?.map((row) => (
              <div class="result-row" key={row.label}>
                <span>{row.label}</span>
                <b>{row.value}</b>
              </div>
            ))}
            {panel.body &&
              (panel.markdown ? <Markdown text={panel.body} /> : <pre>{panel.body}</pre>)}
            {(panel.copyText || panel.body) && (
              <button class="settings-action" type="button" onClick={copy}>
                Copy
              </button>
            )}
          </div>
        </>
      )}
    </Sheet>
  );
}

function ConfigSheet({
  controller,
  state,
  initialView,
  onClose,
  onOpenPiSettings,
}: {
  controller: AgentController;
  state: PublicAgentState;
  initialView: "main" | "models";
  onClose: () => void;
  onOpenPiSettings: () => void;
}) {
  const [view, setView] = useState<"main" | "providers" | "models" | "endpoint">(initialView);
  const [editing, setEditing] = useState<CustomEndpoint | "new" | null>(null);
  const [error, setError] = useState("");
  const bodyRef = useRef<HTMLDivElement>(null);
  const firstView = useRef(true);
  const providers = providerDescriptors(state.settings.customEndpoints);
  const provider = providers.find((item) => item.id === state.settings.providerId);
  const effortLevels = thinkingLevelsFor(state.model);
  const thinkingStale = Boolean(
    state.model && !isThinkingLevelSupported(state.model, state.settings.thinkingLevel),
  );
  const thinkingResolution =
    state.model && thinkingStale
      ? resolveThinkingSelection(state.model, state.settings.thinkingLevel)
      : undefined;
  const thinkingNotice =
    thinkingResolution && thinkingResolution.kind !== "ok"
      ? thinkingResolution.notice
      : state.modelNotice;
  const modelToolsOff = Boolean(state.model && !modelAllowsTools(state.model));
  const modelId = state.model?.id ?? state.settings.modelId;
  const modelName = state.model?.name ?? "Choose model";
  useEffect(() => {
    if (view === "models") void controller.refreshModels();
  }, [controller, state.settings.providerId, view]);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    if (firstView.current) {
      firstView.current = false;
      return;
    }
    void fadeInUp(body);
  }, [view]);
  const go = (next: typeof view) => setView(next);
  const back = () => go(view === "endpoint" ? "providers" : "main");
  useBackAction(backActionId("config-view"), back, view !== "main");
  const openEndpoint = (value: CustomEndpoint | "new") => {
    setError("");
    setEditing(value);
    go("endpoint");
  };
  return (
    <Sheet class={`config${view === "main" ? "" : " picker"}`} onClose={onClose}>
      {(close) => (
        <>
          <div ref={bodyRef} class="sheet-view">
            {view === "providers" ? (
              <>
                <header class="sheet-header with-back">
                  <button
                    type="button"
                    class="sheet-back"
                    onClick={() => go("main")}
                    aria-label="Back"
                  >
                    <ChevronLeft size={20} strokeWidth={2} />
                  </button>
                  <h2>Provider</h2>
                </header>
                <div class="picker-body">
                  <ProviderPicker
                    state={state}
                    error={error}
                    onPick={(providerId) => {
                      setError("");
                      void controller
                        .selectProvider(providerId)
                        .then(() => go("models"))
                        .catch((caught) => {
                          setError(caught instanceof Error ? caught.message : String(caught));
                        });
                    }}
                    onAdd={() => openEndpoint("new")}
                  />
                </div>
              </>
            ) : view === "endpoint" ? (
              <>
                <header class="sheet-header with-back">
                  <button type="button" class="sheet-back" onClick={back} aria-label="Back">
                    <ChevronLeft size={20} strokeWidth={2} />
                  </button>
                  <h2>{editing && editing !== "new" ? "Edit endpoint" : "Custom endpoint"}</h2>
                </header>
                <div class="picker-body">
                  <EndpointForm
                    controller={controller}
                    state={state}
                    endpoint={editing === "new" ? undefined : (editing ?? undefined)}
                    onSaved={() => go("models")}
                    onRemoved={() => go("providers")}
                  />
                </div>
              </>
            ) : view === "models" ? (
              <>
                <header class="sheet-header with-back">
                  <button
                    type="button"
                    class="sheet-back"
                    onClick={() => go("main")}
                    aria-label="Back"
                  >
                    <ChevronLeft size={20} strokeWidth={2} />
                  </button>
                  <h2>Model</h2>
                </header>
                <div class="picker-body">
                  <ModelPicker controller={controller} state={state} onPicked={close} />
                </div>
              </>
            ) : (
              <>
                <header class="sheet-header">
                  <h2>Session</h2>
                </header>
                {thinkingNotice && (
                  <p class="custom-model-error config-warning" role="alert">
                    {thinkingNotice}
                  </p>
                )}
                {modelToolsOff && (
                  <p class="custom-model-error config-warning" role="alert">
                    Tool calling is disabled for this model. No tools are offered in requests.
                  </p>
                )}
                <div class="config-row">
                  <div>
                    <b>Permission</b>
                    <small>
                      {
                        PERMISSION_MODES.find((mode) => mode.id === state.settings.permissionMode)
                          ?.hint
                      }
                    </small>
                  </div>
                  <div class="config-pills">
                    {PERMISSION_MODES.map((mode) => (
                      <button
                        type="button"
                        class={state.settings.permissionMode === mode.id ? "selected mode" : ""}
                        key={mode.id}
                        onClick={() => controller.setPermissionMode(mode.id)}
                      >
                        {mode.label}
                      </button>
                    ))}
                  </div>
                </div>
                {effortLevels.length > 0 && (
                  <div class="config-row">
                    <div>
                      <b>Effort</b>
                      <small>Levels this model actually supports</small>
                    </div>
                    <div class="config-pills">
                      {effortLevels.map((level) => (
                        <button
                          type="button"
                          class={state.settings.thinkingLevel === level.id ? "selected effort" : ""}
                          key={level.id}
                          onClick={() => controller.setThinkingLevel(level.id)}
                        >
                          {level.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                <div class="config-row">
                  <div>
                    <b>Auto-compact</b>
                    <small>For this chat; Default follows Pi settings</small>
                  </div>
                  <div class="config-pills">
                    {AUTO_COMPACT_CHOICES.map((choice) => (
                      <button
                        type="button"
                        class={
                          state.chatAutoCompaction === choice.value ? "selected compaction" : ""
                        }
                        key={choice.label}
                        onClick={() =>
                          void controller
                            .setChatAutoCompaction(choice.value)
                            .catch((error) =>
                              showToast(error instanceof Error ? error.message : String(error)),
                            )
                        }
                      >
                        {choice.label}
                      </button>
                    ))}
                  </div>
                </div>
                <button type="button" class="config-nav" onClick={() => go("providers")}>
                  <div>
                    <b>Provider</b>
                    <small>{provider?.hint ?? "Choose a provider"}</small>
                  </div>
                  <span class="config-nav-value">
                    {provider?.name ?? state.settings.providerId}
                  </span>
                  <ChevronRight size={18} strokeWidth={2} aria-hidden="true" />
                </button>
                <button type="button" class="config-nav" onClick={() => go("models")}>
                  <div>
                    <b>Model</b>
                    <small>{modelId}</small>
                  </div>
                  <span class="config-nav-value">{modelName}</span>
                  <ChevronRight size={18} strokeWidth={2} aria-hidden="true" />
                </button>
                <button type="button" class="config-nav" onClick={onOpenPiSettings}>
                  <div>
                    <b>Pi settings</b>
                    <small>Compaction, queues, skills, images, and transport</small>
                  </div>
                  <ChevronRight size={18} strokeWidth={2} aria-hidden="true" />
                </button>
              </>
            )}
          </div>
        </>
      )}
    </Sheet>
  );
}

const AUTO_COMPACT_CHOICES: { label: string; value: boolean | undefined }[] = [
  { label: "Default", value: undefined },
  { label: "On", value: true },
  { label: "Off", value: false },
];

function ProviderPicker({
  state,
  error,
  onPick,
  onAdd,
  selectedProviderId,
}: {
  state: PublicAgentState;
  error: string;
  onPick: (providerId: ProviderId) => void;
  onAdd?: () => void;
  selectedProviderId?: ProviderId;
}) {
  const [query, setQuery] = useState("");
  const providers = providerDescriptors(state.settings.customEndpoints);
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return providers.filter(
      (provider) =>
        !needle ||
        `${provider.name} ${provider.id} ${provider.hint}`.toLowerCase().includes(needle),
    );
  }, [providers, query]);
  const selectedId = selectedProviderId ?? state.settings.providerId;
  const showCustom =
    Boolean(onAdd) && (!query.trim() || "custom".includes(query.trim().toLowerCase()));
  return (
    <>
      <input
        class="model-search"
        autoFocus
        type="search"
        value={query}
        placeholder={`Search ${providers.length} providers`}
        onInput={(event) => setQuery(event.currentTarget.value)}
      />
      {error && <p class="custom-model-error">{error}</p>}
      <div class="model-list">
        {filtered.map((provider) => (
          <div
            class={`model-row${selectedId === provider.id ? " selected" : ""}`}
            key={provider.id}
          >
            <button type="button" onClick={() => onPick(provider.id)}>
              <span>
                <b>{provider.name}</b>
                <code>{provider.hint}</code>
              </span>
              <small>
                {selectedId === provider.id ? (
                  <Check size={16} strokeWidth={2.2} aria-hidden="true" />
                ) : null}
              </small>
            </button>
          </div>
        ))}
        {showCustom && onAdd && (
          <div class="model-row">
            <button type="button" onClick={onAdd}>
              <span>
                <b>Custom</b>
                <code>llama.cpp, vLLM, or any /v1 endpoint</code>
              </span>
            </button>
          </div>
        )}
        {filtered.length === 0 && !showCustom && (
          <p class="custom-model-hint">No providers match that search.</p>
        )}
      </div>
    </>
  );
}

function EndpointForm({
  controller,
  state,
  endpoint,
  onSaved,
  onRemoved,
}: {
  controller: AgentController;
  state: PublicAgentState;
  endpoint?: CustomEndpoint;
  onSaved: (endpoint: CustomEndpoint) => void;
  onRemoved: () => void;
}) {
  const extraIds = endpoint ? (state.settings.customModels[endpoint.id] ?? []) : [];
  const [name, setName] = useState(endpoint?.name ?? "");
  const [baseUrl, setBaseUrl] = useState(endpoint?.baseUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  const [models, setModels] = useState(
    [...new Set([...(endpoint?.models ?? []), ...extraIds])].join("\n"),
  );
  const [modelOverrides, setModelOverrides] = useState<CustomModelOverrides>(() =>
    parseCustomModelOverrides(endpoint?.modelOverrides),
  );
  const [editingModel, setEditingModel] = useState<string>();
  const [busy, setBusy] = useState<"save" | "probe" | "remove" | "">("");
  const [error, setError] = useState("");
  const urlForHints = baseUrl.includes("://")
    ? baseUrl
    : baseUrl.trim()
      ? `http://${baseUrl.trim()}`
      : "";
  const loopback = Boolean(urlForHints) && isLoopbackUrl(urlForHints);
  const save = () => {
    setBusy("save");
    setError("");
    void controller
      .saveCustomEndpoint(
        {
          id: endpoint?.id,
          name,
          baseUrl,
          models,
          fetchModels: true,
          localCompat: true,
          vision: endpoint?.vision ?? false,
          reasoning: endpoint?.reasoning ?? false,
          modelOverrides,
        },
        apiKey,
      )
      .then(({ endpoint: saved, removedApiKey }) => {
        onSaved(saved);
        showToast(
          removedApiKey
            ? `${saved.name} saved. Previous API key removed because the base URL changed.`
            : `${saved.name} saved`,
        );
      })
      .catch((caught) => {
        setError(caught instanceof Error ? caught.message : String(caught));
      })
      .finally(() => setBusy(""));
  };
  const probe = () => {
    setBusy("probe");
    setError("");
    void controller
      .probeCustomEndpointModels(baseUrl, apiKey, endpoint?.id)
      .then((ids) => {
        setModels((current) =>
          [
            ...new Set([
              ...current
                .split(/[\n,]+/)
                .map((item) => item.trim())
                .filter(Boolean),
              ...ids,
            ]),
          ].join("\n"),
        );
      })
      .catch((caught) => {
        setError(caught instanceof Error ? caught.message : String(caught));
      })
      .finally(() => setBusy(""));
  };
  const remove = () => {
    if (!endpoint) return;
    setBusy("remove");
    setError("");
    void controller
      .removeCustomEndpoint(endpoint.id)
      .then(onRemoved)
      .catch((caught) => {
        setError(caught instanceof Error ? caught.message : String(caught));
      })
      .finally(() => setBusy(""));
  };
  const listedModels = parseModelIdList(models);
  const configuredModels = [
    ...new Set([
      ...listedModels,
      ...Object.keys(modelOverrides)
        .map((id) => sanitizeModelId(id))
        .filter((id): id is string => Boolean(id)),
    ]),
  ];
  return (
    <form
      class="endpoint-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy) save();
      }}
    >
      <label class="field-label">
        Name
        <input
          value={name}
          placeholder="llama.cpp"
          autoCapitalize="words"
          onInput={(event) => setName(event.currentTarget.value)}
        />
      </label>
      <label class="field-label">
        Base URL
        <input
          value={baseUrl}
          placeholder="http://192.168.1.10:8080/v1"
          inputMode="url"
          autoCapitalize="none"
          autoCorrect="off"
          onInput={(event) => setBaseUrl(event.currentTarget.value)}
        />
      </label>
      <p class="custom-model-hint">
        Enter your provider's OpenAI-compatible base URL. For a server on your computer, use that
        machine's LAN IP.
      </p>
      {loopback && (
        <p class="endpoint-warn">
          localhost on Android is this phone, not your computer. Use the computer's LAN IP instead.
        </p>
      )}
      <label class="field-label">
        API key (optional)
        <input
          type="password"
          value={apiKey}
          placeholder={
            endpoint ? "Leave blank to keep the saved key" : "Leave blank if not required"
          }
          autoCapitalize="none"
          autoCorrect="off"
          onInput={(event) => setApiKey(event.currentTarget.value)}
        />
      </label>
      {endpoint && (
        <p class="custom-model-hint">
          Changing the base URL clears the saved key unless you enter a replacement. Remove a saved
          key in Provider access to use this endpoint without authentication.
        </p>
      )}
      <label class="field-label">
        Model ids
        <textarea
          value={models}
          placeholder={"qwen2.5-coder\nllama-3.1-8b"}
          onInput={(event) => setModels(event.currentTarget.value)}
        />
      </label>
      <button
        class="text-button"
        type="button"
        disabled={Boolean(busy) || !baseUrl.trim()}
        onClick={probe}
      >
        {busy === "probe" ? "Loading…" : "Load from /models"}
      </button>
      <section class="model-settings-list">
        <header>
          <b>Per-model settings</b>
          <small>
            Optional display name, context window, and supported thinking levels per model ID.
          </small>
        </header>
        {configuredModels.length === 0 && (
          <p class="custom-model-hint">Add a model ID above to configure it.</p>
        )}
        {configuredModels.map((id) => {
          const override = modelOverrides[id];
          return (
            <button
              type="button"
              class="model-settings-entry"
              key={id}
              aria-label={`Model settings for ${id}`}
              onClick={() => setEditingModel(id)}
            >
              <span>
                <b>{override?.displayName || id}</b>
                {override?.displayName && <code>{id}</code>}
              </span>
              <SettingsIcon size={17} strokeWidth={2} aria-hidden="true" />
            </button>
          );
        })}
      </section>
      {error && <p class="custom-model-error">{error}</p>}
      <div class="endpoint-actions">
        <button
          class="endpoint-save"
          type="submit"
          disabled={Boolean(busy) || !name.trim() || !baseUrl.trim()}
        >
          {busy === "save" ? "Saving…" : endpoint ? "Save endpoint" : "Add endpoint"}
        </button>
        {endpoint && (
          <button class="endpoint-remove" type="button" disabled={Boolean(busy)} onClick={remove}>
            {busy === "remove" ? "Removing…" : "Remove"}
          </button>
        )}
      </div>
      {editingModel && (
        <ModelSettingsSheet
          key={editingModel}
          modelId={editingModel}
          override={modelOverrides[editingModel]}
          endpointReasoning={endpoint?.reasoning ?? false}
          onSave={(override) => {
            setModelOverrides((current) => updateModelOverride(current, editingModel, override));
            setEditingModel(undefined);
          }}
          onClose={() => setEditingModel(undefined)}
        />
      )}
    </form>
  );
}

function ModelPicker({
  controller,
  state,
  onPicked,
}: {
  controller: AgentController;
  state: PublicAgentState;
  onPicked: () => void;
}) {
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [editingModel, setEditingModel] = useState<string>();
  const customIds = state.settings.customModels[state.settings.providerId] ?? [];
  const endpoint = state.settings.customEndpoints.find(
    (item) => item.id === state.settings.providerId,
  );
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return state.models.filter(
      (model) => !needle || `${model.name} ${model.id}`.toLowerCase().includes(needle),
    );
  }, [query, state.models]);
  const addCustom = () => {
    try {
      controller.addCustomModel(query);
      setQuery("");
      setError("");
      onPicked();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };
  return (
    <>
      <div class="custom-model">
        <input
          class="model-search"
          type="search"
          aria-label="Search models or enter a model id"
          value={query}
          placeholder={
            state.settings.providerId === "openrouter"
              ? "Search or paste anthropic/claude-sonnet-4.6"
              : `Search ${state.models.length} models`
          }
          onInput={(event) => {
            setQuery(event.currentTarget.value);
            setError("");
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && filtered.length === 0) {
              event.preventDefault();
              addCustom();
            }
          }}
        />
        <button type="button" disabled={!query.trim()} onClick={addCustom}>
          Use this id
        </button>
      </div>
      <p class="custom-model-hint">
        {endpoint
          ? `OpenAI-compatible endpoint at ${endpoint.baseUrl}. Paste a model id or load GET /models.`
          : "Choose a model, or enter its ID above."}
      </p>
      {endpoint && (
        <button
          class="text-button"
          type="button"
          onClick={() => {
            void controller
              .refreshCustomEndpointModels()
              .then(() => {
                setError("");
                setQuery("");
              })
              .catch((caught) => {
                setError(caught instanceof Error ? caught.message : String(caught));
              });
          }}
        >
          Load from /models
        </button>
      )}
      {error && <p class="custom-model-error">{error}</p>}
      <div class="model-list">
        {filtered.map((model) => {
          const custom = customIds.includes(model.id);
          return (
            <div
              class={`model-row${state.model?.id === model.id ? " selected" : ""}`}
              key={model.id}
            >
              <button
                type="button"
                onClick={() => {
                  controller.selectModel(model.id);
                  onPicked();
                }}
              >
                <span>
                  <b>{model.name}</b>
                  {model.name !== model.id && <code>{model.id}</code>}
                </span>
                <small>
                  {state.model?.id === model.id ? (
                    <Check size={16} strokeWidth={2.2} aria-hidden="true" />
                  ) : custom && !endpoint ? (
                    "custom"
                  ) : (
                    `${formatTokenCount(model.contextWindow)}`
                  )}
                </small>
              </button>
              {(endpoint || custom) && (
                <div class="model-row-actions">
                  {endpoint && (
                    <button
                      type="button"
                      class="model-settings-button"
                      aria-label={`Model settings for ${model.id}`}
                      title="Model settings"
                      onClick={() => setEditingModel(model.id)}
                    >
                      <SettingsIcon size={15} strokeWidth={2} aria-hidden="true" />
                    </button>
                  )}
                  {custom && (
                    <button
                      type="button"
                      class="model-remove"
                      aria-label={`Remove ${model.id}`}
                      onClick={() => controller.removeCustomModel(model.id)}
                    >
                      <X size={14} strokeWidth={2} />
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {filtered.length === 0 && query.trim() && (
          <button class="use-query" type="button" onClick={addCustom}>
            Use “{query.trim()}”
          </button>
        )}
      </div>
      {endpoint && editingModel && (
        <ModelSettingsSheet
          key={`${endpoint.id}:${editingModel}`}
          modelId={editingModel}
          override={endpoint.modelOverrides?.[editingModel]}
          endpointReasoning={endpoint.reasoning}
          onSave={async (override) => {
            controller.setModelOverride(endpoint.id, editingModel, override);
            setEditingModel(undefined);
            try {
              await controller.refreshModels();
            } catch (caught) {
              setError(caught instanceof Error ? caught.message : String(caught));
            }
          }}
          onClose={() => setEditingModel(undefined)}
        />
      )}
    </>
  );
}

function formatTokenCount(value: number): string {
  if (value >= 1_000_000 && value % 1_000_000 === 0) return `${value / 1_000_000}M`;
  if (value >= 1000 && value % 1000 === 0) return `${value / 1000}k`;
  return String(value);
}

function updateModelOverride(
  current: CustomModelOverrides,
  modelId: string,
  override: CustomModelOverride | undefined,
): CustomModelOverrides {
  const next = { ...current };
  if (override) next[modelId] = override;
  else delete next[modelId];
  return next;
}

function CompactNotice({
  text,
  workspace,
}: {
  text: string;
  workspace?: PublicAgentState["workspace"];
}) {
  const [open, setOpen] = useState(false);
  return (
    <div class="compact-banner">
      <button
        type="button"
        class="compact-summary"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {text.startsWith("Context reset") ? "Context reset" : "History compacted"}
      </button>
      <Collapse open={open}>
        <Markdown text={text} workspace={workspace} />
      </Collapse>
    </div>
  );
}

function JumpLatest({ visible, onJump }: { visible: boolean; onJump: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  const first = useRef(true);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    if (visible) {
      element.style.pointerEvents = "auto";
      element.tabIndex = 0;
      element.setAttribute("aria-hidden", "false");
    } else {
      element.tabIndex = -1;
      element.setAttribute("aria-hidden", "true");
    }
    void fadeSlide(element, visible, first.current).then(() => {
      if (!visible && element.getAttribute("aria-hidden") === "true")
        element.style.pointerEvents = "none";
    });
    first.current = false;
  }, [visible]);
  return (
    <button
      ref={ref}
      type="button"
      class="jump-latest"
      onClick={onJump}
      aria-hidden={!visible}
      tabIndex={visible ? 0 : -1}
      aria-label="Jump to latest"
    >
      <ArrowDownToLine size={18} strokeWidth={2} aria-hidden="true" />
    </button>
  );
}

function ApprovalPanel({
  approval,
  onApprove,
}: {
  approval: MutationRequest;
  onApprove: (decision: MutationDecision) => void;
}) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    void fadeInUp(element);
  }, [approval.id]);
  return (
    <section ref={ref} class="approval" role="alertdialog" aria-label="Approve agent action">
      <header>
        <span>
          {approval.toolName === "bash"
            ? "Terminal"
            : approval.toolName === "delete_path"
              ? "Delete"
              : approval.toolName.startsWith("acode_")
                ? "Acode"
                : "Edit"}
        </span>
        <strong>{approval.title}</strong>
      </header>
      <pre>{approval.preview}</pre>
      <div class="approval-actions">
        <button type="button" onClick={() => onApprove("deny")}>
          Deny
        </button>
        {approval.once ? null : (
          <button type="button" onClick={() => onApprove("allow-session")}>
            Allow this session
          </button>
        )}
        <button class="primary" type="button" onClick={() => onApprove("allow")}>
          Allow once
        </button>
      </div>
    </section>
  );
}

/** The work log already says how long a turn with tool calls took. */
/**
 * Edit and retry resend the prompt's text, so prompts with images or attached files are left
 * out; mentions and pasted text are part of the text.
 */
function retryable(turn: ChatTurn): boolean {
  return (turn.userParts ?? []).every(
    (part) =>
      part.type === "text" ||
      part.type === "file" ||
      part.type === "paste" ||
      (part.type === "attachment" && part.kind === "paste"),
  );
}

function answerDuration(turn: ChatTurn): string | undefined {
  if (turn.work.length) return undefined;
  const duration = turnDurationMs(turn);
  return duration !== undefined && duration >= 1_000 ? formatWorkDuration(duration) : undefined;
}

function workspaceLabel(chat: ChatSummary, workspaces: WorkspaceInfo[]): string {
  return (
    workspaces.find((workspace) => workspace.id === chat.workspaceId)?.name ||
    chat.workspaceName ||
    "Closed folder"
  );
}

function formatChatTime(timestamp: number): string {
  if (
    !Number.isFinite(timestamp) ||
    timestamp <= 0 ||
    !Number.isFinite(new Date(timestamp).getTime())
  )
    return "";
  const delta = Date.now() - timestamp;
  if (delta < 45_000) return "Just now";
  if (delta < 3_600_000) return `${Math.max(1, Math.round(delta / 60_000))}m ago`;
  if (delta < 22 * 3_600_000) return `${Math.max(1, Math.round(delta / 3_600_000))}h ago`;
  const now = new Date();
  const date = new Date(timestamp);
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (timestamp >= startToday - 86_400_000) return "Yesterday";
  if (now.getFullYear() === date.getFullYear()) {
    return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function groupChatsByRecency(
  chats: ChatSummary[],
): Array<{ id: string; label: string; chats: ChatSummary[] }> {
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const buckets = {
    today: { id: "today", label: "Today", chats: [] as ChatSummary[] },
    yesterday: { id: "yesterday", label: "Yesterday", chats: [] as ChatSummary[] },
    week: { id: "week", label: "This week", chats: [] as ChatSummary[] },
    older: { id: "older", label: "Earlier", chats: [] as ChatSummary[] },
  };
  for (const chat of chats) {
    if (chat.updatedAt >= startToday) buckets.today.chats.push(chat);
    else if (chat.updatedAt >= startToday - 86_400_000) buckets.yesterday.chats.push(chat);
    else if (chat.updatedAt >= startToday - 6 * 86_400_000) buckets.week.chats.push(chat);
    else buckets.older.chats.push(chat);
  }
  return Object.values(buckets).filter((group) => group.chats.length);
}
