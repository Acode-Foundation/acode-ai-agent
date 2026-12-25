import "./platform/polyfills";
import plugin from "../plugin.json";
import { buildComposerRequest, type ActionSubject, type ComposerRequest } from "./app/agentActions";
import { AgentController } from "./app/agentController";
import { Mailbox } from "./core/events";
import type { ProviderId } from "./core/types";
import { getCodeHighlight } from "./platform/codeHighlight";
import {
  captureEditor,
  pickEditorAction,
  registerHostMenus,
  type HostActionRequest,
} from "./platform/hostMenus";
import { createHomeProject } from "./platform/randomProject";
import { initializeNativeHttp, disposeNativeHttp } from "./platform/nativeHttp";
import { setPluginBaseUrl } from "./platform/pluginAssets";
import { AGENT_ICON_CLASS, installPluginIcon } from "./platform/pluginIcon";
import { mountApp, unmountApp } from "./ui/mount";
import { mountSidebar, unmountSidebar } from "./ui/sidebar/mountSidebar";
import styles from "./ui/styles.css";
import { installWorkingPill } from "./ui/workingPill";
import { closablePageCount } from "./tools/acodeUi";
import { PathSandbox } from "./workspace/pathSandbox";

const OPEN_COMMAND = `${plugin.id}:open`;
const NEW_COMMAND = `${plugin.id}:new-chat`;
const RANDOM_PROJECT_COMMAND = `${plugin.id}:random-project`;
const EDITOR_ACTIONS_COMMAND = `${plugin.id}:editor-actions`;
const ADD_SELECTION_COMMAND = `${plugin.id}:add-selection`;
const COMMANDS = [
  OPEN_COMMAND,
  NEW_COMMAND,
  RANDOM_PROJECT_COMMAND,
  EDITOR_ACTIONS_COMMAND,
  ADD_SELECTION_COMMAND,
];
const TAB_ID = `${plugin.id}:tab`;
const SIDEBAR_ID = `${plugin.id}:sidebar`;

type SidebarApps = Acode.SidebarApps & {
  add(...args: [...Parameters<Acode.SidebarApps["add"]>, { deferUntilVisible: boolean }]): void;
};

type AgentTab = {
  file: Acode.EditorFile;
  root: HTMLElement;
  binding: { chatId?: string };
  inbox: Mailbox<ComposerRequest>;
};

class AcodeAiAgentPlugin {
  #tabs = new Map<string, AgentTab>();
  #controller: AgentController | null = null;
  #starting?: Promise<void>;
  #ready = false;
  #sidebarContainer: HTMLElement | null = null;
  #sidebarApps: Acode.SidebarApps | null = null;
  #disposeHostMenus: (() => void) | null = null;
  #disposeIcon: (() => void) | null = null;
  #disposePill: (() => void) | null = null;

  async init(
    baseUrl: string,
    _$page: Acode.WCPage,
    options: Acode.PluginInitOptions & { preinstalled?: boolean },
  ): Promise<void> {
    setPluginBaseUrl(baseUrl);
    this.#disposeIcon = installPluginIcon();
    const controller = new AgentController(options.ctx);
    this.#controller = controller;
    this.#registerCommands();
    this.#exposeExtensionApi(controller);
    this.#registerSidebar(controller, options.preinstalled === true);
    this.#disposeHostMenus = registerHostMenus(plugin.id, (request) =>
      this.#runHostActionSafely(request),
    );
    if (options.preinstalled) {
      // A browser sign-in can return to a restarted app before the user opens the Agent.
      const pending = await controller.credentials.pendingSignIn("openrouter").catch((error) => {
        console.warn("Could not check for a pending AI sign-in", error);
      });
      if (!pending || pending.expiresAt <= Date.now() || controller !== this.#controller) return;
    }
    await this.#activate(controller).catch(this.#reportError);
  }

  #activate(controller: AgentController): Promise<void> {
    return (this.#starting ??= this.#start(controller).catch((error) => {
      if (this.#controller === controller) this.#starting = undefined;
      throw error;
    }));
  }

  async #start(controller: AgentController): Promise<void> {
    initializeNativeHttp();
    await controller.initialize();
    if (this.#controller !== controller) return;
    this.#disposePill = installWorkingPill({
      state: () => controller.state,
      subscribe: (listener) => controller.changes.subscribe(listener),
      approve: (decision) => controller.approve(decision),
      agentTabActive: () =>
        [...this.#tabs.values()].some((record) => editorManager.activeFile === record.file),
      openChat: () => this.#returnToChat(),
    });

    this.#ready = true;
  }

  async #withAgent<T>(action: (controller: AgentController) => T): Promise<T> {
    const controller = this.#controller;
    if (!controller) throw new Error("AI Agent is not running.");
    if (!this.#ready) await this.#activate(controller);
    if (controller !== this.#controller) throw new Error("AI Agent is not running.");
    return action(controller);
  }

  #reportError = (error: unknown): void => {
    if (!this.#controller) return;
    acode.pushNotification(plugin.name, error instanceof Error ? error.message : String(error), {
      type: "error",
    });
  };

  async destroy(): Promise<void> {
    const controller = this.#controller;
    const starting = this.#starting;
    this.#controller = null;
    this.#starting = undefined;
    this.#ready = false;
    this.#disposeHostMenus?.();
    this.#disposeHostMenus = null;
    this.#disposePill?.();
    this.#disposePill = null;
    this.#removeSidebar();
    await this.#closeTabs();
    this.#disposeIcon?.();
    this.#disposeIcon = null;
    // Initialization can still create a session after the tab has been closed.
    await starting?.catch(() => undefined);
    await controller?.dispose();
    disposeNativeHttp();
    for (const command of COMMANDS) acode.removeCommand(command);
  }

  /**
   * Close the pages and menus covering the editor, then show the chat. Dialogs stay: closing one
   * would answer it.
   */
  #returnToChat(): void {
    const stack = acode.require("actionStack") as Acode.ActionStack | undefined;
    const covering = Math.min(closablePageCount(), stack?.length ?? 0);
    if (covering) stack?.pop(covering);
    this.open();
  }

  open(chatId?: string): void {
    void this.#withAgent((controller) =>
      this.#openTab(TAB_ID, chatId ?? controller.state.activeChatId),
    ).catch(this.#reportError);
  }

  #openTab(tabId: string, chatId?: string): void {
    const controller = this.#controller;
    if (!controller) return;
    const mounted = this.#tabs.get(tabId);
    if (mounted) {
      if (chatId) mounted.binding.chatId = chatId;
      this.#setTabTitle(mounted);
      mounted.file.makeActive();
      return;
    }
    const existing = editorManager.getFile(tabId, "id");
    if (existing) {
      existing.makeActive();
      return;
    }

    const EditorFile = acode.require("EditorFile");
    if (!EditorFile) {
      acode.pushNotification(plugin.name, "EditorFile is required to open the agent tab.", {
        type: "error",
      });
      return;
    }

    const root = document.createElement("div");
    root.className = "acode-agent-root";
    const fileOptions: Acode.FileOptions = {
      id: tabId,
      render: true,
      type: "page",
      content: root,
      tabIcon: `icon ${AGENT_ICON_CLASS}`,
      hideQuickTools: true,
      stylesheets: [styles],
    };
    if (getCodeHighlight()) {
      Object.assign(fileOptions, { highlightStyles: true });
    }
    const file = new EditorFile(plugin.name, fileOptions);
    const record: AgentTab = { file, root, binding: { chatId }, inbox: new Mailbox() };
    this.#tabs.set(tabId, record);
    this.#setTabTitle(record);
    file.onfocus = () => {
      const targetId = record.binding.chatId;
      if (!targetId || controller.state.activeChatId === targetId) return;
      void controller.selectChat(targetId).catch(this.#reportError);
    };
    file.onclose = () => {
      unmountApp(root);
      this.#tabs.delete(tabId);
      const chatId = record.binding.chatId;
      if (chatId && ![...this.#tabs.values()].some((tab) => tab.binding.chatId === chatId))
        controller.sponsorBudget.releaseOptIn(chatId);
    };
    mountApp(
      root,
      controller,
      () => editorManager.activeFile === file,
      (activeChatId) => {
        if (editorManager.activeFile !== file) return;
        record.binding.chatId = activeChatId;
        this.#setTabTitle(record);
      },
      record.inbox,
    );
  }

  #runHostActionSafely(request: HostActionRequest): void {
    void this.#withAgent((controller) => this.#runHostAction(controller, request)).catch(
      this.#reportError,
    );
  }

  async #runHostAction(
    controller: AgentController,
    { action, source }: HostActionRequest,
  ): Promise<void> {
    const subject: ActionSubject =
      source.kind === "terminal"
        ? source
        : { ...source, path: await this.#enterWorkspaceOf(controller, source.uri) };
    if (!controller.state.workspace) throw new Error("Open a project folder to use the AI Agent.");
    const request = buildComposerRequest(action, subject);
    // Prefer a tab already showing the active chat so the request lands where the user expects.
    const chatId = controller.state.activeChatId;
    const tabId =
      [...this.#tabs.entries()].find(([, record]) => record.binding.chatId === chatId)?.[0] ??
      TAB_ID;
    this.#openTab(tabId, chatId);
    const record = this.#tabs.get(tabId);
    if (!record) throw new Error("The AI Agent tab could not be opened.");
    record.inbox.post(request);
  }

  /** Switch to the workspace holding `uri`, preferring the active one; returns its relative path. */
  async #enterWorkspaceOf(
    controller: AgentController,
    uri: string | undefined,
  ): Promise<string | undefined> {
    if (!uri) return undefined;
    const active = controller.state.workspace;
    const candidates = active
      ? [active, ...controller.workspaces.filter((workspace) => workspace.id !== active.id)]
      : controller.workspaces;
    for (const workspace of candidates) {
      const path = new PathSandbox(workspace.rootUri, acode.joinUrl).relative(uri);
      if (!path) continue;
      if (workspace.id !== active?.id) await controller.selectWorkspace(workspace.id);
      return path;
    }
    return undefined;
  }

  #setTabTitle(record: AgentTab): void {
    record.file.setCustomTitle(() => {
      const chat = this.#controller?.state.chats.find((item) => item.id === record.binding.chatId);
      return chat?.title || "AI Agent";
    });
  }

  async #closeTabs(): Promise<void> {
    const tabs = [...this.#tabs.values()];
    this.#tabs.clear();
    await Promise.all(
      tabs.map(async ({ file, root }) => {
        file.onclose = undefined;
        unmountApp(root);
        await file.remove(true, { ignorePinned: true, silentPinned: true });
      }),
    );
  }

  #registerCommands(): void {
    acode.addCommand({
      name: OPEN_COMMAND,
      description: "AI Agent: Open",
      exec: () => {
        this.open();
        return true;
      },
    });
    acode.addCommand({
      name: NEW_COMMAND,
      description: "AI Agent: New conversation",
      exec: () => {
        void this.#withAgent(async (controller) => {
          this.open();
          await controller.newConversation();
        }).catch(this.#reportError);
        return true;
      },
    });
    acode.addCommand({
      name: EDITOR_ACTIONS_COMMAND,
      description: "AI Agent: Ask about selection or file",
      exec: () => {
        void pickEditorAction((request) => this.#runHostActionSafely(request));
        return true;
      },
    });
    acode.addCommand({
      name: ADD_SELECTION_COMMAND,
      description: "AI Agent: Add selection to chat",
      exec: () => {
        const source = captureEditor();
        if (source) this.#runHostActionSafely({ action: "add", source });
        return true;
      },
    });
    acode.addCommand({
      name: RANDOM_PROJECT_COMMAND,
      description: "AI Agent: New Random project",
      exec: () => {
        void this.#withAgent(() => this.#createRandomProject()).catch(this.#reportError);
        return true;
      },
    });
  }

  #registerSidebar(controller: AgentController, lazy: boolean): void {
    const sidebarApps = acode.require("sidebarApps") as SidebarApps | undefined;
    if (!sidebarApps) {
      console.warn(
        "Acode sidebar apps API is unavailable; the Agent editor tab will remain available.",
      );
      return;
    }
    this.#sidebarApps = sidebarApps;
    const mount = (container: HTMLElement) => {
      this.#sidebarContainer = container;
      mountSidebar(container, controller, {
        onOpenAgent: () => this.open(),
        onOpenSession: async (chatId) => {
          this.open(chatId);
          await controller.selectChat(chatId);
        },
        onOpenSessionInNewTab: async (chatId) => {
          this.#openTab(`${TAB_ID}:${chatId}`, chatId);
          await controller.selectChat(chatId);
        },
        onNewSession: async (workspaceId) => {
          this.open();
          await controller.newConversation(workspaceId);
        },
        onCreateProject: (name) => this.#createRandomProject(name),
        onDeleteSession: (chatId) => this.#deleteSession(chatId),
      });
    };
    sidebarApps.add(
      AGENT_ICON_CLASS,
      SIDEBAR_ID,
      "AI Agent",
      lazy ? () => {} : mount,
      false,
      (container) => {
        void this.#withAgent(async () => {
          if (!this.#sidebarContainer) mount(container);
          await controller.refreshWorkspaces();
        }).catch(this.#reportError);
      },
      { deferUntilVisible: lazy },
    );
  }

  #removeSidebar(): void {
    if (this.#sidebarContainer) unmountSidebar(this.#sidebarContainer);
    this.#sidebarContainer = null;
    this.#sidebarApps?.remove(SIDEBAR_ID);
    this.#sidebarApps = null;
  }

  async #createRandomProject(name?: string) {
    const controller = this.#controller;
    if (!controller) throw new Error("The AI Agent is still starting.");
    const workspace = await createHomeProject(name);
    this.open();
    await controller.selectWorkspace(workspace.id);
    return workspace;
  }

  async #deleteSession(chatId: string): Promise<void> {
    const dedicated = [...this.#tabs.entries()].filter(
      ([tabId, record]) => tabId !== TAB_ID && record.binding.chatId === chatId,
    );
    await Promise.all(
      dedicated.map(async ([tabId, { file, root }]) => {
        this.#tabs.delete(tabId);
        file.onclose = undefined;
        unmountApp(root);
        await file.remove(true, { ignorePinned: true, silentPinned: true });
      }),
    );
    await this.#controller?.deleteChat(chatId);
  }

  #exposeExtensionApi(controller: AgentController): void {
    acode.define(
      `${plugin.id}.runtime`,
      Object.freeze({
        version: 1,
        registerTool: controller.registerTool.bind(controller),
        registerProvider: controller.registerProvider.bind(controller),
        registerContext: controller.registerContext.bind(controller),
        registerFeature: controller.registerFeature.bind(controller),
        selectProvider: (id: ProviderId) => this.#withAgent((agent) => agent.selectProvider(id)),
        open: this.open.bind(this),
      }),
    );
  }
}

const instance = new AcodeAiAgentPlugin();

if (window.acode) {
  acode.setPluginInit(plugin.id, async (baseUrl, $page, options) =>
    instance.init(baseUrl, $page, options),
  );
  acode.setPluginUnmount(plugin.id, () => instance.destroy());
}
