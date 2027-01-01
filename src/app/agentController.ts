import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { AuthEvent, AuthPrompt, ImageContent, Model, Provider } from "@earendil-works/pi-ai";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { ToolExposure } from "../tools/toolSearch";
import { sponsorIdentityCleared, sponsorPreferencesChanged } from "../suggestions/preferences";
import { SponsorBudget } from "../suggestions/session";
import { Signal } from "../core/events";
import { BUILT_IN_SLASH_COMMANDS } from "../core/slashCommands";
import { ExtensionRegistry, type ContextContribution } from "../core/extensionRegistry";
import { SettingsStore } from "../core/settings";
import type { PermissionMode } from "../core/schema";
import type {
  AgentFeature,
  AgentSettings,
  ChatSummary,
  ModelSelection,
  MutationDecision,
  ProviderId,
  PublicAgentState,
  RestoredPrompt,
  SessionTreeItem,
  WorkspaceInfo,
} from "../core/types";
import type { QuestionAnswer } from "../ask/types";
import type { Task, TaskStatus } from "../tasks/types";
import { openAcodeUri } from "../platform/deviceImage";
import { collectPromptImages } from "../platform/promptImages";
import { MutationGate } from "../permissions/mutationGate";
import { closeAuthTab, openAuthTab } from "../platform/authTab";
import { PortableCredentialStore } from "../platform/credentials";
import {
  currentUri,
  pathReplacements,
  previousUris,
  type PathReplacement,
} from "../platform/hostPaths";
import { SIGN_IN_SUSPENDED } from "../providers/portableOAuth";
import { createModelCatalogStore } from "../platform/modelCatalogStore";
import { ChatStore, createChatId, type ChatMeta } from "../session/chatStore";
import { fromPiSessionJsonl, storageIsBlank } from "../session/history";
import { ProviderRegistry } from "../providers/providerRegistry";
import { AgentSession, type RevertResult } from "../session/agentSession";
import { pickGlobalSkillsFolder } from "../session/workspaceResources";
import {
  finalizeCustomEndpoint,
  normalizeOpenAIBaseUrl,
  probeOpenAIModels,
  upsertCustomEndpoint,
  type CustomEndpoint,
  type CustomEndpointDraft,
} from "../providers/customEndpoints";
import { sanitizeModelId } from "../providers/customModels";
import { clampThinkingLevel } from "../providers/thinkingLevels";
import { AcodeWorkspace } from "../workspace/acodeWorkspace";
import { searchWorkspaceFiles, type MentionFile } from "../workspace/fileMentions";
import {
  legacyWorkspaceId,
  rootKey,
  sameAccount,
  savedRoot,
  stripCredentials,
} from "../workspace/pathSandbox";
import { settlesWithin } from "../core/settlesWithin";
import { getAvailableWorkspaces, subscribeToSidebarFolders } from "../workspace/sidebarFolders";
import { subscribeToSourceFiles } from "../workspace/sourceFile";

export class AgentController {
  readonly changes = new Signal<PublicAgentState>();
  readonly sponsorBudget = new SponsorBudget();
  readonly settings = new SettingsStore();
  readonly credentials: PortableCredentialStore;
  readonly providers: ProviderRegistry;
  readonly extensions = new ExtensionRegistry();
  #sessionStore = new ChatStore();
  #sessions = new Map<string, AgentSession>();
  #sessionListeners = new Map<string, () => void>();
  #activeId?: string;
  #uiUnsubscribers: Array<() => void> = [];
  #hostUnsubscribers: Array<() => void> = [];
  /** Opening, creating and removing chats run one at a time, in the order they were asked for. */
  #selection: Promise<unknown> = Promise.resolve();
  /** Folders the host has moved since their URIs were saved; asked for once. */
  #moves?: Promise<PathReplacement[]>;
  #pruning: Promise<void> = Promise.resolve();
  /** Chats a prompt is on its way into, with how many; they hold nothing yet but are in use. */
  #sending = new Map<string, number>();
  /** Startup has picked its chat; until then folder events must not pick one. */
  #started = false;
  /** A folder event came during startup and is applied once startup is done. */
  #syncSkipped = false;
  #disposed = false;
  #authAbort?: AbortController;
  #authTabAbort?: AbortController;
  #startup?: Promise<void>;
  #authPrompt?: { resolve(value: string): void; reject(error: Error): void };
  #state: PublicAgentState;

  constructor(ctx: Acode.PluginContext | null) {
    this.credentials = new PortableCredentialStore(ctx, () =>
      this.settings.value.customEndpoints.map((endpoint) => endpoint.id),
    );
    this.providers = new ProviderRegistry(
      this.credentials,
      () => this.settings.value.customModels,
      createModelCatalogStore(ctx),
      () => this.settings.value.customEndpoints,
    );
    this.#state = {
      status: "booting",
      messages: [],
      activities: [],
      queued: [],
      compacting: false,
      models: [],
      settings: this.settings.value,
      usage: { tokens: 0, cost: 0 },
      contextTokens: 0,
      chats: [],
      commands: BUILT_IN_SLASH_COMMANDS,
      tasks: [],
      edits: {},
    };
    this.settings.subscribe(() => {
      this.providers.syncCustomEndpoints();
      this.#activeSession()?.applySettings();
      this.#emit();
    });
    this.#hostUnsubscribers = [
      sponsorPreferencesChanged.subscribe((value) => this.sponsorBudget.consentChanged(value)),
      sponsorIdentityCleared.subscribe(() => this.sponsorBudget.clearCards()),
      subscribeToSidebarFolders(() => {
        void this.#syncWorkspaces().catch((error) => {
          console.warn("AI workspace list could not be refreshed", error);
        });
      }),
      subscribeToSourceFiles(),
    ];
  }

  get state(): PublicAgentState {
    return {
      ...this.#state,
      messages: [...this.#state.messages],
      activities: [...this.#state.activities],
      queued: [...this.#state.queued],
      models: [...this.#state.models],
      commands: [...this.#state.commands],
      tasks: [...this.#state.tasks],
      settings: { ...this.#state.settings },
    };
  }

  get workspaces(): WorkspaceInfo[] {
    return getAvailableWorkspaces();
  }

  async searchFiles(query: string): Promise<MentionFile[]> {
    const workspace = this.#activeSession()?.workspace;
    if (!workspace) return [];
    try {
      return await searchWorkspaceFiles(workspace, query);
    } catch (error) {
      console.warn("AI file mention search failed", error);
      return [];
    }
  }

  async openWorkspaceFile(path: string): Promise<void> {
    const workspace = this.#activeSession()?.workspace;
    if (!workspace) throw new Error("Open a project folder first.");
    const { uri } = workspace.sandbox.resolve(path);
    await openAcodeUri(uri);
  }

  async initialize(): Promise<void> {
    let started!: () => void;
    this.#startup = new Promise((resolve) => {
      started = resolve;
    });
    try {
      await this.#initialize();
    } finally {
      this.#started = true;
      started();
      if (this.#syncSkipped && !this.#disposed)
        void this.#syncWorkspaces().catch((error) => {
          console.warn("AI Agent folders could not be refreshed", error);
        });
    }
  }

  async #initialize(): Promise<void> {
    const pending = await this.credentials.pendingSignIn("openrouter");
    if (pending && pending.expiresAt > Date.now()) {
      await new Promise<void>((resolve) => {
        // Give the recovered listener a head start without holding up the workspace indefinitely.
        const timer = setTimeout(finish, 1_000);
        function finish() {
          clearTimeout(timer);
          unsubscribe();
          resolve();
        }
        const unsubscribe = this.changes.subscribe((state) => {
          const flow = state.authFlow;
          // Ready once the callback listener is live, or once the flow has moved past waiting.
          if (!flow || flow.verificationUri || flow.status !== "waiting") finish();
        });
        void this.loginSubscription("openrouter", true)
          // loginSubscription already exposes failures in the provider sign-in UI.
          .catch(() => undefined)
          .finally(finish);
      });
    } else if (pending) await this.credentials.clearPendingSignIn("openrouter", pending.state);
    await this.#sessionStore.hydrate();
    await this.#followMovedFolders();
    try {
      await this.providers.restoreCatalogs();
    } catch (error) {
      console.warn("Cached Pi model catalogs could not be restored", error);
    }
    const availableModels = await this.providers.refreshModelAvailability(
      this.settings.value.providerId,
    );
    if (
      availableModels.length &&
      !availableModels.some((model) => model.id === this.settings.value.modelId)
    ) {
      const model = preferredModel(this.settings.value.providerId, availableModels);
      this.settings.update({
        modelId: model.id,
        thinkingLevel: clampThinkingLevel(model, this.settings.value.thinkingLevel),
      });
    }
    const workspaces = this.workspaces;
    // Back to the chat that was open, not whichever one in its folder changed last.
    const last = this.#sessionStore.get(this.settings.value.activeChatId);
    let restored = false;
    if (last && workspaces.some((workspace) => workspace.id === last.workspaceId)) {
      try {
        await this.selectChat(last.id);
        restored = true;
      } catch (error) {
        console.warn("The last open AI chat could not be restored", error);
      }
    }
    const remembered = this.settings.value.activeWorkspaceId;
    const moves = restored ? [] : await this.#movedFolders();
    const selected = restored
      ? undefined
      : (workspaces.find((workspace) => workspace.id === remembered) ??
        // 0.7.0 remembered the folder by the id it had then.
        workspaces.find((workspace) => legacyIds(workspace.rootUri, moves).includes(remembered)) ??
        workspaces[0]);
    try {
      if (selected) await this.selectWorkspace(selected.id);
      else if (!restored) {
        this.#state = {
          ...this.#state,
          status: "ready",
          models: this.providers.getModels(this.settings.value.providerId),
          chats: this.#summaries(),
        };
        this.#emit();
      }
    } finally {
      // Also when no chat could be opened: the unused chats of earlier runs are still listed.
      void this.#pruneBlankChats();
    }
    const { providerId, modelId } = this.#model();
    void this.#refreshProviderModel(providerId, modelId);
  }

  async send(
    text: string,
    mode: "steer" | "followUp" = "steer",
    images?: ImageContent[],
  ): Promise<void> {
    const prompt = text.trim();
    const session = this.#activeSession();
    if (!session) throw new Error("Open a project folder before starting the agent.");
    // From here the chat is in use, though nothing is stored until the prompt is submitted.
    const sending = session.id;
    this.#sending.set(sending, (this.#sending.get(sending) ?? 0) + 1);
    try {
      const attached = await collectPromptImages(
        prompt,
        images ?? [],
        session.workspace,
        this.settings.value.imageAutoResize,
      );
      if (this.settings.value.blockImages && attached.length)
        throw new Error("Images are blocked in Pi settings.");
      if (!prompt && !attached.length) return;
      const { providerId } = session.model;
      if (!(await this.providers.models.checkAuth(providerId)))
        throw new Error(`Add a ${providerId} credential before sending a message.`);
      try {
        await session.prompt(prompt, mode, attached);
      } catch (error) {
        this.#state.error = error instanceof Error ? error.message : String(error);
        this.#state.status = "error";
        this.#emit();
        throw error;
      }
    } finally {
      const left = (this.#sending.get(sending) ?? 1) - 1;
      if (left > 0) this.#sending.set(sending, left);
      else this.#sending.delete(sending);
    }
  }

  async addGlobalSkillRoot(): Promise<
    { skills: string[]; prompts: string[]; roots: string[] } | undefined
  > {
    const picked = await pickGlobalSkillsFolder();
    if (!picked) return undefined;
    const roots = [...new Set([...this.settings.value.globalSkillRoots, picked.uri])];
    this.settings.update({ globalSkillRoots: roots });
    return this.#activeSession()?.reloadResources();
  }

  async removeGlobalSkillRoot(uri: string): Promise<void> {
    this.settings.update({
      globalSkillRoots: this.settings.value.globalSkillRoots.filter((root) => root !== uri),
    });
    await this.#activeSession()?.reloadResources();
  }

  async executeSlashCommand(name: string, args: string): Promise<SlashCommandExecution> {
    const session = this.#activeSession();
    if (!session) throw new Error("Open a project folder before running a command.");
    const command = session.snapshot.commands.find(
      (item) => item.name.toLowerCase() === name.toLowerCase(),
    );
    if (!command) throw new Error(`Unknown command: /${name}`);
    if (command.source !== "action") {
      await this.#requireProviderAuth();
      await session.invokeResource(command.name, args);
      return {};
    }
    switch (command.name) {
      case "model":
      case "scoped-models":
        return { action: "models" };
      case "settings":
        return { action: "pi-settings" };
      case "login":
      case "logout":
        return { action: "settings" };
      case "resume":
        return { action: "sessions" };
      case "new":
        await this.newConversation();
        return {};
      case "compact":
        await session.compact(args);
        return {};
      case "name":
        await session.rename(args);
        this.#emit();
        return {};
      case "tasks": {
        const action = args.trim().toLowerCase();
        if (action === "clear") {
          const removed = session.clearAllTasks();
          return {
            message: removed
              ? `Cleared ${removed} task${removed === 1 ? "" : "s"}.`
              : "The task list is already empty.",
          };
        }
        if (action === "clear-completed" || action === "clear completed") {
          const removed = session.clearCompletedTasks();
          return {
            message: removed
              ? `Cleared ${removed} finished task${removed === 1 ? "" : "s"}.`
              : "No finished tasks to clear.",
          };
        }
        return { action: "tasks" };
      }
      case "session": {
        const info = session.sessionInfo();
        return {
          panel: {
            title: "Session details",
            description: info.title,
            rows: [
              { label: "Session ID", value: info.id },
              { label: "Tokens", value: formatTokens(info.tokens) },
              { label: "Cost", value: info.cost > 0 ? `$${info.cost.toFixed(4)}` : "—" },
              { label: "Provider", value: session.model.providerId },
              { label: "Model", value: this.#state.model?.name ?? session.model.modelId },
            ],
          },
        };
      }
      case "tree":
        return { action: "tree" };
      case "fork":
        return { action: "fork" };
      case "clone":
        await this.forkConversation();
        return {};
      case "copy": {
        const copyText = session.latestAssistantText();
        if (!copyText) throw new Error("There is no assistant response to copy yet.");
        return { copyText, message: "Response copied." };
      }
      case "reload": {
        const loaded = await session.reloadResources();
        return { panel: resourcePanel(loaded) };
      }
      case "export": {
        const body = await session.exportJsonl();
        return {
          panel: {
            title: "Export session",
            description: "Pi session JSONL, readable by Pi CLI and /import",
            body,
            copyText: body,
          },
        };
      }
      case "import":
        await this.importConversation();
        return {};
      case "hotkeys":
        return { panel: hotkeysPanel() };
      default:
        throw new Error(`Command /${command.name} is not available in Acode.`);
    }
  }

  async getTreeItems(): Promise<SessionTreeItem[]> {
    return this.#activeSession()?.treeItems() ?? [];
  }

  async contextAt(targetId: string): Promise<{ messages: number; tokens: number } | undefined> {
    return this.#activeSession()?.contextAt(targetId);
  }

  async promptAt(targetId: string): Promise<RestoredPrompt | undefined> {
    return this.#activeSession()?.promptAt(targetId);
  }

  async navigateTree(targetId: string): Promise<string | undefined> {
    return this.#activeSession()?.navigateTree(targetId);
  }

  /** Copy the active branch, or the history before a user message, into a new chat. */
  async forkConversation(targetId?: string): Promise<string | undefined> {
    const session = this.#activeSession();
    const workspace = this.#state.workspace;
    if (!session || !workspace) throw new Error("Open a session before forking it.");
    const { entries, restoredText } = await session.historyUntil(targetId);
    if (!entries.length && !targetId) throw new Error("There is no conversation to clone yet.");
    const tasks = session.taskSnapshot();
    await this.#serialize(() =>
      this.#openChat(createChatId(), workspace, {
        title: `${session.title} (${targetId ? "fork" : "clone"})`,
      }),
    );
    const created = this.#activeSession();
    await created?.importHistory(entries);
    created?.restoreTasks(tasks);
    return restoredText;
  }

  /** Import a Pi CLI session (JSONL) as a new chat. */
  async importConversation(): Promise<void> {
    const workspace = this.#state.workspace;
    if (!workspace) throw new Error("Open a project folder before importing a session.");
    const browser = acode.require("fileBrowser") as FileBrowser | undefined;
    if (typeof browser !== "function") throw new Error("Acode's file picker is unavailable.");
    let picked: SelectedFile;
    try {
      picked = await browser("file", "Choose a Pi session (.jsonl)", true);
    } catch (error) {
      if (/cancel|abort/i.test(error instanceof Error ? error.message : String(error))) return;
      throw error;
    }
    const entries = fromPiSessionJsonl(await acode.fsOperation(picked.url).readFile("utf-8"));
    await this.#serialize(() =>
      this.#openChat(createChatId(), workspace, {
        title: picked.name.replace(/\.(?:jsonl?|txt)$/i, "") || "Imported session",
      }),
    );
    await this.#activeSession()?.importHistory(entries);
  }

  /** Put back the files one turn changed; see `AgentSession.revertRun`. */
  async revertRun(entryId: string, force = false): Promise<RevertResult> {
    const session = this.#activeSession();
    if (!session) throw new Error("Open a session before reverting changes.");
    return session.revertRun(entryId, force);
  }

  /** Stop one running tool call, such as a subagent, without stopping the run. */
  async stopTool(callId: string): Promise<void> {
    await this.#activeSession()?.stopTool(callId);
  }

  async abort(): Promise<RestoredPrompt[]> {
    return (await this.#activeSession()?.abort()) ?? [];
  }

  /** Run the failed turn again from the context as it is, without a new prompt. */
  async continueRun(): Promise<void> {
    const session = this.#activeSession();
    if (!session) throw new Error("Open a session before retrying a run.");
    await this.#requireProviderAuth();
    await session.continueRun();
  }

  async resume(): Promise<void> {
    const session = this.#activeSession();
    if (!session) throw new Error("Open a session before resuming a run.");
    await this.#requireProviderAuth();
    try {
      await session.resume();
    } catch (error) {
      this.#state.error = error instanceof Error ? error.message : String(error);
      this.#state.status = "error";
      this.#emit();
      throw error;
    }
  }

  /**
   * Start a chat in a workspace, given by id or URI; without one, in the folder on screen. A
   * chat nothing has happened in yet is kept, not duplicated.
   */
  newConversation(workspaceIdOrUri?: string): Promise<void> {
    return this.#serialize(() => this.#newConversation(workspaceIdOrUri));
  }

  async #newConversation(workspaceIdOrUri?: string): Promise<void> {
    const workspace = workspaceIdOrUri
      ? this.#findWorkspace(workspaceIdOrUri)
      : // No folder is on screen when the last chat could not be opened at startup.
        (this.#state.workspace ?? this.#findWorkspace(this.settings.value.activeWorkspaceId));
    if (!workspace) throw new Error("Open a project folder before starting the agent.");
    const active = this.#activeSession();
    if (
      active &&
      sameFolder(active.workspace.info, workspace) &&
      (await this.#isBlank(active.id))
    ) {
      this.#emit();
      return;
    }
    await this.#openChat(createChatId(), workspace, {});
    void this.#pruneBlankChats();
  }

  /**
   * An open folder by URI, or by id. Two accounts on one server share an id: then the one on
   * screen is meant, else the one Acode lists first.
   */
  #findWorkspace(idOrUri: string | undefined): WorkspaceInfo | undefined {
    const workspaces = this.workspaces;
    const exact = workspaces.find((workspace) => workspace.rootUri === idOrUri);
    if (exact) return exact;
    const matches = workspaces.filter((workspace) => workspace.id === idOrUri);
    const current = this.#state.workspace;
    return matches.find((workspace) => current && sameFolder(workspace, current)) ?? matches[0];
  }

  /** The open folder a chat belongs to: its own account's, if that is open. */
  #workspaceOf(chatId: string): WorkspaceInfo | undefined {
    const open = this.#sessions.get(chatId)?.workspace.info;
    const meta = this.#sessionStore.get(chatId);
    const id = open?.id ?? meta?.workspaceId;
    const root = open?.rootUri ?? meta?.workspaceRoot;
    const matches = this.workspaces.filter((workspace) => workspace.id === id);
    return (
      matches.find((workspace) => root !== undefined && sameAccount(workspace.rootUri, root)) ??
      matches[0]
    );
  }

  /**
   * Whether nothing has happened in a chat. The title alone proves nothing (a prompt of only
   * images leaves it unchanged), and neither does what an open chat shows (its other
   * branches may hold messages), so the chat's storage is read. Unreadable counts as used.
   */
  async #isBlank(chatId: string): Promise<boolean> {
    const used = () => this.#sending.has(chatId) || this.#sessions.get(chatId)?.blank === false;
    if (used() || this.#sessionStore.get(chatId)?.title !== "New chat") return false;
    const stored = await this.#sessionStore
      .readStorage(chatId, (storage) => storageIsBlank(storage, context))
      .catch(() => false);
    // A prompt may have arrived while the storage was read.
    return stored && !used();
  }

  async refreshWorkspaces(): Promise<void> {
    await this.#syncWorkspaces();
  }

  /** Whether a chat with this id is stored or open. */
  hasChat(chatId: string): boolean {
    return this.#sessions.has(chatId) || this.#sessionStore.get(chatId) !== undefined;
  }

  selectChat(chatId: string): Promise<void> {
    return this.#serialize(() => this.#selectChat(chatId));
  }

  async #selectChat(chatId: string): Promise<void> {
    await this.#sessionStore.hydrate();
    const workspaceId =
      this.#sessions.get(chatId)?.workspace.info.id ?? this.#sessionStore.get(chatId)?.workspaceId;
    // An id nothing is stored under is a deleted chat; opening it must not make a new one.
    if (!workspaceId) throw new Error("That chat is no longer available.");
    const info = this.#workspaceOf(chatId);
    if (!info) throw new Error("Open the workspace for this chat first.");
    await this.#openChat(chatId, info);
  }

  deleteChat(chatId: string): Promise<void> {
    return this.#serialize(async () => {
      await this.#sessionStore.hydrate();
      await this.#removeChat(chatId);
      if (this.#activeId !== chatId) {
        this.#emit();
        return;
      }
      this.#activeId = undefined;
      try {
        await this.#openNextChat();
      } catch (error) {
        // The chat is deleted either way; show that, not its last messages.
        this.#unbindUi();
        this.#applyActiveSnapshot();
        throw error;
      }
    });
  }

  /**
   * After the open chat is deleted: another chat of an open folder, else a new one. Part of
   * the delete, so a chat the user picks meanwhile opens after it and stays.
   */
  async #openNextChat(): Promise<void> {
    const workspaces = this.workspaces;
    const current = this.#findWorkspace(this.#state.workspace?.id);
    const chats = this.#sessionStore
      .list()
      .map((chat) => ({ id: chat.id, folder: this.#workspaceOf(chat.id) }))
      .filter((chat) => chat.folder);
    const next = chats.find((chat) => chat.folder?.rootUri === current?.rootUri) ?? chats[0];
    if (next) {
      try {
        await this.#selectChat(next.id);
        return;
      } catch (error) {
        console.warn("The next AI chat could not be opened", error);
      }
    }
    const workspace = current ?? workspaces[0];
    if (workspace) {
      await this.#newConversation(workspace.rootUri);
      return;
    }
    this.#unbindUi();
    this.#state = { ...this.#state, workspace: undefined };
    this.#applyActiveSnapshot();
  }

  /** Close a chat and delete what is stored of it. */
  async #removeChat(chatId: string): Promise<void> {
    // Closing waits for the chat's tool calls, and one stuck in a file provider never ends. The
    // chats queued behind this must still open, so the delete goes on without it.
    const closing = this.#closeSession(chatId);
    const closed = await settlesWithin(closing, CLOSE_WAIT_MS);
    await this.#sessionStore.remove(chatId);
    this.sponsorBudget.forgetChat(chatId);
    if (!closed)
      // Whatever the call stored when it did end goes too.
      void closing
        .catch(() => undefined)
        .then(() => this.#sessionStore.remove(chatId))
        .catch((error) => console.warn("A deleted AI chat left files behind", error));
  }

  /** Close a chat's session, if it has one open. Its stored chat is untouched. */
  async #closeSession(chatId: string): Promise<void> {
    const session = this.#sessions.get(chatId);
    this.#sessionListeners.get(chatId)?.();
    this.#sessionListeners.delete(chatId);
    this.#sessions.delete(chatId);
    await session?.dispose();
  }

  #serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = () => {
      if (this.#disposed) throw new Error("The AI Agent was closed.");
      return task();
    };
    const pending = this.#selection.then(run, run);
    this.#selection = pending.catch(() => undefined);
    return pending;
  }

  /**
   * Point saved folder URIs at where the host has moved the folders, then give each chat of a
   * moved folder its workspace back.
   */
  async #followMovedFolders(): Promise<void> {
    const moves = await this.#movedFolders();
    const roots = this.settings.value.globalSkillRoots;
    const moved = [...new Set(roots.map((root) => currentUri(root, moves)))];
    if (moved.length !== roots.length || moved.some((root, index) => root !== roots[index]))
      this.settings.update({ globalSkillRoots: moved });
    await this.#rehomeChats();
  }

  #movedFolders(): Promise<PathReplacement[]> {
    this.#moves ??= pathReplacements(undefined, (late) => {
      // The host answered after startup stopped waiting: use the answer now.
      if (this.#disposed || !late.length) return;
      this.#moves = Promise.resolve(late);
      void this.#serialize(() => this.#followMovedFolders())
        .then(() => this.#emit())
        .catch((error) => console.warn("AI chats could not follow their moved folders", error));
    }).catch(() => []);
    return this.#moves;
  }

  /**
   * A workspace id is a hash of the folder's URI, so a chat whose folder got a new URI
   * belongs to no open workspace: it cannot be opened, and its folder looks like one with no
   * chats. Re-link such chats to the open folder that is the same folder: the one the saved
   * root points at once the host's moves are applied, or, for a chat stored before roots were
   * saved, the one whose earlier URIs reproduce the chat's id. Never by folder name.
   */
  async #rehomeChats(): Promise<void> {
    await this.#sessionStore.hydrate();
    const moves = await this.#movedFolders();
    const workspaces = this.workspaces.map((info) => ({
      info,
      root: savedRoot(info.rootUri),
      key: rootKey(info.rootUri),
      earlierIds: undefined as Set<string> | undefined,
    }));
    // A chat that cannot be re-linked now is tried again next time; it must not stop startup.
    const update = (chat: ChatMeta, patch: Partial<ChatMeta>) =>
      this.#sessionStore
        .update(chat.id, patch)
        .catch((error) => console.warn("An AI chat could not be linked to its folder", error));
    for (const chat of this.#sessionStore.list()) {
      // An open session writes its own copy of the row back, so its row is left alone. A
      // folder's URI changes under an open chat only in parts its id leaves out; the host's
      // moves happen between launches.
      if (this.#sessions.has(chat.id)) continue;
      const info = this.#workspaceOf(chat.id);
      if (info) {
        const root = rootToSave(chat, info);
        if (chat.workspaceRoot !== root) await update(chat, { workspaceRoot: root });
        continue;
      }
      const saved = chat.workspaceRoot;
      const home = workspaces.find((workspace) => {
        if (saved !== undefined && rootKey(currentUri(saved, moves)) === workspace.key) return true;
        // Also by id: the host can spell a name with "#" or "%" in its history in a way that
        // no longer matches the saved URI.
        workspace.earlierIds ??= new Set(legacyIds(workspace.info.rootUri, moves));
        return workspace.earlierIds.has(chat.workspaceId);
      });
      if (home)
        await update(chat, {
          workspaceId: home.info.id,
          workspaceName: home.info.name,
          workspaceRoot: home.root,
        });
    }
  }

  /**
   * Delete chats nothing ever happened in, except the one on screen. Every chat is stored as
   * soon as it opens, so without this each abandoned one stays in the list for good.
   */
  #pruneBlankChats(): Promise<void> {
    const prune = async () => {
      let removed = 0;
      try {
        for (const chat of this.#sessionStore.list()) {
          if (this.#disposed) return;
          if (chat.title !== "New chat") continue;
          try {
            if (await this.#serialize(() => this.#removeIfBlank(chat.id))) removed += 1;
          } catch (error) {
            if (!this.#disposed) console.warn("An unused AI chat could not be removed", error);
          }
        }
      } finally {
        if (removed && !this.#disposed) this.#emit();
      }
    };
    this.#pruning = this.#pruning.then(prune, prune);
    return this.#pruning;
  }

  async #removeIfBlank(chatId: string): Promise<boolean> {
    if (chatId === this.#activeId || !(await this.#isBlank(chatId)) || this.#disposed) return false;
    await this.#removeChat(chatId);
    return true;
  }

  /** Resolves once queued chat work and the cleanup of unused chats have finished. */
  async idle(): Promise<void> {
    await this.#pruning;
    await this.#selection;
  }

  setPermissionMode(mode: PermissionMode): void {
    this.settings.update({ permissionMode: mode });
    this.#emit();
  }

  updateTaskStatus(id: string, status: TaskStatus | "deleted"): Promise<void> {
    this.#activeSession()?.updateTaskStatus(id, status);
    return Promise.resolve();
  }

  addTask(subject: string): Promise<Task> {
    const session = this.#activeSession();
    if (!session) return Promise.reject(new Error("Open a session before adding a task."));
    return Promise.resolve(session.addTask(subject));
  }

  clearCompletedTasks(): number {
    return this.#activeSession()?.clearCompletedTasks() ?? 0;
  }

  clearAllTasks(): number {
    return this.#activeSession()?.clearAllTasks() ?? 0;
  }

  selectWorkspace(workspaceIdOrUri: string): Promise<void> {
    return this.#serialize(() => this.#selectWorkspace(workspaceIdOrUri));
  }

  async #selectWorkspace(workspaceIdOrUri: string): Promise<void> {
    // A folder opened since startup may be one whose chats are filed under an earlier URI.
    await this.#rehomeChats();
    const info = this.#findWorkspace(workspaceIdOrUri);
    if (!info) throw new Error("The selected Acode workspace is no longer open.");
    this.settings.update({ activeWorkspaceId: info.id });
    const existing = this.#sessionStore.list().find((item) => {
      // An open chat stays on its account's folder, even while only another account's is open.
      const open = this.#sessions.get(item.id)?.workspace.info;
      if (open) return sameFolder(open, info);
      return this.#workspaceOf(item.id)?.rootUri === info.rootUri;
    });
    if (existing) await this.#openChat(existing.id, info);
    else await this.#openChat(createChatId(), info, {});
  }

  listProviders() {
    return this.providers.descriptors();
  }

  async saveCustomEndpoint(
    draft: CustomEndpointDraft,
    apiKey?: string,
  ): Promise<{ endpoint: CustomEndpoint; removedApiKey: boolean }> {
    const existing = this.settings.value.customEndpoints;
    const endpoint = finalizeCustomEndpoint(draft, existing);
    let models = endpoint.models;
    const replacementKey = apiKey?.trim();
    const key = await this.#customEndpointApiKey(endpoint.baseUrl, replacementKey, draft.id);
    if (endpoint.fetchModels) {
      try {
        const discovered = await probeOpenAIModels(endpoint.baseUrl, key);
        models = [...new Set([...models, ...discovered])].slice(0, 50);
      } catch (error) {
        if (!models.length) throw error;
      }
    }
    if (!models.length)
      throw new Error("Add at least one model id, or load the list from /models.");
    const saved = { ...endpoint, models };
    const customModels = { ...this.settings.value.customModels };
    delete customModels[saved.id];
    let removedApiKey = false;
    if (draft.id && existing.find((item) => item.id === draft.id)?.baseUrl !== saved.baseUrl) {
      // Clear the old credential before publishing a URL that must never receive it.
      await this.credentials.delete(saved.id, undefined, async (credential) => {
        removedApiKey = Boolean(
          credential?.type === "api_key" && credential.key && !replacementKey,
        );
      });
    }
    this.settings.update({
      customEndpoints: upsertCustomEndpoint(existing, saved),
      customModels,
    });
    // A reused probe key may have been removed or replaced while /models was pending.
    if (replacementKey) await this.credentials.setApiKey(saved.id, replacementKey);
    await this.selectProvider(saved.id);
    return { endpoint: saved, removedApiKey };
  }

  async probeCustomEndpointModels(
    baseUrl: string,
    apiKey?: string,
    endpointId?: string,
  ): Promise<string[]> {
    const key = await this.#customEndpointApiKey(baseUrl, apiKey, endpointId);
    return probeOpenAIModels(baseUrl, key);
  }

  async #customEndpointApiKey(
    baseUrl: string,
    apiKey?: string,
    endpointId?: string,
  ): Promise<string | undefined> {
    if (apiKey?.trim()) return apiKey.trim();
    const endpoint = this.settings.value.customEndpoints.find((item) => item.id === endpointId);
    // A saved key belongs to this exact endpoint, never a new destination typed into the form.
    if (!endpoint || endpoint.baseUrl !== normalizeOpenAIBaseUrl(baseUrl)) return undefined;
    const credential = await this.credentials.read(endpoint.id);
    return credential?.type === "api_key" ? credential.key : undefined;
  }

  async removeCustomEndpoint(id: string): Promise<void> {
    const remaining = this.settings.value.customEndpoints.filter((endpoint) => endpoint.id !== id);
    if (remaining.length === this.settings.value.customEndpoints.length) return;
    const customModels = { ...this.settings.value.customModels };
    delete customModels[id];
    const fallback = remaining[0]?.id ?? "openrouter";
    const activeUses = this.#model().providerId === id;
    const defaultUses = this.settings.value.providerId === id;
    this.settings.update({ customEndpoints: remaining, customModels });
    await this.credentials.delete(id);
    if (activeUses) await this.selectProvider(fallback);
    else if (defaultUses) {
      // Only new chats started on it; the open chat keeps its own model.
      const models = await this.providers.refreshModelAvailability(fallback);
      if (models.length)
        this.settings.update({
          providerId: fallback,
          modelId: preferredModel(fallback, models).id,
        });
    }
  }

  async refreshCustomEndpointModels(
    providerId: ProviderId = this.#model().providerId,
  ): Promise<string[]> {
    const endpoint = this.providers.customEndpoint(providerId);
    if (!endpoint) throw new Error("That provider is not a custom OpenAI-compatible endpoint.");
    const discovered = await this.probeCustomEndpointModels(
      endpoint.baseUrl,
      undefined,
      providerId,
    );
    const models = [...new Set([...endpoint.models, ...discovered])].slice(0, 50);
    this.settings.update({
      customEndpoints: upsertCustomEndpoint(this.settings.value.customEndpoints, {
        ...endpoint,
        models,
      }),
    });
    this.#refreshModels();
    return discovered;
  }

  async selectProvider(providerId: ProviderId): Promise<void> {
    const models = await this.providers.refreshModelAvailability(providerId);
    if (!models.length) {
      const endpoint = this.providers.customEndpoint(providerId);
      throw new Error(
        endpoint
          ? "Add a model id for this endpoint, or load the list from /models."
          : `No models are available for this ${providerId} account.`,
      );
    }
    const current = this.#model();
    const currentModel =
      providerId === current.providerId
        ? models.find((model) => model.id === current.modelId)
        : undefined;
    const model = currentModel ?? preferredModel(providerId, models);
    const thinkingLevel = clampThinkingLevel(model, current.thinkingLevel);
    this.#state.models = models;
    this.#state.model = model;
    this.#chooseModel({ providerId, modelId: model.id, thinkingLevel });
    this.#emit();
    void this.#refreshProviderModel(providerId, model.id);
  }

  selectModel(modelId: string): void {
    const { providerId, thinkingLevel } = this.#model();
    const model = this.providers.resolveModel(providerId, modelId);
    this.#state.model = model;
    this.#chooseModel({
      modelId: model.id,
      thinkingLevel: clampThinkingLevel(model, thinkingLevel),
    });
    this.#refreshModels();
    void this.#refreshProviderModel(providerId, model.id);
  }

  addCustomModel(modelId: string): void {
    const id = sanitizeModelId(modelId);
    if (!id) throw new Error("Enter a model id like anthropic/claude-sonnet-4.6");
    const providerId = this.#model().providerId;
    const existing = this.settings.value.customModels[providerId] ?? [];
    if (!this.providers.models.getModel(providerId, id))
      this.settings.update({
        customModels: {
          ...this.settings.value.customModels,
          [providerId]: [...new Set([id, ...existing])],
        },
      });
    const model = this.providers.resolveModel(providerId, id);
    this.#state.model = model;
    this.#chooseModel({ modelId: id });
    this.#refreshModels();
    void this.#refreshProviderModel(providerId, model.id);
  }

  removeCustomModel(modelId: string): void {
    const { providerId, modelId: currentId } = this.#model();
    const remaining = (this.settings.value.customModels[providerId] ?? []).filter(
      (id) => id !== modelId,
    );
    const customModels = { ...this.settings.value.customModels };
    if (remaining.length) customModels[providerId] = remaining;
    else delete customModels[providerId];
    const nextId =
      currentId === modelId
        ? (remaining[0] ??
          this.providers.getModels(providerId).find((model) => model.id !== modelId)?.id)
        : currentId;
    this.settings.update({ customModels });
    if (nextId) this.selectModel(nextId);
    else this.#refreshModels();
  }

  async loadEarlier(): Promise<void> {
    await this.#activeSession()?.loadEarlier();
  }

  /** This chat's auto-compaction: on, off, or undefined to follow Pi settings. */
  async setChatAutoCompaction(enabled: boolean | undefined): Promise<void> {
    const session = this.#activeSession();
    if (!session) throw new Error("Open a session before changing its compaction.");
    await session.setAutoCompaction(enabled);
  }

  setThinkingLevel(level: AgentSettings["thinkingLevel"]): void {
    this.#chooseModel({ thinkingLevel: level });
  }

  async refreshModels(force = false): Promise<void> {
    const { providerId, modelId } = this.#model();
    await this.#refreshProviderModel(providerId, modelId, force);
  }

  async saveApiKey(providerId: ProviderId, key: string): Promise<void> {
    await this.credentials.setApiKey(providerId, key);
    const current = this.#model();
    if (current.providerId === providerId) {
      await this.#refreshProviderModel(providerId, current.modelId, true);
    }
    this.#state.error = undefined;
    this.#emit();
  }

  async loginSubscription(
    providerId: ProviderId,
    resumePending = false,
    advanced = false,
  ): Promise<void> {
    closeAuthTab();
    this.#authTabAbort?.abort();
    this.#authAbort?.abort();
    const abort = new AbortController();
    this.#authAbort = abort;
    this.#state.authFlow = { providerId, status: "waiting", message: "Preparing secure sign-in…" };
    this.#emit();
    try {
      if (providerId === "openrouter" && !resumePending)
        await this.credentials.clearPendingSignIn(providerId);
      abort.signal.throwIfAborted();
      await this.providers.models.login(providerId, "oauth", {
        signal: abort.signal,
        prompt: (prompt) => {
          if (prompt.type === "manual_code")
            return Promise.reject(new Error("Use automatic sign-in or an API key instead."));
          if (!advanced && providerId === "github-copilot" && prompt.type === "text")
            return Promise.resolve("");
          return this.#requestAuthPrompt(providerId, prompt, abort.signal);
        },
        notify: (event) => {
          if (this.#authAbort === abort) this.#onAuthEvent(providerId, event, !resumePending);
        },
      });
      if (abort.signal.aborted) return;
      closeAuthTab();
      this.#state.authFlow = {
        providerId,
        status: "connecting",
        signedIn: true,
        message: "Signed in. Loading your models…",
      };
      this.#emit();
      // A sign-in resumed during startup must not select models until the workspace is restored.
      await this.#startup;
      if (abort.signal.aborted) return;
      await this.selectProvider(providerId);
      if (abort.signal.aborted) return;
      this.#state.authFlow = {
        providerId,
        status: "connected",
        message: "Subscription connected. Choose a model to start chatting.",
      };
      this.#state.error = undefined;
      this.#emit();
    } catch (error) {
      if (abort.signal.aborted || (error instanceof DOMException && error.name === "AbortError"))
        return;
      const message = error instanceof Error ? error.message : String(error);
      this.#state.authFlow = { providerId, status: "error", message };
      this.#emit();
      throw error;
    } finally {
      if (this.#authAbort === abort) {
        closeAuthTab();
        this.#authTabAbort?.abort();
        this.#authAbort = undefined;
      }
    }
  }

  submitSubscriptionPrompt(value: string): void {
    const prompt = this.#authPrompt;
    if (!prompt) return;
    prompt.resolve(value);
  }

  cancelSubscriptionLogin(): void {
    closeAuthTab();
    this.#authTabAbort?.abort();
    this.#authAbort?.abort();
    this.#authAbort = undefined;
    if (this.#state.authFlow?.status === "waiting" || this.#state.authFlow?.status === "connecting")
      this.#state.authFlow = undefined;
    this.#emit();
  }

  async openSignIn(): Promise<void> {
    const flow = this.#state.authFlow;
    const login = this.#authAbort;
    if (!flow?.verificationUri || !login) throw new Error("No sign-in page is ready yet.");
    this.#authTabAbort?.abort();
    const tab = new AbortController();
    this.#authTabAbort = tab;
    const update = (message?: string) => {
      if (this.#authTabAbort !== tab || this.#authAbort !== login) return;
      if (this.#state.authFlow?.status !== "waiting") return;
      this.#state.authFlow = {
        ...this.#state.authFlow,
        browserReturned: true,
        ...(message ? { message } : {}),
      };
      this.#emit();
    };
    this.#state.authFlow = { ...flow, browserReturned: false };
    this.#emit();
    try {
      await openAuthTab(flow.verificationUri, { signal: tab.signal, onReturn: () => update() });
    } catch (error) {
      update(error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  async removeCredential(providerId: ProviderId): Promise<void> {
    if (this.#state.authFlow?.providerId === providerId) this.cancelSubscriptionLogin();
    const flow = this.#state.authFlow;
    const revoked =
      providerId === "chatgpt"
        ? await this.providers.chatgptAccount.disconnect()
        : (await this.providers.models.logout(providerId), true);
    await this.providers.refreshModelAvailability(providerId);
    if (this.#model().providerId === providerId) this.#refreshModels();
    if (this.#state.authFlow === flow) this.#state.authFlow = undefined;
    this.#emit();
    if (!revoked)
      throw new Error(
        "Signed out locally. Remote revocation could not be confirmed; disconnect Acode AI Agent in ChatGPT Settings → Usage.",
      );
  }

  async forgetChatGPTAccount(): Promise<void> {
    if (this.#state.authFlow?.providerId === "chatgpt") this.cancelSubscriptionLogin();
    await this.providers.chatgptAccount.forget();
  }

  async hasCredential(providerId: ProviderId): Promise<boolean> {
    const credential = await this.credentials.read(providerId);
    // Presence only: the provider validates the key, OAuth grant, or environment when used.
    return Boolean(
      credential?.type === "oauth" || credential?.key || Object.keys(credential?.env ?? {}).length,
    );
  }

  async #requireProviderAuth(): Promise<void> {
    const { providerId } = this.#model();
    if (!(await this.providers.models.checkAuth(providerId))) {
      throw new Error(`Add a ${providerId} credential before running this command.`);
    }
  }

  approve(decision: MutationDecision): void {
    this.#activeSession()?.mutationGate.resolve(decision);
  }

  answerQuestionnaire(answers: QuestionAnswer[]): void {
    this.#activeSession()?.questionGate.submit(answers);
  }

  skipQuestionnaire(): void {
    this.#activeSession()?.questionGate.cancel();
  }

  /**
   * Add a Pi tool (`defineTool` from @earendil-works/pi-durable) to every chat. With
   * `exposure: "deferred"` it is loaded through `tool_search` instead of declared on every request.
   */
  registerTool(tool: ToolRegistration, options?: { exposure?: ToolExposure }): () => void {
    const unregister = this.extensions.registerTool(tool, options);
    for (const session of this.#sessions.values()) session.refreshTools();
    return () => {
      unregister();
      for (const session of this.#sessions.values()) session.refreshTools();
    };
  }

  registerProvider(provider: Provider): () => void {
    return this.providers.register(provider);
  }

  registerContext(id: string, source: ContextContribution): () => void {
    return this.extensions.registerContext(id, source);
  }

  registerFeature(feature: AgentFeature): () => void {
    return this.extensions.registerFeature(feature);
  }

  async dispose(): Promise<void> {
    closeAuthTab();
    this.#authTabAbort?.abort();
    // Keep a pending browser sign-in so the next plugin load can still receive its callback.
    this.#authAbort?.abort(SIGN_IN_SUSPENDED);
    for (const unsubscribe of this.#hostUnsubscribers.splice(0)) unsubscribe();
    this.#disposed = true;
    await this.#disposeAllSessions();
    this.changes.clear();
  }

  #onAuthEvent(providerId: ProviderId, event: AuthEvent, openBrowser = true): void {
    if (event.type === "device_code") {
      this.#state.authFlow = {
        providerId,
        status: "waiting",
        browserReturned: true,
        userCode: event.userCode,
        verificationUri: event.verificationUri,
        message:
          providerId === "openai-codex"
            ? "Enter this code in ChatGPT to approve. Enable device-code login in ChatGPT Settings → Security if needed."
            : "Enter this code on the provider page. Acode connects automatically after approval.",
      };
      this.#emit();
      return;
    }
    if (event.type === "auth_url") {
      this.#state.authFlow = {
        providerId,
        status: "waiting",
        browserReturned: !openBrowser,
        verificationUri: event.url,
        message: event.instructions ?? "Complete sign-in in your browser.",
      };
      this.#emit();
      if (openBrowser) void this.openSignIn().catch(() => undefined);
      return;
    }
    const message = event.message;
    const flow = this.#state.authFlow?.providerId === providerId ? this.#state.authFlow : undefined;
    if (event.type === "progress") {
      closeAuthTab();
      this.#authTabAbort?.abort();
      this.#state.authFlow = { providerId, status: "connecting", message };
    } else this.#state.authFlow = { ...flow, providerId, status: "waiting", message };
    this.#emit();
  }

  #requestAuthPrompt(
    providerId: ProviderId,
    prompt: AuthPrompt,
    loginSignal: AbortSignal,
  ): Promise<string> {
    this.#authPrompt?.reject(new Error("A newer sign-in question replaced this one."));
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const finish = (action: () => void) => {
        if (settled) return;
        settled = true;
        loginSignal.removeEventListener("abort", onAbort);
        prompt.signal?.removeEventListener("abort", onAbort);
        if (this.#authPrompt === pending) {
          this.#authPrompt = undefined;
          closeAuthTab();
          this.#authTabAbort?.abort();
        }
        if (this.#state.authFlow?.providerId === providerId) {
          this.#state.authFlow = {
            ...this.#state.authFlow,
            prompt: undefined,
            browserReturned: false,
            message: "Finishing secure sign-in…",
          };
          this.#emit();
        }
        action();
      };
      const onAbort = () =>
        finish(() => reject(new DOMException("Sign-in cancelled", "AbortError")));
      const pending = {
        resolve: (value: string) => finish(() => resolve(value)),
        reject: (error: Error) => finish(() => reject(error)),
      };
      this.#authPrompt = pending;
      this.#state.authFlow = {
        browserReturned: this.#state.authFlow?.browserReturned,
        providerId,
        status: "waiting",
        verificationUri:
          this.#state.authFlow?.providerId === providerId
            ? this.#state.authFlow.verificationUri
            : undefined,
        message: prompt.message,
        prompt: {
          type: prompt.type,
          message: prompt.message,
          ...(prompt.type === "select"
            ? { options: prompt.options.map((option) => ({ ...option })) }
            : { placeholder: prompt.placeholder }),
        },
      };
      loginSignal.addEventListener("abort", onAbort, { once: true });
      prompt.signal?.addEventListener("abort", onAbort, { once: true });
      if (loginSignal.aborted || prompt.signal?.aborted) onAbort();
      else this.#emit();
    });
  }

  #refreshModels(): void {
    this.#state.models = this.providers.getModels(this.#model().providerId);
    this.#emit();
  }

  async #refreshProviderModel(
    providerId: ProviderId,
    modelId: string,
    force = false,
  ): Promise<void> {
    const chatId = this.#activeId;
    let model: Model<any>;
    try {
      const available = await this.providers.refreshModelAvailability(providerId, force);
      const availableModelId = available.some((entry) => entry.id === modelId)
        ? modelId
        : (available[0]?.id ?? modelId);
      model = await this.providers.refreshModel(providerId, availableModelId, force);
    } catch (error) {
      console.warn(`${providerId} model metadata could not be refreshed`, error);
      return;
    }
    // Another chat is showing, or the user picked again while this ran.
    const current = this.#model();
    if (
      this.#activeId !== chatId ||
      current.providerId !== providerId ||
      current.modelId !== modelId
    )
      return;
    const thinkingLevel = clampThinkingLevel(model, current.thinkingLevel);
    if (model.id !== current.modelId || thinkingLevel !== current.thinkingLevel)
      this.#chooseModel({ modelId: model.id, thinkingLevel });
    this.#state.model = model;
    this.#refreshModels();
  }

  /** The active chat's model, or the one a new chat starts with. */
  #model(): ModelSelection {
    const { providerId, modelId, thinkingLevel } =
      this.#activeSession()?.model ?? this.settings.value;
    return { providerId, modelId, thinkingLevel };
  }

  /** Change the active chat's model; new chats start on the latest choice. */
  #chooseModel(patch: Partial<ModelSelection>): void {
    const next = { ...this.#model(), ...patch };
    void this.#activeSession()
      ?.applyModel(next)
      .catch((error) => console.warn("AI model could not be applied to the chat", error));
    this.settings.update(next);
  }

  #emit(): void {
    // The open chat's folder may have come back under another URL; links in the chat use it.
    const followed = this.#activeSession()?.workspace.info;
    if (followed && followed.id === this.#state.workspace?.id) this.#state.workspace = followed;
    this.#state.settings = { ...this.settings.value, ...this.#model() };
    this.#state.chats = this.#summaries();
    this.#state.activeChatId = this.#activeId;
    this.changes.emit(this.state);
  }

  #activeSession(): AgentSession | undefined {
    return this.#activeId ? this.#sessions.get(this.#activeId) : undefined;
  }

  #summaries(): ChatSummary[] {
    return this.#sessionStore.list().map((item) => ({
      id: item.id,
      title: this.#sessions.get(item.id)?.title ?? item.title,
      workspaceId: item.workspaceId,
      updatedAt: item.updatedAt,
      workspaceName:
        this.#sessions.get(item.id)?.workspace.info.name ||
        item.workspaceName ||
        this.workspaces.find((workspace) => workspace.id === item.workspaceId)?.name ||
        "",
      running: this.#sessions.get(item.id)?.snapshot.isRunning ?? false,
    }));
  }

  /**
   * Show a chat. One that is not stored yet is created only when `create` is given; any
   * other unknown id is a deleted chat (`#selectChat` rejects those first; this is the backstop).
   */
  async #openChat(
    chatId: string,
    info: WorkspaceInfo,
    create?: Partial<Pick<ChatMeta, "title">>,
  ): Promise<void> {
    let session = this.#sessions.get(chatId);
    if (!session) {
      await this.#sessionStore.hydrate();
      let meta = this.#sessionStore.get(chatId);
      const workspaceRoot = rootToSave(meta, info);
      const created = !meta;
      if (!meta) {
        if (!create) throw new Error("That chat is no longer available.");
        const now = Date.now();
        meta = {
          id: chatId,
          title: create.title ?? "New chat",
          workspaceId: info.id,
          workspaceName: info.name,
          workspaceRoot,
          createdAt: now,
          updatedAt: now,
        };
        await this.#sessionStore.save(meta);
      } else if (meta.workspaceId === info.id && meta.workspaceRoot !== workspaceRoot) {
        meta = (await this.#sessionStore.update(chatId, { workspaceRoot })) ?? meta;
      }
      session = new AgentSession({
        meta,
        workspace: new AcodeWorkspace(info.rootUri, info.name),
        providers: this.providers,
        extensions: this.extensions,
        settings: () => this.settings.value,
        store: this.#sessionStore,
        mutationGate: new MutationGate(),
      });
      this.#sessions.set(chatId, session);
      this.#sessionListeners.set(
        chatId,
        session.changes.subscribe(() => {
          if (this.#activeId === chatId) this.#applyActiveSnapshot();
          else this.#emit();
        }),
      );
      try {
        await session.initialize();
        if (this.#disposed) throw new Error("The AI Agent was closed.");
      } catch (error) {
        // Shutdown empties the list while a chat is still opening; close this session itself.
        if (this.#sessions.get(chatId) === session)
          await this.#closeSession(chatId).catch(() => undefined);
        else await session.dispose().catch(() => undefined);
        // A chat that never opened has nothing in it; leaving its row would list a dead chat.
        if (created) await this.#sessionStore.remove(chatId).catch(() => undefined);
        this.#emit();
        throw error;
      }
    }
    // The chat on screen stays bound and remembered until the next one has opened.
    this.#unbindUi();
    this.settings.update({ activeWorkspaceId: info.id, activeChatId: chatId });
    this.#activeId = chatId;
    this.#uiUnsubscribers = [
      session.mutationGate.changes.subscribe((approval) => {
        if (this.#activeId === chatId) {
          this.#state.approval = approval;
          this.#emit();
        }
      }),
      session.questionGate.changes.subscribe((questionnaire) => {
        if (this.#activeId === chatId) {
          this.#state.questionnaire = questionnaire;
          this.#emit();
        }
      }),
    ];
    this.#state.workspace = info;
    this.#state.approval = session.mutationGate.pending;
    this.#state.questionnaire = session.questionGate.pending;
    await this.#showChatModel(session);
    this.#applyActiveSnapshot();
  }

  /** Point the picker at the chat's model, falling back when its provider is gone. */
  async #showChatModel(session: AgentSession): Promise<void> {
    if (!this.providers.models.getProvider(session.model.providerId)) {
      const { providerId, modelId, thinkingLevel } = this.settings.value;
      await session.applyModel({ providerId, modelId, thinkingLevel });
    }
    const { providerId, modelId } = session.model;
    this.#state.models = this.providers.getModels(providerId);
    try {
      this.#state.model = this.providers.resolveModel(providerId, modelId);
    } catch {
      this.#state.model = undefined;
    }
    void this.#refreshProviderModel(providerId, modelId);
  }

  #applyActiveSnapshot(): void {
    const session = this.#activeSession();
    const snapshot = session?.snapshot;
    this.#state = {
      ...this.#state,
      status: snapshot?.error ? "error" : snapshot?.isRunning ? "running" : "ready",
      messages: snapshot?.messages ?? [],
      streamingMessage: snapshot?.streamingMessage,
      activities: snapshot?.activities ?? [],
      queued: snapshot?.queued ?? [],
      compacting: snapshot?.compacting ?? false,
      error: snapshot?.error,
      usage: snapshot?.usage ?? { tokens: 0, cost: 0 },
      contextTokens: snapshot?.contextTokens ?? 0,
      commands: snapshot?.commands ?? BUILT_IN_SLASH_COMMANDS,
      tasks: snapshot?.tasks ?? [],
      edits: snapshot?.edits ?? {},
      recovery: snapshot?.recovery,
      retry: snapshot?.retry,
      failure: snapshot?.failure,
      chatAutoCompaction: snapshot?.chatAutoCompaction,
      hasEarlier: snapshot?.hasEarlier,
      model: this.#state.model,
      workspace: session?.workspace.info ?? this.#state.workspace,
    };
    this.#emit();
  }

  #unbindUi(): void {
    for (const unsubscribe of this.#uiUnsubscribers.splice(0)) unsubscribe();
  }

  async #syncWorkspaces(): Promise<void> {
    await this.#serialize(() => this.#rehomeChats());
    // Startup opens the chat that was last open; picking a folder here first would replace it.
    if (!this.#started) {
      this.#syncSkipped = true;
      this.#emit();
      return;
    }
    const workspaces = this.workspaces;
    const currentId = this.#state.workspace?.id;
    if (currentId && !workspaces.some((workspace) => workspace.id === currentId)) {
      if (workspaces[0]) await this.selectWorkspace(workspaces[0].id);
      else {
        // The chat on screen stays open and may be running: what it asks must still be shown.
        this.#state = { ...this.#state, workspace: undefined, status: "ready" };
        this.#emit();
      }
      return;
    }
    if (!currentId && workspaces[0]) {
      await this.selectWorkspace(workspaces[0].id);
      return;
    }
    this.#emit();
  }

  async #disposeAllSessions(): Promise<void> {
    this.#unbindUi();
    for (const unsubscribe of this.#sessionListeners.values()) unsubscribe();
    this.#sessionListeners.clear();
    await Promise.all([...this.#sessions.values()].map((session) => session.dispose()));
    this.#sessions.clear();
    this.#activeId = undefined;
  }
}

/** How long deleting a chat waits for its work to stop before it goes on without it. */
const CLOSE_WAIT_MS = 5_000;

/** Whether two workspaces are one folder of one account. */
function sameFolder(left: WorkspaceInfo, right: WorkspaceInfo): boolean {
  return left.id === right.id && sameAccount(left.rootUri, right.rootUri);
}

/**
 * The folder URI to keep with a chat shown in `info`. A chat opened in another account's folder
 * because its own is closed keeps its account, so it goes back once that one is open again.
 */
function rootToSave(chat: ChatMeta | undefined, info: WorkspaceInfo): string {
  const saved = chat?.workspaceRoot;
  return saved !== undefined && !sameAccount(saved, info.rootUri) ? saved : savedRoot(info.rootUri);
}

/**
 * The ids 0.7.0 and earlier, which hashed a folder's URI as spelled, may have filed its chats
 * under: the URI as given, as the host spells it now, and under each place the host had it
 * before, each with and without a trailing slash.
 */
function legacyIds(rootUri: string, moves: readonly PathReplacement[]): string[] {
  const current = currentUri(rootUri, moves);
  const uris = [rootUri, current, ...previousUris(current, moves)];
  return [
    ...new Set(
      uris.flatMap((uri) => {
        const bare = stripCredentials(uri).replace(/\/+$/, "");
        return [legacyWorkspaceId(bare), legacyWorkspaceId(`${bare}/`)];
      }),
    ),
  ];
}

export type SlashCommandExecution = {
  action?: "models" | "settings" | "pi-settings" | "sessions" | "tree" | "fork" | "tasks";
  message?: string;
  copyText?: string;
  panel?: CommandPanelData;
};

export type CommandPanelData = {
  title: string;
  description?: string;
  rows?: Array<{ label: string; value: string }>;
  body?: string;
  copyText?: string;
  markdown?: boolean;
};

function preferredModel(providerId: ProviderId, models: Model<any>[]): Model<any> {
  const preferred: Partial<Record<ProviderId, string[]>> = {
    openrouter: ["nvidia/nemotron-3.5-lightning:free", "auto"],
    openai: ["gpt-5-mini", "gpt-4.1-mini"],
    "openai-codex": ["gpt-5.6-terra", "gpt-5.4-mini", "gpt-5.4"],
    anthropic: ["claude-haiku-4-5", "claude-sonnet-4-5"],
    google: ["gemini-2.5-flash", "gemini-2.0-flash"],
    xai: ["grok-4.6", "grok-4.5", "grok-4.3"],
    groq: ["openai/gpt-oss-20b", "llama-3.3-70b-versatile"],
  };
  for (const id of preferred[providerId] ?? []) {
    const match = models.find((model) => model.id === id);
    if (match) return match;
  }
  return models[0]!;
}

function formatTokens(tokens: number): string {
  return tokens >= 1000
    ? `${(tokens / 1000).toFixed(tokens >= 10_000 ? 0 : 1)}k tokens`
    : `${tokens} tokens`;
}

function resourcePanel(loaded: {
  skills: string[];
  prompts: string[];
  roots: string[];
}): CommandPanelData {
  const parts = [
    loaded.skills.length
      ? `Skills\n${loaded.skills.map((name) => `• /skill:${name}`).join("\n")}`
      : "Skills\nNone found",
    loaded.prompts.length
      ? `Prompts\n${loaded.prompts.map((name) => `• /${name}`).join("\n")}`
      : "Prompts\nNone found",
  ];
  return {
    title: "Pi resources",
    description: `${loaded.skills.length} skills · ${loaded.prompts.length} prompts`,
    body: parts.join("\n\n"),
    rows: loaded.roots.length
      ? [{ label: "Global roots", value: `${loaded.roots.length} scanned` }]
      : undefined,
  };
}

function hotkeysPanel(): CommandPanelData {
  return {
    title: "Composer shortcuts",
    description: "Keyboard controls available in Acode",
    rows: [
      { label: "Send / steer", value: "Ctrl/⌘ + Enter" },
      { label: "Queue follow-up", value: "Ctrl/⌘ + Shift + Enter" },
      { label: "Commands", value: "Type /" },
      { label: "Files", value: "Type @" },
      { label: "Navigate picker", value: "↑ / ↓" },
      { label: "Choose item", value: "Enter / Tab" },
      { label: "Close picker", value: "Escape" },
    ],
  };
}
