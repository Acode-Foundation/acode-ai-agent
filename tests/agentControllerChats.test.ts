// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AgentController } from "../src/app/agentController";
import type { MutationGate } from "../src/permissions/mutationGate";
import { ChatStore, type ChatMeta } from "../src/session/chatStore";
import type { AcodeWorkspace } from "../src/workspace/acodeWorkspace";
import { legacyWorkspaceId, workspaceId } from "../src/workspace/pathSandbox";

// What the stand-in sessions and stored chats hold, set by each test.
const chats = vi.hoisted(() => ({
  /** Chats whose open session shows something. Says nothing about what is stored. */
  used: new Set<string>(),
  /** Chats whose session fails to open. */
  broken: new Set<string>(),
  /** Stored chats read as holding messages, whatever their title. */
  storedHaveMessages: false,
  /** Reading a stored chat fails. */
  storedUnreadable: false,
  /** How long a session takes to open. */
  openDelay: 0,
  /** Chats whose session has started opening, in order. */
  opening: [] as string[],
  /** Chats whose session was closed after it had finished opening, in order. */
  closedOnceOpen: [] as string[],
  /** Each chat's stand-in session. */
  sessions: new Map<string, { mutationGate: unknown; changes: { emit(): void } }>(),
  /** Chats whose session does not finish closing until this resolves. */
  stuckClosing: new Map<string, Promise<void>>(),
}));

vi.mock("../src/session/agentSession", () => {
  class Emitter {
    #listeners = new Set<(value?: unknown) => void>();
    subscribe(listener: (value?: unknown) => void) {
      this.#listeners.add(listener);
      return () => this.#listeners.delete(listener);
    }
    emit() {
      for (const listener of this.#listeners) listener();
    }
    clear() {
      this.#listeners.clear();
    }
  }
  class AgentSession {
    readonly id: string;
    readonly workspace: unknown;
    readonly mutationGate: unknown;
    readonly changes = new Emitter();
    readonly questionGate = { changes: new Emitter(), pending: undefined };
    #meta: ChatMeta;
    #ready = false;
    #settled = false;
    constructor(options: { meta: ChatMeta; workspace: unknown; mutationGate: unknown }) {
      this.id = options.meta.id;
      this.#meta = { ...options.meta };
      this.workspace = options.workspace;
      this.mutationGate = options.mutationGate;
      chats.sessions.set(this.id, this);
    }
    get title() {
      return this.#meta.title;
    }
    get model() {
      return { providerId: "openrouter", modelId: "auto", thinkingLevel: "off" };
    }
    get blank() {
      return this.#ready && this.#meta.title === "New chat" && !chats.used.has(this.id);
    }
    get snapshot() {
      return {
        messages: chats.used.has(this.id) ? [{ id: `message of ${this.id}` }] : [],
        activities: [],
        queued: [],
        commands: [],
        tasks: [],
        edits: {},
        isRunning: false,
        compacting: false,
        hasEarlier: false,
        usage: { tokens: 0, cost: 0 },
        contextTokens: 0,
      };
    }
    async initialize() {
      chats.opening.push(this.id);
      try {
        if (chats.openDelay) await new Promise((resolve) => setTimeout(resolve, chats.openDelay));
        if (chats.broken.has(this.id) || chats.broken.has("*")) throw new Error("storage is gone");
        this.#ready = true;
      } finally {
        this.#settled = true;
      }
    }
    async applyModel() {}
    applySettings() {}
    async dispose() {
      await chats.stuckClosing.get(this.id);
      if (this.#settled) chats.closedOnceOpen.push(this.id);
    }
  }
  return { AgentSession };
});

vi.mock("../src/session/history", async (original) => {
  const actual = await original<typeof import("../src/session/history")>();
  return {
    ...actual,
    storageIsBlank: async (...args: Parameters<typeof actual.storageIsBlank>) => {
      if (chats.storedUnreadable) throw new Error("corrupt");
      return !chats.storedHaveMessages && actual.storageIsBlank(...args);
    },
  };
});

type Folder = { url: string; title: string };
let folders: Folder[] = [];
const controllers: AgentController[] = [];

const container = (uuid: string) =>
  `file:///var/mobile/Containers/Data/Application/${uuid}/Library/NoCloud`;
const UUID_A = "0A1B2C3D-0000-4000-8000-00000000000A";
const UUID_B = "0A1B2C3D-0000-4000-8000-00000000000B";
const UUID_C = "0A1B2C3D-0000-4000-8000-00000000000C";
const project = (uuid: string, name = "ember-orbit-10"): Folder => ({
  url: `${container(uuid)}/public/${name}`,
  title: name,
});
const OTHER: Folder = { url: "file:///storage/emulated/0/other", title: "other" };
/** A project in Acode's Home on Android, as this plugin opens it or as the file browser does. */
const homeProject = (spelling: "plain" | "slash" = "plain"): Folder => ({
  url: `file:///data/user/0/com.foxdebug.acode/files/public/quiet-forge-19${spelling === "slash" ? "/" : ""}`,
  title: "quiet-forge-19",
});
const inProject = (uuid: string) => ({ workspaceId: workspaceId(project(uuid).url) });

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("offline");
    }),
  );
  localStorage.clear();
  chats.used.clear();
  chats.broken.clear();
  chats.storedHaveMessages = false;
  chats.storedUnreadable = false;
  chats.openDelay = 0;
  chats.opening.length = 0;
  chats.closedOnceOpen.length = 0;
  chats.stuckClosing.clear();
  folders = [];
  const host = {
    require: (name: string) => (name === "addedfolder" ? folders : undefined),
    joinUrl: (base: string, path: string) => `${base.replace(/\/+$/, "")}/${path}`,
    pushNotification: vi.fn(),
  };
  vi.stubGlobal("acode", host);
  Object.assign(window, { acode: host, editorManager: { on: vi.fn(), off: vi.fn(), files: [] } });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(async () => {
  for (const controller of controllers.splice(0)) await controller.dispose().catch(() => undefined);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function launch(): Promise<AgentController> {
  const controller = new AgentController(null);
  controllers.push(controller);
  await controller.initialize();
  return controller;
}

/** One app session: start, let the cleanup of unused chats finish, and quit. */
async function relaunch(use?: (controller: AgentController) => Promise<void>): Promise<void> {
  const controller = await launch();
  await use?.(controller);
  await controller.idle();
  await controller.dispose();
  controllers.splice(controllers.indexOf(controller), 1);
}

async function seed(rows: Array<Partial<ChatMeta> & Pick<ChatMeta, "id">>): Promise<void> {
  const store = new ChatStore();
  for (const [index, row] of rows.entries())
    await store.save({
      title: "New chat",
      workspaceId: "none",
      workspaceName: "ember-orbit-10",
      createdAt: 1_000 + index,
      updatedAt: 1_000 + index,
      ...row,
    });
}

/** The host's record of where the app's folders were, as Acode for iOS reports it. */
function iosHost(earlier: string[], current: string, exec?: () => void): void {
  vi.stubGlobal("cordova", {
    platformId: "ios",
    exec:
      exec ??
      ((success: (value: unknown) => void, _failure: unknown, service: string, action: string) => {
        if (service !== "File" || action !== "getPathReplacements") throw new Error("unexpected");
        success(earlier.map((uuid) => ({ from: container(uuid), to: container(current) })));
      }),
  });
}

const titles = (controller: AgentController) => controller.state.chats.map((chat) => chat.title);

test("a folder whose URI stays the same keeps one chat across launches", async () => {
  folders = [{ url: "file:///data/user/0/com.foxdebug.acode/files/public/app", title: "app" }];
  for (let count = 0; count < 4; count += 1) await relaunch();
  const controller = await launch();
  expect(controller.state.chats).toHaveLength(1);
  expect(controller.state.activeChatId).toBe(controller.state.chats[0]!.id);
});

test("a chat follows its folder when iOS moves the app container", async () => {
  await seed([{ id: "real", title: "Fix the build", ...inProject(UUID_A) }]);
  folders = [project(UUID_A)];
  await relaunch(async (controller) => {
    expect(controller.state.activeChatId).toBe("real");
  });
  iosHost([UUID_A], UUID_B);
  folders = [project(UUID_B)];
  await relaunch(async (controller) => {
    expect(controller.state.activeChatId).toBe("real");
  });
  // The host lists every earlier container, in no useful order.
  iosHost([UUID_B, UUID_A], UUID_C);
  folders = [project(UUID_C)];
  const controller = await launch();
  expect(controller.state.chats).toHaveLength(1);
  expect(controller.state.chats[0]!.workspaceId).toBe(workspaceId(project(UUID_C).url));
  await expect(controller.selectChat("real")).resolves.toBeUndefined();
});

test("a folder in another app's container is not taken for the moved one", async () => {
  // Same path below the container, but the host never had this container as its own.
  const theirs = { url: `${container(UUID_A)}/public/ember-orbit-10`, title: "ember-orbit-10" };
  await seed([
    {
      id: "theirs",
      title: "Theirs",
      workspaceId: workspaceId(theirs.url),
      workspaceRoot: theirs.url,
    },
  ]);
  iosHost([UUID_C], UUID_B);
  folders = [project(UUID_B)];
  const controller = await launch();
  expect(controller.state.chats.find((chat) => chat.id === "theirs")?.workspaceId).toBe(
    workspaceId(theirs.url),
  );
  expect(controller.state.activeChatId).not.toBe("theirs");
});

test("chats stored before the root was saved are found through the host's path history", async () => {
  const old = (uuid: string) => workspaceId(project(uuid).url);
  await seed([
    { id: "real", title: "Create a full stack todo list", workspaceId: old(UUID_A) },
    { id: "empty-a", workspaceId: old(UUID_A) },
    { id: "empty-b", workspaceId: old(UUID_B) },
    { id: "elsewhere", title: "Other project", workspaceId: workspaceId("file:///else/app") },
  ]);
  folders = [project(UUID_C)];
  iosHost([UUID_A, UUID_B], UUID_C);
  const controller = await launch();
  await controller.idle();
  const current = workspaceId(project(UUID_C).url);
  const byId = new Map(controller.state.chats.map((chat) => [chat.id, chat]));
  expect(byId.get("real")?.workspaceId).toBe(current);
  // The unused chats each earlier install left behind are gone, but for the one on screen.
  expect(controller.state.chats.filter((chat) => chat.title === "New chat")).toHaveLength(1);
  expect(byId.get("elsewhere")?.workspaceId).toBe(workspaceId("file:///else/app"));
  await controller.selectChat("real");
  expect(controller.state.activeChatId).toBe("real");
  // The newest chat of the folder opened at startup; no chat was made for the "new" folder.
  expect(controller.state.chats).toHaveLength(3);
});

test("a folder with the same name somewhere else does not take the chats", async () => {
  await seed([
    {
      id: "real",
      title: "Fix the build",
      ...inProject(UUID_A),
      workspaceRoot: project(UUID_A).url,
    },
    { id: "legacy", title: "Older", ...inProject(UUID_A) },
  ]);
  folders = [{ url: "file:///storage/emulated/0/ember-orbit-10", title: "ember-orbit-10" }];
  const controller = await launch();
  await controller.idle();
  for (const id of ["real", "legacy"]) {
    expect(controller.state.chats.find((chat) => chat.id === id)?.workspaceId).toBe(
      workspaceId(project(UUID_A).url),
    );
    await expect(controller.selectChat(id)).rejects.toThrow("Open the workspace");
  }
});

test("a chat stored under the folder's other slash spelling is found", async () => {
  const filed = (uuid: string) => legacyWorkspaceId(`${project(uuid).url}/`);
  await seed([
    { id: "slash", title: "With slash", workspaceId: filed(UUID_A) },
    { id: "moved", title: "Moved", workspaceId: filed(UUID_B) },
  ]);
  iosHost([UUID_B], UUID_A);
  folders = [project(UUID_A)];
  const controller = await launch();
  const current = workspaceId(project(UUID_A).url);
  expect(controller.state.chats.map((chat) => chat.workspaceId)).toEqual([current, current]);
});

test.each([
  ["plain", "slash"],
  ["slash", "plain"],
  ["slash", "slash"],
  ["plain", "plain"],
] as const)(
  "on Android a chat 0.7.0 filed under the %s spelling opens in the folder spelled %s",
  async (filed, opened) => {
    // 0.7.0 hashed the URI as Acode spelled it, and Android has no path history to consult.
    await seed([
      { id: "real", title: "Ship it", workspaceId: legacyWorkspaceId(homeProject(filed).url) },
    ]);
    folders = [homeProject(opened)];
    const controller = await launch();
    await controller.idle();
    expect(controller.state.activeChatId).toBe("real");
    expect(titles(controller)).toEqual(["Ship it"]);
  },
);

test("an open chat stays usable when its folder is reopened under the other spelling", async () => {
  folders = [homeProject(), OTHER];
  const controller = await launch();
  const chat = controller.state.activeChatId!;
  chats.used.add(chat);
  // Closed in Acode, then opened again from its file browser, which adds a slash.
  folders = [OTHER];
  await controller.refreshWorkspaces();
  expect(controller.state.workspace?.name).toBe("other");
  folders = [OTHER, homeProject("slash")];
  await controller.refreshWorkspaces();
  await controller.selectChat(chat);
  expect(controller.state.activeChatId).toBe(chat);
  // Its session is the one it had: closing it could cut off an Undo or a run still going.
  expect(chats.opening.filter((id) => id === chat)).toHaveLength(1);
  expect(chats.closedOnceOpen).not.toContain(chat);
  // It works in the folder as Acode has it open now.
  expect(controller.state.workspace?.rootUri).toBe(homeProject("slash").url);
  // Going to the folder itself finds that chat; it does not start another.
  await controller.selectWorkspace(OTHER.url);
  await controller.selectWorkspace(homeProject("slash").url);
  await controller.idle();
  expect(controller.state.activeChatId).toBe(chat);
  expect(
    controller.state.chats.filter((item) => item.workspaceName === "quiet-forge-19"),
  ).toHaveLength(1);
});

test("the chat on screen shows its folder's URL as soon as Acode reopens it another way", async () => {
  folders = [homeProject()];
  const controller = await launch();
  const chat = controller.state.activeChatId!;
  chats.used.add(chat);
  expect(controller.state.workspace?.rootUri).toBe(homeProject().url);
  // Nothing is selected again: the folder event alone brings the new URL to the chat view.
  folders = [homeProject("slash")];
  await controller.refreshWorkspaces();
  expect(controller.state.activeChatId).toBe(chat);
  expect(controller.state.workspace?.rootUri).toBe(homeProject("slash").url);
  expect(chats.opening.filter((id) => id === chat)).toHaveLength(1);
});

test("startup returns to the folder 0.7.0 remembered under its slash spelling", async () => {
  folders = [OTHER, homeProject("slash")];
  const setup = new AgentController(null);
  setup.settings.update({
    // The chat that was open is gone, so the remembered folder decides.
    activeChatId: "deleted",
    activeWorkspaceId: legacyWorkspaceId(homeProject("slash").url),
  });
  await setup.dispose();
  const controller = await launch();
  expect(controller.state.workspace?.name).toBe("quiet-forge-19");
});

test("a remote folder 0.7.0 knew with a slash before its options is found without it", async () => {
  const site = (slash: string) => `ftp://alice:secret@ftp.example.com:21/www${slash}?mode=passive`;
  await seed([{ id: "real", title: "Deploy", workspaceId: legacyWorkspaceId(site("/")) }]);
  folders = [{ url: site(""), title: "www" }];
  const controller = await launch();
  await controller.idle();
  expect(controller.state.activeChatId).toBe("real");
  expect(titles(controller)).toEqual(["Deploy"]);
});

test("two accounts on one server stay two projects; one folder spelled twice is one", async () => {
  const site = (user: string, slash: string) =>
    `ftp://${user}:secret@ftp.example.com:21/site${slash}?mode=passive`;
  folders = [
    { url: site("alice", "/"), title: "site" },
    { url: site("bob", "/"), title: "site" },
    { url: site("alice", ""), title: "site" },
  ];
  const controller = await launch();
  expect(controller.workspaces.map((workspace) => workspace.rootUri)).toEqual([
    site("alice", "/"),
    site("bob", "/"),
  ]);
});

test("a folder Acode has open under both spellings is one project with one chat", async () => {
  await seed([
    { id: "real", title: "Ship it", workspaceId: legacyWorkspaceId(homeProject("slash").url) },
  ]);
  folders = [homeProject(), homeProject("slash")];
  const controller = await launch();
  await controller.idle();
  expect(controller.workspaces.map((workspace) => workspace.rootUri)).toEqual([homeProject().url]);
  expect(controller.state.activeChatId).toBe("real");
  expect(controller.state.chats).toHaveLength(1);
});

test("unused chats are removed even when startup could not open a chat", async () => {
  await seed([
    { id: "stale", ...inProject(UUID_A), updatedAt: 10 },
    { id: "real", title: "Kept", ...inProject(UUID_A), updatedAt: 99 },
  ]);
  folders = [project(UUID_A)];
  chats.broken.add("real");
  const controller = new AgentController(null);
  controllers.push(controller);
  await expect(controller.initialize()).rejects.toThrow("storage is gone");
  await controller.idle();
  expect(controller.hasChat("stale")).toBe(false);
  expect(controller.hasChat("real")).toBe(true);
});

test("a chat still opening when the plugin shuts down is closed once it has opened", async () => {
  await seed([{ id: "real", title: "Fix the build", ...inProject(UUID_A) }]);
  folders = [project(UUID_A)];
  chats.openDelay = 60;
  const controller = new AgentController(null);
  controllers.push(controller);
  const started = controller.initialize().catch((error: Error) => error);
  await vi.waitFor(() => expect(chats.opening).toEqual(["real"]), { interval: 5 });
  // Shutdown closes every session it knows and forgets them, this one included.
  await controller.dispose();
  expect(chats.closedOnceOpen).toEqual([]);
  expect(await started).toBeInstanceOf(Error);
  // What the session opened after that is closed too.
  expect(chats.closedOnceOpen).toEqual(["real"]);
  expect(controller.hasChat("real")).toBe(true);
});

test("a folder opened after startup gets its chats back", async () => {
  await seed([
    { id: "kept", title: "Kept", ...inProject(UUID_A), workspaceRoot: project(UUID_A).url },
    { id: "listed", title: "Listed", ...inProject(UUID_A) },
  ]);
  iosHost([UUID_A], UUID_B);
  folders = [OTHER];
  const controller = await launch();
  folders = [OTHER, project(UUID_B)];
  // Opening the sidebar is enough for the list to work.
  await controller.refreshWorkspaces();
  expect(controller.state.chats.find((chat) => chat.id === "listed")?.workspaceId).toBe(
    workspaceId(project(UUID_B).url),
  );
  await controller.selectWorkspace(workspaceId(project(UUID_B).url));
  expect(["kept", "listed"]).toContain(controller.state.activeChatId);
  expect(controller.state.chats.filter((chat) => chat.workspaceName !== "other")).toHaveLength(2);
});

test("a chat stored before roots were saved gets its root when its folder is open", async () => {
  await seed([{ id: "legacy", title: "Legacy", ...inProject(UUID_A) }]);
  folders = [project(UUID_A)];
  await relaunch();
  const store = new ChatStore();
  await store.hydrate();
  expect(store.get("legacy")?.workspaceRoot).toBe(project(UUID_A).url);
});

test("a host that answers after startup stopped waiting still gets the chats back", async () => {
  await seed([{ id: "real", title: "Fix the build", ...inProject(UUID_A) }]);
  folders = [project(UUID_B)];
  let answer: (value: unknown) => void = () => undefined;
  iosHost([], UUID_B, ((success: (value: unknown) => void) => {
    answer = success;
  }) as never);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const controller = new AgentController(null);
  controllers.push(controller);
  const started = controller.initialize();
  await vi.advanceTimersByTimeAsync(2_500);
  vi.useRealTimers();
  await started;
  await expect(controller.selectChat("real")).rejects.toThrow("Open the workspace");
  answer([{ from: container(UUID_A), to: container(UUID_B) }]);
  await vi.waitFor(() => expect(controller.selectChat("real")).resolves.toBeUndefined());
});

test("a host that cannot report its path history leaves older chats alone", async () => {
  await seed([{ id: "real", title: "Kept", workspaceId: workspaceId(project(UUID_A).url) }]);
  folders = [project(UUID_B)];
  iosHost([], UUID_B, () => {
    throw new Error("no bridge");
  });
  const controller = await launch();
  expect(controller.state.chats.find((chat) => chat.id === "real")?.workspaceId).toBe(
    workspaceId(project(UUID_A).url),
  );
  expect(controller.state.activeChatId).toBeDefined();
});

test("opening an id nothing is stored under does not make a chat", async () => {
  folders = [project(UUID_A)];
  const controller = await launch();
  const active = controller.state.activeChatId;
  await expect(controller.selectChat("deleted-long-ago")).rejects.toThrow("no longer available");
  expect(controller.hasChat("deleted-long-ago")).toBe(false);
  expect(controller.state.chats).toHaveLength(1);
  expect(controller.state.activeChatId).toBe(active);
});

test("a new chat that fails to open leaves no row and keeps the chat on screen", async () => {
  folders = [project(UUID_A)];
  const controller = await launch();
  const active = controller.state.activeChatId!;
  chats.used.add(active);
  chats.broken.add("*");
  await expect(controller.newConversation()).rejects.toThrow("storage is gone");
  expect(controller.state.chats.map((chat) => chat.id)).toEqual([active]);
  expect(controller.state.activeChatId).toBe(active);
  expect(controller.settings.value.activeChatId).toBe(active);
});

test("a stored chat that fails to open keeps its row", async () => {
  await seed([{ id: "real", title: "Kept", workspaceId: workspaceId(project(UUID_A).url) }]);
  folders = [project(UUID_A)];
  chats.broken.add("real");
  const controller = new AgentController(null);
  controllers.push(controller);
  await controller.initialize().catch(() => undefined);
  expect(controller.hasChat("real")).toBe(true);
});

test("asking for a new chat again while it is still unused keeps the one chat", async () => {
  folders = [project(UUID_A)];
  const controller = await launch();
  const first = controller.state.activeChatId;
  await Promise.all([
    controller.newConversation(),
    controller.newConversation(),
    controller.newConversation(),
  ]);
  await controller.newConversation();
  expect(controller.state.chats).toHaveLength(1);
  expect(controller.state.activeChatId).toBe(first);
});

test("a new chat after a used one replaces the unused chats left behind", async () => {
  await seed([
    { id: "stale-a", workspaceId: workspaceId(project(UUID_A).url) },
    { id: "stale-b", workspaceId: workspaceId(project(UUID_A).url) },
    { id: "used", title: "Fix the build", workspaceId: workspaceId(project(UUID_A).url) },
  ]);
  folders = [project(UUID_A)];
  const controller = await launch();
  expect(controller.state.activeChatId).toBe("used");
  await controller.newConversation();
  await controller.idle();
  expect(titles(controller).toSorted()).toEqual(["Fix the build", "New chat"]);
  expect(controller.state.chats.find((chat) => chat.title === "New chat")?.id).toBe(
    controller.state.activeChatId,
  );
});

test("a chat titled New chat that holds messages is never cleaned up", async () => {
  await seed([
    { id: "image-only", workspaceId: workspaceId(project(UUID_A).url) },
    { id: "used", title: "Fix the build", workspaceId: workspaceId(project(UUID_A).url) },
  ]);
  chats.storedHaveMessages = true;
  folders = [project(UUID_A)];
  const controller = await launch();
  await controller.idle();
  expect(controller.hasChat("image-only")).toBe(true);
  // An open one is judged by what its session shows.
  chats.used.add("image-only");
  await controller.selectChat("image-only");
  await controller.selectChat("used");
  chats.storedHaveMessages = false;
  await controller.newConversation();
  await controller.idle();
  expect(controller.hasChat("image-only")).toBe(true);
});

test("startup returns to the chat that was open, not the one changed last", async () => {
  await seed([
    { id: "older", title: "Older", workspaceId: workspaceId(project(UUID_A).url), updatedAt: 10 },
    { id: "newer", title: "Newer", workspaceId: workspaceId(project(UUID_A).url), updatedAt: 99 },
  ]);
  folders = [project(UUID_A)];
  await relaunch(async (controller) => {
    expect(controller.state.activeChatId).toBe("newer");
    await controller.selectChat("older");
  });
  const controller = await launch();
  expect(controller.state.activeChatId).toBe("older");
});

test("startup falls back to the folder's newest chat when the last one is gone", async () => {
  await seed([{ id: "kept", title: "Kept", workspaceId: workspaceId(project(UUID_A).url) }]);
  folders = [project(UUID_A)];
  localStorage.clear();
  const setup = new AgentController(null);
  setup.settings.update({ activeChatId: "deleted" });
  await setup.dispose();
  const controller = await launch();
  expect(controller.state.activeChatId).toBe("kept");
  expect(controller.state.chats).toHaveLength(1);
});

test("deleting the open chat moves to a chat that can open, not to one of a closed folder", async () => {
  await seed([
    { id: "orphan", title: "Closed folder", workspaceId: "closed", updatedAt: 9_999 },
    { id: "a", title: "A", workspaceId: workspaceId(project(UUID_A).url), updatedAt: 50 },
    { id: "b", title: "B", workspaceId: workspaceId(project(UUID_A).url), updatedAt: 60 },
  ]);
  folders = [project(UUID_A)];
  const controller = await launch();
  expect(controller.state.activeChatId).toBe("b");
  await controller.deleteChat("b");
  expect(controller.state.activeChatId).toBe("a");
  await controller.deleteChat("a");
  // Nothing openable is left: a fresh chat, and the closed folder's chat is untouched.
  const active = controller.state.chats.find((chat) => chat.id === controller.state.activeChatId);
  expect(active?.title).toBe("New chat");
  expect(controller.hasChat("orphan")).toBe(true);
  expect(controller.state.chats).toHaveLength(2);
});

test("deleting the last chat with no folder open leaves an empty, consistent state", async () => {
  await seed([{ id: "a", title: "A", workspaceId: workspaceId(project(UUID_A).url) }]);
  folders = [project(UUID_A)];
  const controller = await launch();
  folders = [];
  await controller.deleteChat("a");
  expect(controller.state.activeChatId).toBeUndefined();
  expect(controller.state.chats).toEqual([]);
  expect(controller.state.workspace).toBeUndefined();
});

test("a new chat in another folder is one chat, opened in that folder", async () => {
  const other = { url: "file:///storage/emulated/0/other", title: "other" };
  folders = [project(UUID_A), other];
  const controller = await launch();
  chats.used.add(controller.state.activeChatId!);
  await controller.newConversation(workspaceId(other.url));
  expect(controller.state.workspace?.name).toBe("other");
  expect(controller.state.chats.filter((chat) => chat.workspaceName === "other")).toHaveLength(1);
});

test("saved skill folders follow the app container too", async () => {
  folders = [project(UUID_B)];
  iosHost([UUID_A], UUID_B);
  const setup = new AgentController(null);
  setup.settings.update({
    globalSkillRoots: [`${container(UUID_A)}/skills`, "file:///storage/emulated/0/skills"],
  });
  await setup.dispose();
  const controller = await launch();
  expect(controller.settings.value.globalSkillRoots).toEqual([
    `${container(UUID_B)}/skills`,
    "file:///storage/emulated/0/skills",
  ]);
});

test("a new chat in another folder is made even while the open chat is unused", async () => {
  folders = [project(UUID_A), OTHER];
  const controller = await launch();
  const first = controller.state.activeChatId!;
  await controller.newConversation(workspaceId(OTHER.url));
  expect(controller.state.workspace?.name).toBe("other");
  expect(controller.state.activeChatId).not.toBe(first);
});

test("an unused chat left open behind is removed once a new chat is made", async () => {
  await seed([{ id: "used", title: "Fix the build", ...inProject(UUID_A) }]);
  folders = [project(UUID_A), OTHER];
  const controller = await launch();
  await controller.idle();
  await controller.newConversation(workspaceId(OTHER.url));
  const abandoned = controller.state.activeChatId!;
  await controller.selectChat("used");
  await controller.newConversation();
  await controller.idle();
  expect(controller.hasChat(abandoned)).toBe(false);
  expect(titles(controller).toSorted()).toEqual(["Fix the build", "New chat"]);
});

test("an open chat that looks unused but holds messages on another branch is kept", async () => {
  await seed([{ id: "used", title: "Fix the build", ...inProject(UUID_A) }]);
  folders = [project(UUID_A)];
  const controller = await launch();
  await controller.newConversation();
  const branched = controller.state.activeChatId!;
  // Its session shows nothing, but its storage is not empty.
  chats.storedHaveMessages = true;
  await controller.newConversation();
  expect(controller.state.activeChatId).not.toBe(branched);
  await controller.selectChat("used");
  await controller.newConversation();
  await controller.idle();
  expect(controller.hasChat(branched)).toBe(true);
});

test("a chat whose storage cannot be read is kept", async () => {
  await seed([
    { id: "unreadable", ...inProject(UUID_A) },
    { id: "used", title: "Fix the build", ...inProject(UUID_A) },
  ]);
  chats.storedUnreadable = true;
  folders = [project(UUID_A)];
  const controller = await launch();
  await controller.idle();
  expect(controller.hasChat("unreadable")).toBe(true);
});

test("new chats asked for at once make one chat", async () => {
  folders = [project(UUID_A)];
  const controller = await launch();
  chats.used.add(controller.state.activeChatId!);
  const seen: number[] = [];
  const stop = controller.changes.subscribe((state) => seen.push(state.chats.length));
  await Promise.all([
    controller.newConversation(),
    controller.newConversation(),
    controller.newConversation(),
  ]);
  stop();
  expect(Math.max(...seen)).toBe(2);
  expect(controller.state.chats).toHaveLength(2);
});

test("deleting the open chat stays in its folder", async () => {
  await seed([
    { id: "a-old", title: "A old", ...inProject(UUID_A), updatedAt: 10 },
    { id: "a-open", title: "A open", ...inProject(UUID_A), updatedAt: 20 },
    {
      id: "b-new",
      title: "B",
      workspaceId: workspaceId(OTHER.url),
      workspaceName: "other",
      updatedAt: 99,
    },
  ]);
  folders = [project(UUID_A), OTHER];
  const controller = await launch();
  expect(controller.state.activeChatId).toBe("a-open");
  await controller.deleteChat("a-open");
  expect(controller.state.activeChatId).toBe("a-old");
});

test("a chat picked while the open one is being deleted stays open", async () => {
  await seed([
    { id: "a", title: "A", ...inProject(UUID_A), updatedAt: 30 },
    { id: "b", title: "B", ...inProject(UUID_A), updatedAt: 20 },
    { id: "c", title: "C", ...inProject(UUID_A), updatedAt: 10 },
  ]);
  folders = [project(UUID_A)];
  const controller = await launch();
  expect(controller.state.activeChatId).toBe("a");
  await Promise.all([controller.deleteChat("a"), controller.selectChat("c")]);
  expect(controller.state.activeChatId).toBe("c");
});

test("a last chat that cannot open falls back to the folder's newest", async () => {
  await seed([
    { id: "last", title: "Last", ...inProject(UUID_A), updatedAt: 10 },
    { id: "newest", title: "Newest", ...inProject(UUID_A), updatedAt: 99 },
  ]);
  folders = [project(UUID_A)];
  const setup = new AgentController(null);
  setup.settings.update({ activeChatId: "last" });
  await setup.dispose();
  chats.broken.add("last");
  const controller = await launch();
  expect(controller.state.activeChatId).toBe("newest");
});

test("the sidebar refreshing folders during startup does not replace the last open chat", async () => {
  await seed([
    {
      id: "a-chat",
      title: "A",
      workspaceId: workspaceId(OTHER.url),
      workspaceName: "other",
      updatedAt: 99,
    },
    { id: "b-old", title: "B old", ...inProject(UUID_A), updatedAt: 10 },
    { id: "b-new", title: "B new", ...inProject(UUID_A), updatedAt: 20 },
  ]);
  folders = [OTHER, project(UUID_A)];
  const setup = new AgentController(null);
  setup.settings.update({ activeChatId: "b-old" });
  await setup.dispose();
  const controller = new AgentController(null);
  controllers.push(controller);
  // Acode selects the sidebar section while the plugin is still loading.
  const refreshed = controller.refreshWorkspaces();
  await controller.initialize();
  await refreshed;
  expect(controller.state.activeChatId).toBe("b-old");
  // Once started, a folder event picks a folder again when none is open.
  folders = [];
  await controller.refreshWorkspaces();
  expect(controller.state.workspace).toBeUndefined();
  folders = [OTHER];
  await controller.refreshWorkspaces();
  expect(controller.state.activeChatId).toBe("a-chat");
});

test("closing the plugin stops chats that were still opening", async () => {
  await seed([
    { id: "a", title: "A", ...inProject(UUID_A), updatedAt: 30 },
    { id: "b", title: "B", ...inProject(UUID_A), updatedAt: 20 },
  ]);
  folders = [project(UUID_A)];
  const controller = await launch();
  chats.openDelay = 20;
  const opening = controller.selectChat("b");
  const created = controller.newConversation();
  await controller.dispose();
  await expect(opening).rejects.toThrow("closed");
  await expect(created).rejects.toThrow("closed");
  expect(controller.settings.value.activeChatId).toBe("a");
  const store = new ChatStore();
  await store.hydrate();
  expect(
    store
      .list()
      .map((chat) => chat.id)
      .toSorted(),
  ).toEqual(["a", "b"]);
});

test("a chat a prompt is on its way into is not cleaned up", async () => {
  await seed([{ id: "used", title: "Fix the build", ...inProject(UUID_A) }]);
  folders = [project(UUID_A)];
  const controller = await launch();
  await controller.newConversation();
  const target = controller.state.activeChatId!;
  // The credential check is the slow part of a send.
  let release: (value: boolean) => void = () => undefined;
  vi.spyOn(controller.providers.models, "checkAuth").mockReturnValue(
    new Promise<boolean>((resolve) => {
      release = resolve;
    }),
  );
  const sent = controller.send("hello").catch(() => undefined);
  await controller.selectChat("used");
  await controller.newConversation();
  await controller.idle();
  expect(controller.hasChat(target)).toBe(true);
  release(false);
  await sent;
});

test("a folder given under the host's other spelling of its path still gets older chats back", async () => {
  // The host reports the app's folders as /var/…; the folder arrives as /private/var/….
  const alias = (uuid: string) => project(uuid).url.replace("file:///var/", "file:///private/var/");
  await seed([
    { id: "plain", title: "Plain", ...inProject(UUID_A) },
    { id: "aliased", title: "Aliased", workspaceId: workspaceId(alias(UUID_A)) },
  ]);
  vi.stubGlobal("cordova", {
    platformId: "ios",
    exec: (success: (value: unknown) => void) =>
      success(
        [container(UUID_A), container(UUID_A).replace("file:///var/", "file:///private/var/")]
          .map((from) => ({ from, to: container(UUID_B) }))
          .concat({
            from: container(UUID_B).replace("file:///var/", "file:///private/var/"),
            to: container(UUID_B),
          }),
      ),
  });
  folders = [{ url: alias(UUID_B), title: "ember-orbit-10" }];
  const controller = await launch();
  const current = workspaceId(alias(UUID_B));
  expect(controller.state.chats.map((chat) => chat.workspaceId)).toEqual([current, current]);
});

test("a chat that cannot be re-linked does not stop startup", async () => {
  await seed([
    { id: "stuck", title: "Stuck", ...inProject(UUID_A) },
    { id: "here", title: "Here", ...inProject(UUID_B), updatedAt: 5_000 },
  ]);
  iosHost([UUID_A], UUID_B);
  folders = [project(UUID_B)];
  const update = ChatStore.prototype.update;
  vi.spyOn(ChatStore.prototype, "update").mockImplementation(function (this: ChatStore, id, patch) {
    if (id === "stuck") return Promise.reject(new Error("QuotaExceededError"));
    return update.call(this, id, patch);
  });
  const controller = await launch();
  expect(controller.state.activeChatId).toBe("here");
  expect(controller.state.status).toBe("ready");
});

test("a folder closed while startup was still choosing a chat is applied afterwards", async () => {
  await seed([
    { id: "a", title: "A", ...inProject(UUID_A), updatedAt: 20 },
    {
      id: "o",
      title: "O",
      workspaceId: workspaceId(OTHER.url),
      workspaceName: "other",
      updatedAt: 10,
    },
  ]);
  folders = [project(UUID_A), OTHER];
  const setup = new AgentController(null);
  setup.settings.update({ activeChatId: "a" });
  await setup.dispose();
  // The last chat is slow to fail, and its folder is closed meanwhile.
  chats.broken.add("a");
  chats.openDelay = 150;
  const controller = new AgentController(null);
  controllers.push(controller);
  const started = controller.initialize().catch(() => undefined);
  await vi.waitFor(() => expect(chats.opening).toEqual(["a"]), { interval: 5 });
  folders = [OTHER];
  await controller.refreshWorkspaces();
  await started;
  await vi.waitFor(() => expect(controller.state.activeChatId).toBe("o"));
  expect(controller.state.workspace?.name).toBe("other");
});

const account = (user: string, slash = "/"): Folder => ({
  url: `ftp://${user}:secret@ftp.example.com:21/site${slash}?mode=passive`,
  title: user,
});

test("a new chat goes to the account that is open, not to an unused chat of another", async () => {
  folders = [account("alice")];
  const controller = await launch();
  await controller.idle();
  const first = controller.state.activeChatId;
  folders = [account("bob")];
  await controller.refreshWorkspaces();
  await controller.newConversation();
  expect(controller.state.activeChatId).not.toBe(first);
  expect(controller.state.workspace?.rootUri).toBe(account("bob").url);
});

test("an unused chat is kept when its folder is open under the other spelling", async () => {
  folders = [account("bob"), account("alice")];
  await seed([{ id: "a", workspaceId: workspaceId(account("alice").url), workspaceUser: "alice" }]);
  const controller = await launch();
  await controller.selectChat("a");
  expect(controller.state.workspace?.rootUri).toBe(account("alice").url);
  folders = [account("bob"), account("alice", "")];
  await controller.newConversation();
  expect(controller.state.activeChatId).toBe("a");
});

test("a saved chat never opens in another account's folder", async () => {
  folders = [account("alice")];
  let chat: string | undefined;
  await relaunch(async (controller) => {
    chat = controller.state.activeChatId;
    chats.used.add(chat!);
    chats.storedHaveMessages = true;
  });
  folders = [account("bob")];
  await relaunch(async (controller) => {
    expect(controller.state.activeChatId).not.toBe(chat);
    expect(controller.state.workspace?.rootUri).toBe(account("bob").url);
    await expect(controller.selectChat(chat!)).rejects.toThrow("another account");
  });
  folders = [account("bob"), account("alice")];
  const controller = await launch();
  await controller.selectChat(chat!);
  expect(controller.state.workspace?.rootUri).toBe(account("alice").url);
});

test("a server chat saved before accounts were recorded still opens", async () => {
  await seed([{ id: "old", title: "Old", workspaceId: workspaceId(account("alice").url) }]);
  folders = [account("alice")];
  const controller = await launch();
  expect(controller.state.activeChatId).toBe("old");
});

test("a session starts in the project picked, not the active chat's account", async () => {
  folders = [account("alice"), account("bob")];
  const controller = await launch();
  await controller.idle();
  const alice = controller.state.activeChatId!;
  expect(controller.state.workspace?.rootUri).toBe(account("alice").url);

  await controller.newConversation(account("bob").url);
  expect(controller.state.activeChatId).not.toBe(alice);
  expect(controller.state.workspace?.rootUri).toBe(account("bob").url);

  // With no project picked it stays in the active chat's.
  chats.used.add(controller.state.activeChatId!);
  await controller.newConversation();
  expect(controller.state.workspace?.rootUri).toBe(account("bob").url);

  // The list may still show the folder as it was spelled before it was reopened.
  folders = [account("alice"), account("bob", "")];
  await controller.newConversation(account("alice").url);
  await controller.newConversation(account("bob").url);
  expect(controller.state.workspace?.rootUri).toBe(account("bob", "").url);
});

test("deleting the open chat moves to another chat of the same account", async () => {
  const row = (id: string, user: string, updatedAt: number) => ({
    id,
    title: id,
    workspaceId: workspaceId(account(user).url),
    workspaceUser: user,
    updatedAt,
  });
  await seed([row("bob-old", "bob", 1), row("bob-open", "bob", 2), row("alice-new", "alice", 9)]);
  folders = [account("alice"), account("bob")];
  const controller = await launch();
  await controller.selectChat("bob-open");
  await controller.deleteChat("bob-open");
  expect(controller.state.activeChatId).toBe("bob-old");
  expect(controller.state.workspace?.rootUri).toBe(account("bob").url);
});

test("a chat that cannot finish closing is deleted without blocking the others", async () => {
  await seed([
    { id: "a", title: "A", ...inProject(UUID_A), updatedAt: 90 },
    { id: "b", title: "B", ...inProject(UUID_A), updatedAt: 50 },
  ]);
  folders = [project(UUID_A)];
  const controller = await launch();
  await controller.idle();
  expect(controller.state.activeChatId).toBe("a");
  // A write stuck in a file provider: the session's close waits for it.
  let finish = () => {};
  chats.stuckClosing.set("a", new Promise<void>((resolve) => (finish = resolve)));
  const removed = vi.spyOn(ChatStore.prototype, "remove");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const deleting = controller.deleteChat("a");
  const picked = controller.selectChat("b");
  await vi.advanceTimersByTimeAsync(5_000);
  vi.useRealTimers();
  await deleting;
  await picked;
  expect(controller.hasChat("a")).toBe(false);
  expect(controller.state.activeChatId).toBe("b");
  expect(chats.closedOnceOpen).not.toContain("a");
  // Once the write does end, whatever it stored is deleted too.
  expect(removed).toHaveBeenCalledTimes(1);
  finish();
  await vi.waitFor(() => expect(removed).toHaveBeenCalledTimes(2));
  expect(removed).toHaveBeenLastCalledWith("a");
});

test("a chat still running when its only folder closes can ask for approval once it is back", async () => {
  folders = [project(UUID_A)];
  const controller = await launch();
  const chat = controller.state.activeChatId!;
  chats.used.add(chat);
  folders = [];
  await controller.refreshWorkspaces();
  expect(controller.state.workspace).toBeUndefined();
  // The chat goes on meanwhile, which puts its folder back on screen.
  chats.sessions.get(chat)!.changes.emit();
  folders = [project(UUID_A)];
  await controller.refreshWorkspaces();
  const gate = chats.sessions.get(chat)!.mutationGate as MutationGate;
  const asked = gate.request("bash", { command: "ls" }, {} as AcodeWorkspace, "ask");
  await vi.waitFor(() => expect(controller.state.approval).toBeDefined());
  controller.approve("allow");
  await asked;
  expect(controller.state.approval).toBeUndefined();
});

test("a new chat can be started after the last one failed to open at startup", async () => {
  await seed([{ id: "real", title: "Kept", ...inProject(UUID_A) }]);
  folders = [OTHER, project(UUID_A)];
  const setup = new AgentController(null);
  setup.settings.update({ activeChatId: "real" });
  setup.settings.update({ activeWorkspaceId: workspaceId(project(UUID_A).url) });
  await setup.dispose();
  chats.broken.add("real");
  const controller = new AgentController(null);
  controllers.push(controller);
  await expect(controller.initialize()).rejects.toThrow("storage is gone");
  await controller.newConversation();
  expect(controller.state.workspace?.name).toBe("ember-orbit-10");
  expect(controller.state.activeChatId).not.toBe("real");
  expect(controller.hasChat("real")).toBe(true);
});

test("deleting the open chat starts a new one when the next cannot open", async () => {
  await seed([
    { id: "a", title: "A", ...inProject(UUID_A), updatedAt: 90 },
    { id: "b", title: "B", ...inProject(UUID_A), updatedAt: 50 },
  ]);
  folders = [project(UUID_A)];
  const controller = await launch();
  chats.broken.add("b");
  await controller.deleteChat("a");
  expect(controller.hasChat("b")).toBe(true);
  expect(titles(controller).toSorted()).toEqual(["B", "New chat"]);
  expect(controller.state.activeChatId).not.toBe("b");
});

test("a deleted chat leaves the screen even when no other chat can open", async () => {
  await seed([{ id: "a", title: "A", ...inProject(UUID_A) }]);
  folders = [project(UUID_A)];
  chats.used.add("a");
  const controller = await launch();
  expect(controller.state.messages).toHaveLength(1);
  chats.broken.add("*");
  await expect(controller.deleteChat("a")).rejects.toThrow("storage is gone");
  expect(controller.state.messages).toEqual([]);
  expect(controller.state.activeChatId).toBeUndefined();
});

test("chats follow an iOS folder whose name the host's history spells another way", async () => {
  // The WebView leaves "#" alone in a path it encodes; the host's history encodes it or not.
  const at = (place: string) => ({
    url: `file:///var/mobile/${place}/My%20C#%20App`,
    title: "My C# App",
  });
  const moved = (places: string[], current: string) =>
    vi.stubGlobal("cordova", {
      platformId: "ios",
      exec: (success: (value: unknown) => void) =>
        success(
          places.map((place) => ({
            from: `file:///var/mobile/${place}/My%20C%23%20App`,
            to: at(current).url,
          })),
        ),
    });
  await seed([
    {
      id: "real",
      title: "Fix the build",
      workspaceId: legacyWorkspaceId("file:///var/mobile/One/My%20C%23%20App"),
      workspaceRoot: at("One").url,
    },
  ]);
  moved(["One"], "Two");
  folders = [at("Two")];
  const controller = await launch();
  expect(controller.state.activeChatId).toBe("real");
  expect(titles(controller)).toEqual(["Fix the build"]);
});

test("a chat's row never holds the login or passphrase of its folder", async () => {
  const url = "ftp://alice:s3cret@ftp.example.com:21/www/?mode=passive&passphrase=pp";
  await seed([{ id: "old", title: "Deploy", workspaceId: legacyWorkspaceId(url) }]);
  folders = [{ url, title: "www" }];
  await relaunch(async (controller) => {
    chats.used.add("old");
    await controller.newConversation();
  });
  const store = new ChatStore();
  await store.hydrate();
  expect(store.list()).toHaveLength(2);
  for (const chat of store.list()) expect(chat.workspaceRoot).toMatch(/^ftp:\/\/ftp\.example\.com/);
  expect(JSON.stringify(store.list())).not.toMatch(/s3cret|passphrase/);
});

test("a prompt that fails after its chat was left does not mark the chat on screen", async () => {
  await seed([
    { id: "a", title: "A", ...inProject(UUID_A), updatedAt: 90 },
    { id: "b", title: "B", ...inProject(UUID_A), updatedAt: 50 },
  ]);
  folders = [project(UUID_A)];
  const controller = await launch();
  vi.spyOn(controller.providers.models, "checkAuth").mockResolvedValue({} as never);
  const fail: Array<(error: Error) => void> = [];
  const prompt = vi.fn(() => new Promise<void>((_, reject) => fail.push(reject)));
  Object.assign(chats.sessions.get("a")!, { prompt });
  const left = controller.send("hello").catch((error: Error) => error.message);
  await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));
  await controller.selectChat("b");
  fail[0]!(new Error("The chat was closed."));
  expect(await left).toBe("The chat was closed.");
  expect(controller.state).toMatchObject({ activeChatId: "b", status: "ready" });
  expect(controller.state.error).toBeUndefined();
  // In the chat on screen it does show.
  await controller.selectChat("a");
  const shown = controller.send("hello").catch((error: Error) => error.message);
  await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(2));
  fail[1]!(new Error("No connection"));
  await shown;
  expect(controller.state).toMatchObject({ status: "error", error: "No connection" });
});

test("a chat a skill command is waiting in is not cleaned up", async () => {
  await seed([{ id: "used", title: "Fix the build", ...inProject(UUID_A) }]);
  folders = [project(UUID_A)];
  const controller = await launch();
  await controller.newConversation();
  const target = controller.state.activeChatId!;
  vi.spyOn(controller.providers.models, "checkAuth").mockResolvedValue({} as never);
  let finish = () => {};
  const invokeResource = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
  const session = chats.sessions.get(target)! as unknown as { snapshot: object };
  const snapshot = { ...session.snapshot, commands: [{ name: "skill:deploy", source: "skill" }] };
  Object.defineProperty(session, "snapshot", { value: snapshot });
  Object.assign(session, { invokeResource });
  const sent = controller.executeSlashCommand("skill:deploy", "");
  await vi.waitFor(() => expect(invokeResource).toHaveBeenCalled());
  await controller.selectChat("used");
  await controller.newConversation();
  await controller.idle();
  expect(controller.hasChat(target)).toBe(true);
  finish();
  await sent;
  // Nothing came of it after all: unused again.
  chats.used.add(controller.state.activeChatId!);
  await controller.newConversation();
  await controller.idle();
  expect(controller.hasChat(target)).toBe(false);
});
