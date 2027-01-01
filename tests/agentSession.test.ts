import "fake-indexeddb/auto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness } from "@earendil-works/pi-durable";
import { createModels, getCurrentTools } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxResponseStep,
} from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, test, vi } from "vitest";
import { AgentController } from "../src/app/agentController";
import { ExtensionRegistry } from "../src/core/extensionRegistry";
import { DEFAULT_SETTINGS } from "../src/core/settings";
import { MutationGate } from "../src/permissions/mutationGate";
import { openAgentDatabase } from "../src/platform/idbFileSystem";
import type { ProviderRegistry } from "../src/providers/providerRegistry";
import { AgentSession, type AgentSessionSnapshot } from "../src/session/agentSession";
import { ChatStore, type ChatMeta } from "../src/session/chatStore";
import { fromPiSessionJsonl, storageIsBlank } from "../src/session/history";
import { createSessionTools } from "../src/session/sessionTools";
import { createCodemodeTool } from "../src/codemode/createCodemodeTool";
import type { AcodeWorkspace } from "../src/workspace/acodeWorkspace";
import { inProcessRuntime, runTool } from "./toolHarness";

const cleanups: Array<() => Promise<unknown>> = [];
let databases = 0;

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
  vi.unstubAllGlobals();
});

test("only deleting the chat with the unanswered sponsor offer releases it", async () => {
  vi.stubGlobal("window", {});
  const store = new ChatStore();
  const meta = {
    title: "Test",
    workspaceId: "w",
    workspaceName: "Demo",
    createdAt: 1,
    updatedAt: 1,
  };
  await store.save({ ...meta, id: "offered" });
  await store.save({ ...meta, id: "other" });
  const controller = new AgentController(null);
  cleanups.push(() => controller.dispose());
  controller.sponsorBudget.offerOptIn("offered");
  await controller.deleteChat("other");
  expect(controller.sponsorBudget.optInChatId).toBe("offered");
  await controller.deleteChat("offered");
  expect(controller.sponsorBudget.optInChatId).toBeUndefined();
});

function environment() {
  vi.stubGlobal("window", { editorManager: { files: [] } });
  vi.stubGlobal("acode", { require: () => undefined });
  databases += 1;
  const store = new ChatStore(openAgentDatabase(`session-test-${databases}`));
  const faux = fauxProvider({ models: [{ id: "faux-a" }, { id: "faux-b" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const providers = {
    models,
    harnessModels: models,
    resolveModel: () => faux.getModel(),
  } as unknown as ProviderRegistry;
  const files: Record<string, string> = { "a.txt": "alpha\n" };
  const workspace = {
    info: {
      id: "workspace",
      name: "Project",
      rootUri: "file:///workspace",
      scheme: "file",
      remote: false,
    },
    sandbox: {
      normalize: (path: string) => path.replace(/^\/+/, ""),
      relative: () => undefined,
    },
    walk: async () => ({ visited: 0, stop: "done", skippedFolders: [] }),
    list: async () => [],
    stat: async (path: string) => {
      if (!(path in files)) throw new Error("not found");
      return { isDirectory: false, size: files[path]!.length, modifiedDate: 0 };
    },
    readText: async (path: string) => {
      if (!(path in files)) throw new Error(`No such file: ${path}`);
      return files[path]!;
    },
    readBinary: async (path: string) => new TextEncoder().encode(files[path] ?? ""),
    writeText: vi.fn(async (path: string, content: string) => {
      files[path] = content;
      return "disk" as const;
    }),
    remove: vi.fn(async (path: string) => {
      delete files[path];
      return { kind: "file", from: path };
    }),
  } as unknown as AcodeWorkspace;
  const settings = {
    ...DEFAULT_SETTINGS,
    providerId: faux.provider.id,
    modelId: faux.getModel().id,
    thinkingLevel: "off" as const,
    autoCompaction: false,
    retryEnabled: false,
  };
  const extensions = new ExtensionRegistry();
  const open = async (meta: ChatMeta) => {
    const gate = new MutationGate();
    const session = new AgentSession({
      meta,
      workspace,
      providers,
      extensions,
      settings: () => settings,
      store,
      mutationGate: gate,
    });
    cleanups.push(() => session.dispose());
    await session.initialize();
    return { session, gate };
  };
  const newMeta = (id: string): ChatMeta => ({
    id,
    title: "New chat",
    workspaceId: "workspace",
    workspaceName: "Project",
    createdAt: 1,
    updatedAt: 1,
  });
  return { store, faux, settings, files, workspace, providers, extensions, open, newMeta };
}

function settle(session: AgentSession, done: (snapshot: AgentSessionSnapshot) => boolean) {
  return vi.waitFor(
    () => {
      const snapshot = session.snapshot;
      if (!done(snapshot)) throw new Error("not yet");
      return snapshot;
    },
    { timeout: 3_000, interval: 5 },
  );
}

const idle = (snapshot: AgentSessionSnapshot) =>
  !snapshot.isRunning && snapshot.messages.length > 0;

test("runs a prompt through Pi and reopens the chat from IndexedDB", async () => {
  const env = environment();
  const meta = env.newMeta("chat-1");
  await env.store.save(meta);
  const { session } = await env.open(meta);
  env.faux.setResponses([fauxAssistantMessage("Hello from Pi")]);

  await session.prompt("hello there");
  const done = await settle(session, idle);
  expect(done.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
  await vi.waitFor(() => expect(env.store.get("chat-1")?.title).toBe("hello there"));
  expect(await session.treeItems()).toHaveLength(2);
  const exported = await session.exportJsonl();
  expect(fromPiSessionJsonl(exported).map((entry) => entry.kind)).toEqual([
    "pi.user",
    "pi.assistant",
  ]);
  await session.dispose();

  const reopened = await env.open(env.store.get("chat-1")!);
  expect(reopened.session.snapshot.messages.map((message) => message.role)).toEqual([
    "user",
    "assistant",
  ]);
  expect(reopened.session.snapshot.recovery).toBeUndefined();
});

test("a chat is blank until something happens in it", async () => {
  const env = environment();
  const blank = (id: string) =>
    env.store.readStorage(id, (storage) => storageIsBlank(storage, BACKGROUND_CONTEXT));

  await env.store.save(env.newMeta("never-opened"));
  expect(await blank("never-opened")).toBe(true);

  await env.store.save(env.newMeta("opened"));
  const opened = await env.open(env.store.get("opened")!);
  expect(opened.session.blank).toBe(true);
  expect(await blank("opened")).toBe(true);
  await opened.session.dispose();
  expect(await blank("opened")).toBe(true);

  await env.store.save(env.newMeta("tasks"));
  const tasks = await env.open(env.store.get("tasks")!);
  tasks.session.addTask("Ship the fix");
  expect(tasks.session.blank).toBe(false);
  await tasks.session.dispose();
  expect(await blank("tasks")).toBe(false);

  // A prompt of only an image leaves the title as it was, but the chat is not blank.
  await env.store.save(env.newMeta("image"));
  const image = await env.open(env.store.get("image")!);
  env.faux.setResponses([fauxAssistantMessage("A cat.")]);
  await image.session.prompt("", "steer", [
    { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
  ]);
  expect(image.session.blank).toBe(false);
  await settle(image.session, idle);
  expect(env.store.get("image")?.title).toBe("New chat");
  expect(image.session.blank).toBe(false);
  await image.session.dispose();
  expect(await blank("image")).toBe(false);
});

test("a session closed for deletion does not save its chat back", async () => {
  const env = environment();
  const meta = env.newMeta("chat-gone");
  await env.store.save(meta);
  const { session } = await env.open(meta);
  await session.dispose();
  await env.store.remove("chat-gone");
  await session.rename("Back from the dead").catch(() => undefined);
  await session.applyModel({ providerId: "faux", modelId: "faux-b", thinkingLevel: "off" });
  expect(env.store.get("chat-gone")).toBeUndefined();
});

// The plugin can shut down while a chat is still opening. Whatever the chat opens must be
// closed again, and it must not go on to resume the chat's work.
test.each(["opening its storage", "opening the harness"] as const)(
  "a chat closed while %s opens nothing more and leaves nothing open",
  async (step) => {
    const env = environment();
    const meta = env.newMeta("chat-closing");
    await env.store.save(meta);
    let reached = () => {};
    const waiting = new Promise<void>((resolve) => (reached = resolve));
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const hold = async () => {
      reached();
      await held;
    };
    const opened: Array<{ closed?: boolean }> = [];
    const openStorage = env.store.openStorage.bind(env.store);
    vi.spyOn(env.store, "openStorage").mockImplementation(async (id) => {
      const storage = await openStorage(id);
      opened.push(storage as { closed?: boolean });
      if (step === "opening its storage") await hold();
      return storage;
    });
    const openHarness = Harness.open.bind(Harness);
    const harnesses: Array<Awaited<ReturnType<typeof Harness.open>>> = [];
    const harnessOpen = vi.spyOn(Harness, "open").mockImplementation(async (...args) => {
      const harness = await openHarness(...args);
      harnesses.push(harness);
      if (step === "opening the harness") await hold();
      return harness;
    });
    cleanups.push(async () => harnessOpen.mockRestore());
    const session = new AgentSession({
      meta,
      workspace: env.workspace,
      providers: env.providers,
      extensions: env.extensions,
      settings: () => env.settings,
      store: env.store,
      mutationGate: new MutationGate(),
    });
    const opening = session.initialize();
    const failed = opening.then(
      () => undefined,
      (error: Error) => error,
    );
    await waiting;
    await session.dispose();
    // Storage the open in flight is still using is not pulled from under it.
    expect(opened.some((storage) => storage.closed)).toBe(false);
    release();
    expect((await failed)?.message).toContain("closed while it was opening");
    // Nothing is opened after the close.
    if (step !== "opening the harness") expect(harnessOpen).not.toHaveBeenCalled();
    // What had opened is closed, and the store no longer counts the chat as open.
    expect(opened.every((storage) => storage.closed === true)).toBe(true);
    expect(await env.store.readStorage("chat-closing", async (_storage, open) => open)).toBe(false);
    // A harness that did open was closed without being set to work.
    expect(harnesses).toHaveLength(step === "opening the harness" ? 1 : 0);
    for (const harness of harnesses)
      await expect(harness.inspect(BACKGROUND_CONTEXT)).rejects.toThrow();
    expect(session.blank).toBe(false);
  },
);

/** Makes reading the workspace's skills wait, as an unreachable server does. */
function slowWorkspace(workspace: AcodeWorkspace): () => void {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  workspace.walk = (async (options: {
    path: string;
    onEntry(entry: { path: string; name: string }): void;
  }) => {
    await held;
    if (options.path === ".agents/skills")
      options.onEntry({ path: ".agents/skills/deploy/SKILL.md", name: "SKILL.md" });
    return { visited: 0, stop: "done", skippedFolders: [] };
  }) as never;
  return release;
}

test("a chat opens before its folder answers, and a prompt waits for the folder's skills", async () => {
  const env = environment();
  env.files[".agents/skills/deploy/SKILL.md"] =
    "---\nname: deploy\ndescription: Ships the project\n---\nRun it.";
  const answer = slowWorkspace(env.workspace);
  const meta = env.newMeta("chat-slow");
  await env.store.save(meta);
  const { session } = await env.open(meta);
  const commands = () => session.snapshot.commands.map((command) => command.name);
  expect(commands()).not.toContain("skill:deploy");

  let system = "";
  env.faux.setResponses([
    (request) => {
      system = JSON.stringify(request);
      return fauxAssistantMessage("Done.");
    },
  ]);
  const sent = session.prompt("Ship it");
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(session.snapshot.messages).toEqual([]);

  answer();
  await sent;
  await settle(session, idle);
  expect(commands()).toContain("skill:deploy");
  expect(system).toContain("Ships the project");
});

test("an answer to an open question waits for the folder's skills too", async () => {
  const env = environment();
  const meta = env.newMeta("chat-ask-slow");
  await env.store.save(meta);
  const first = await env.open(meta);
  env.faux.setResponses([...asking()]);
  await first.session.prompt("set up caching");
  await vi.waitFor(() => expect(first.session.questionGate.pending).toBeDefined());
  await first.session.dispose();

  env.files[".agents/skills/deploy/SKILL.md"] =
    "---\nname: deploy\ndescription: Ships the project\n---\nRun it.";
  const answer = slowWorkspace(env.workspace);
  const requests: string[] = [];
  env.faux.setResponses([
    (request) => {
      requests.push(JSON.stringify(request));
      return fauxAssistantMessage("Redis it is.");
    },
  ]);
  const { session } = await env.open(env.store.get("chat-ask-slow")!);
  await vi.waitFor(() => expect(session.questionGate.pending).toBeDefined());
  session.questionGate.submit(redis);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(requests).toEqual([]);

  answer();
  await settle(
    session,
    (snapshot) => idle(snapshot) && JSON.stringify(snapshot.messages).includes("Redis it is."),
  );
  expect(requests).toHaveLength(1);
  expect(requests[0]).toContain("Ships the project");
});

test("a reload that succeeds lets a prompt go that the first load still holds", async () => {
  const env = environment();
  const answers = env.workspace.walk;
  slowWorkspace(env.workspace);
  const meta = env.newMeta("chat-reload");
  await env.store.save(meta);
  const { session } = await env.open(meta);
  env.faux.setResponses([fauxAssistantMessage("Done.")]);
  const sent = session.prompt("Ship it");
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(session.snapshot.messages).toEqual([]);
  // The server is back, though the first read of it still hangs.
  env.workspace.walk = answers;
  await session.reloadResources();
  await sent;
  await settle(session, idle);
  expect(JSON.stringify(session.snapshot.messages)).toContain("Done.");
});

test("closing a chat whose folder never answers ends the prompt waiting in it", async () => {
  const env = environment();
  slowWorkspace(env.workspace);
  const meta = env.newMeta("chat-stuck");
  await env.store.save(meta);
  const { session } = await env.open(meta);
  const sent = session.prompt("Hello").catch((error: Error) => error.message);
  await session.dispose();
  expect(await sent).toBe("The chat was closed.");
});

test("names the chat when the prompt is sent, before the run settles", async () => {
  const env = environment();
  const meta = env.newMeta("chat-title");
  await env.store.save(meta);
  const { session } = await env.open(meta);
  env.faux.setResponses([fauxAssistantMessage("late reply")]);

  await session.prompt("  why does   the run stall?  ");
  expect(env.store.get("chat-title")?.title).toBe("why does the run stall?");
  expect(session.title).toBe("why does the run stall?");
  await settle(session, idle);
});

test("runs Pi's read tool against the workspace", async () => {
  const env = environment();
  const { session } = await env.open(env.newMeta("chat-read"));
  env.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("read", { path: "a.txt" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("It says alpha."),
  ]);

  await session.prompt("what is in a.txt?");
  const done = await settle(session, (snapshot) => idle(snapshot) && snapshot.messages.length >= 4);
  const result = done.messages.find((message) => message.role === "toolResult");
  expect(result && "content" in result ? JSON.stringify(result.content) : "").toContain("alpha");
});

test("the approval gate blocks a denied write without touching the workspace", async () => {
  const env = environment();
  const { session, gate } = await env.open(env.newMeta("chat-gate"));
  env.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("write", { path: "b.txt", content: "new" })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("Understood."),
  ]);

  await session.prompt("write b.txt");
  await vi.waitFor(() => expect(gate.pending?.toolName).toBe("write"));
  gate.resolve("deny");
  const done = await settle(session, (snapshot) => idle(snapshot) && snapshot.messages.length >= 4);
  const result = done.messages.find((message) => message.role === "toolResult");
  expect(result?.role === "toolResult" && result.isError).toBe(true);
  expect(env.workspace.writeText).not.toHaveBeenCalled();
});

test("abort stops the run and returns queued prompts for the composer", async () => {
  const env = environment();
  const { session } = await env.open(env.newMeta("chat-abort"));
  const hang: FauxResponseStep = (_context, options) =>
    new Promise((_resolve, reject) =>
      options?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
    );
  env.faux.setResponses([hang]);

  await session.prompt("first");
  await settle(session, (snapshot) => snapshot.isRunning);
  await session.prompt("second", "followUp");
  await settle(session, (snapshot) => snapshot.queued.length === 1);
  const restored = await session.abort();
  expect(restored.map((item) => item.text)).toEqual(["second"]);
  const done = await settle(
    session,
    (snapshot) => !snapshot.isRunning && snapshot.messages.at(-1)?.role === "runNotice",
  );
  expect(done.queued).toEqual([]);
  expect(done.messages.at(-1)).toMatchObject({ role: "runNotice" });
  const [, read] = createSessionTools(env.store, "chat-abort");
  const stopped = JSON.parse((await runTool(read!, {})).content[0]!.text!);
  expect(stopped.turns[0]).toMatchObject({ prompt: "first", status: "stopped" });

  // The notice comes from Pi's submission record; nothing extra reaches the model.
  let seen: string[] = [];
  env.faux.setResponses([
    (context) => {
      seen = context.messages.map((message) => message.role);
      return fauxAssistantMessage("after stop");
    },
  ]);
  await session.prompt("third");
  await settle(session, (snapshot) =>
    snapshot.messages.some((message) => JSON.stringify(message).includes("after stop")),
  );
  expect(seen).not.toContain("runNotice");
});

test("offers to resume a run the previous app session left unfinished", async () => {
  const env = environment();
  const meta = env.newMeta("chat-resume");
  await env.store.save(meta);
  const first = await env.open(meta);
  const hang: FauxResponseStep = (_context, options) =>
    new Promise((_resolve, reject) =>
      options?.signal?.addEventListener("abort", () => reject(new Error("closed"))),
    );
  env.faux.setResponses([hang]);
  await first.session.prompt("keep going");
  await settle(first.session, (snapshot) => snapshot.isRunning);
  await first.session.dispose();

  env.faux.setResponses([fauxAssistantMessage("Resumed answer")]);
  const { session } = await env.open(env.store.get("chat-resume")!);
  expect(session.snapshot.recovery?.kind).toBe("interrupted");
  // Nothing runs until the user resumes, so Resume and Discard stay usable.
  expect(session.snapshot.isRunning).toBe(false);
  await session.resume();
  const done = await settle(
    session,
    (snapshot) =>
      !snapshot.isRunning &&
      snapshot.messages.some(
        (message) =>
          message.role === "assistant" && JSON.stringify(message).includes("Resumed answer"),
      ),
  );
  expect(done.recovery).toBeUndefined();
});

const cacheQuestion = {
  questions: [
    {
      question: "Which cache?",
      header: "Cache",
      options: [
        { label: "Memory (Recommended)", description: "Fast, process-local" },
        { label: "Redis", description: "Shared across instances" },
      ],
    },
  ],
};
const redis = [
  { questionIndex: 0, question: "Which cache?", kind: "option" as const, answer: "Redis" },
];

/** The model loads the deferred question tool, then asks. */
function asking() {
  return [
    fauxAssistantMessage([fauxToolCall("tool_search", { query: "ask_user_question" })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage([fauxToolCall("ask_user_question", cacheQuestion)], {
      stopReason: "toolUse",
    }),
  ];
}

function toolResultText(snapshot: AgentSessionSnapshot): string {
  const result = snapshot.messages.find(
    (message) => message.role === "toolResult" && message.toolName === "ask_user_question",
  );
  return result && "content" in result ? JSON.stringify(result.content) : "";
}

test("a question parks the call until the user answers, then the run continues", async () => {
  const env = environment();
  const { session } = await env.open(env.newMeta("chat-ask"));
  env.faux.setResponses([...asking(), fauxAssistantMessage("Redis it is.")]);

  await session.prompt("set up caching");
  await vi.waitFor(() => expect(session.questionGate.pending?.questions[0]?.header).toBe("Cache"));
  session.questionGate.submit(redis);
  const done = await settle(session, (snapshot) => idle(snapshot) && snapshot.messages.length >= 6);
  expect(toolResultText(done)).toContain('\\"Which cache?\\"=\\"Redis\\"');
  expect(session.questionGate.pending).toBeUndefined();
});

test("a skipped question tells the model the user declined", async () => {
  const env = environment();
  const { session } = await env.open(env.newMeta("chat-ask-skip"));
  env.faux.setResponses([...asking(), fauxAssistantMessage("I'll pick for you.")]);

  await session.prompt("set up caching");
  await vi.waitFor(() => expect(session.questionGate.pending).toBeDefined());
  session.questionGate.cancel();
  const done = await settle(session, (snapshot) => idle(snapshot) && snapshot.messages.length >= 6);
  expect(toolResultText(done)).toContain("User declined to answer questions");
});

test("stopping the run takes an open question off the screen", async () => {
  const env = environment();
  const { session } = await env.open(env.newMeta("chat-ask-stop"));
  env.faux.setResponses([...asking()]);

  await session.prompt("set up caching");
  await vi.waitFor(() => expect(session.questionGate.pending).toBeDefined());
  // The parked call still reads as sleeping until its cancel runs; the questions must stay closed.
  let reshown = false;
  const stop = session.questionGate.changes.subscribe((prompt) => {
    if (prompt) reshown = true;
  });
  await session.abort();
  await settle(session, (snapshot) => !snapshot.isRunning);
  stop();
  expect(reshown).toBe(false);
  expect(session.questionGate.pending).toBeUndefined();
});

test("a stop that fails brings the open question back", async () => {
  const env = environment();
  let harness: Awaited<ReturnType<typeof Harness.open>> | undefined;
  const open = Harness.open.bind(Harness);
  const spy = vi.spyOn(Harness, "open").mockImplementation(async (...args) => {
    harness = await open(...args);
    return harness;
  });
  const { session } = await env.open(env.newMeta("chat-ask-stop-fails"));
  spy.mockRestore();
  env.faux.setResponses([...asking()]);

  await session.prompt("set up caching");
  await vi.waitFor(() => expect(session.questionGate.pending).toBeDefined());
  const conversation = await harness!.root(BACKGROUND_CONTEXT);
  const abort = vi
    .spyOn(Object.getPrototypeOf(conversation), "abort")
    .mockRejectedValueOnce(new Error("storage is gone"));
  await session.abort();
  abort.mockRestore();
  // The call is still parked, so its questions come back to be answered.
  await vi.waitFor(() => expect(session.questionGate.pending).toBeDefined());
  expect(session.snapshot.error).toBe("storage is gone");
});

test("a chat parked on a question reads as waiting, not interrupted", async () => {
  const env = environment();
  const { session } = await env.open(env.newMeta("chat-ask-status"));
  env.faux.setResponses([...asking()]);

  await session.prompt("set up caching");
  await vi.waitFor(() => expect(session.questionGate.pending).toBeDefined());
  // Read from another chat, as a closed chat: parked work was not cut off.
  const [, read] = createSessionTools(env.store, "chat-other");
  const status = JSON.parse((await runTool(read!, { id: "chat-ask-status" })).content[0]!.text!);
  expect(status.status).toBe("waiting");
});

test("an open question survives closing the chat and is answered after it reopens", async () => {
  const env = environment();
  const meta = env.newMeta("chat-ask-reload");
  await env.store.save(meta);
  const first = await env.open(meta);
  env.faux.setResponses([...asking()]);
  await first.session.prompt("set up caching");
  await vi.waitFor(() => expect(first.session.questionGate.pending).toBeDefined());
  await first.session.dispose();

  env.faux.setResponses([fauxAssistantMessage("Redis it is.")]);
  const { session } = await env.open(env.store.get("chat-ask-reload")!);
  // Waiting on the user is not an interruption: no Resume banner, the question is back.
  expect(session.snapshot.recovery).toBeUndefined();
  await vi.waitFor(() => expect(session.questionGate.pending?.questions[0]?.header).toBe("Cache"));
  session.questionGate.submit(redis);
  const done = await settle(
    session,
    (snapshot) =>
      idle(snapshot) &&
      snapshot.messages.some((message) => JSON.stringify(message).includes("Redis it is.")),
  );
  expect(toolResultText(done)).toContain('\\"Which cache?\\"=\\"Redis\\"');
});

test("tree navigation branches before a user message and can return to the old branch", async () => {
  const env = environment();
  const { session } = await env.open(env.newMeta("chat-tree"));
  env.faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
  await session.prompt("first question");
  await settle(session, (snapshot) => idle(snapshot) && snapshot.messages.length === 2);
  await session.prompt("second question");
  await settle(session, (snapshot) => idle(snapshot) && snapshot.messages.length === 4);

  const items = await session.treeItems();
  const second = items.find((item) => item.kind === "user" && item.text === "second question")!;
  const oldTip = items.find((item) => item.current)!;
  expect(await session.navigateTree(second.id)).toBe("second question");
  expect(session.snapshot.messages.map((message) => message.role)).toEqual(["user", "assistant"]);

  await session.navigateTree(oldTip.id);
  expect(session.snapshot.messages).toHaveLength(4);
});

/** A reply naming the model that answered, to see which one a run used. */
const answerWithModel: FauxResponseStep = (_context, _options, _state, model) =>
  fauxAssistantMessage(`answered by ${model.id}`);

function lastAnswer(session: AgentSession): string {
  const message = session.snapshot.messages.findLast((item) => item.role === "assistant");
  return JSON.stringify(message ?? "");
}

test("each chat runs on its own model and keeps it when reopened", async () => {
  const env = environment();
  const a = await env.open(env.newMeta("chat-a"));
  const b = await env.open(env.newMeta("chat-b"));
  await b.session.applyModel({
    providerId: env.faux.provider.id,
    modelId: "faux-b",
    thinkingLevel: "off",
  });
  expect(a.session.model.modelId).toBe("faux-a");
  expect(b.session.model.modelId).toBe("faux-b");

  env.faux.setResponses([answerWithModel, answerWithModel]);
  await a.session.prompt("which model?");
  await settle(a.session, idle);
  await b.session.prompt("which model?");
  await settle(b.session, idle);
  expect(lastAnswer(a.session)).toContain("answered by faux-a");
  expect(lastAnswer(b.session)).toContain("answered by faux-b");

  await b.session.dispose();
  expect(env.store.get("chat-b")?.model).toEqual({
    providerId: env.faux.provider.id,
    modelId: "faux-b",
    thinkingLevel: "off",
  });
  const reopened = await env.open(env.store.get("chat-b")!);
  expect(reopened.session.model.modelId).toBe("faux-b");
  env.faux.setResponses([answerWithModel]);
  await reopened.session.prompt("still?");
  await settle(reopened.session, (snapshot) => idle(snapshot) && snapshot.messages.length === 4);
  expect(lastAnswer(reopened.session)).toContain("answered by faux-b");
});

test("a chat saved without its own model stays on the one Pi recorded for it", async () => {
  const env = environment();
  const { session } = await env.open(env.newMeta("chat-old"));
  await session.applyModel({
    providerId: env.faux.provider.id,
    modelId: "faux-b",
    thinkingLevel: "off",
  });
  await session.dispose();
  const { model: _model, ...legacy } = env.store.get("chat-old")!;
  await env.store.save(legacy);

  const reopened = await env.open(env.store.get("chat-old")!);
  expect(reopened.session.model.modelId).toBe("faux-b");
  expect(env.store.get("chat-old")?.model?.modelId).toBe("faux-b");
});

test("a branch made from the tree runs on the chat's model", async () => {
  const env = environment();
  const { session } = await env.open(env.newMeta("chat-branch"));
  await session.applyModel({
    providerId: env.faux.provider.id,
    modelId: "faux-b",
    thinkingLevel: "off",
  });
  env.faux.setResponses([answerWithModel, answerWithModel]);
  await session.prompt("first question");
  await settle(session, idle);

  const first = (await session.treeItems()).find((item) => item.kind === "user")!;
  // Editing the first prompt starts a fresh conversation with no model of its own.
  await session.navigateTree(first.id);
  await session.prompt("edited question");
  await settle(session, idle);
  expect(lastAnswer(session)).toContain("answered by faux-b");
});

test("copies history into a new chat for /fork", async () => {
  const env = environment();
  const { session } = await env.open(env.newMeta("chat-source"));
  env.faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
  await session.prompt("first question");
  await settle(session, (snapshot) => idle(snapshot) && snapshot.messages.length === 2);
  await session.prompt("second question");
  await settle(session, (snapshot) => idle(snapshot) && snapshot.messages.length === 4);
  const second = (await session.treeItems()).find((item) => item.text === "second question")!;

  const { entries, restoredText } = await session.historyUntil(second.id);
  expect(restoredText).toBe("second question");
  const target = await env.open(env.newMeta("chat-fork"));
  await target.session.importHistory(entries);
  expect(target.session.snapshot.messages.map((message) => message.role)).toEqual([
    "user",
    "assistant",
  ]);
});

test("manual compaction keeps a summary and the chat stays usable", async () => {
  const env = environment();
  env.settings.compactionKeepRecentTokens = 1;
  const { session } = await env.open(env.newMeta("chat-compact"));
  env.faux.setResponses([
    fauxAssistantMessage("one"),
    fauxAssistantMessage("two"),
    fauxAssistantMessage("Summary of the work so far."),
  ]);
  await session.prompt("first question");
  await settle(session, (snapshot) => idle(snapshot) && snapshot.messages.length === 2);
  await session.prompt("second question");
  await settle(session, (snapshot) => idle(snapshot) && snapshot.messages.length === 4);

  await session.compact();
  const done = await settle(session, (snapshot) =>
    snapshot.messages.some((message) => message.role === "compactionSummary"),
  );
  const summary = done.messages.find((message) => message.role === "compactionSummary");
  expect(summary && "summary" in summary ? summary.summary : "").toContain("Summary of the work");
  env.faux.appendResponses([fauxAssistantMessage("three")]);
  await session.prompt("third question");
  await settle(session, (snapshot) =>
    snapshot.messages.some((message) => JSON.stringify(message).includes("three")),
  );
});

test("deleting a chat removes its storage", async () => {
  const env = environment();
  const meta = env.newMeta("chat-delete");
  await env.store.save(meta);
  const { session } = await env.open(meta);
  env.faux.setResponses([fauxAssistantMessage("bye")]);
  await session.prompt("hello");
  await settle(session, idle);
  await session.dispose();
  await env.store.remove("chat-delete");
  expect(env.store.get("chat-delete")).toBeUndefined();
  const reopened = await env.open(env.newMeta("chat-delete"));
  expect(reopened.session.snapshot.messages).toEqual([]);
});

test("a subagent runs in its own child conversation and reports back", async () => {
  const env = environment();
  const { session } = await env.open(env.newMeta("chat-subagent"));
  let childTools: string[] = [];
  env.faux.setResponses([
    fauxAssistantMessage(
      [fauxToolCall("subagent", { task: "Find where alpha is defined.", agent: "explore" })],
      { stopReason: "toolUse" },
    ),
    (context) => {
      // Pi declares tools in positional system messages, not a separate tool list.
      childTools = context.messages.flatMap((message) =>
        message.role === "system"
          ? ((message as { toolsAdded?: Array<{ name: string }> }).toolsAdded ?? []).map(
              (tool) => tool.name,
            )
          : [],
      );
      return fauxAssistantMessage("alpha is in a.txt line 1");
    },
    fauxAssistantMessage("The subagent found it in a.txt."),
  ]);

  await session.prompt("where is alpha?");
  const done = await settle(session, (snapshot) => idle(snapshot) && snapshot.messages.length >= 4);
  const result = done.messages.find((message) => message.role === "toolResult");
  expect(result && "content" in result ? JSON.stringify(result.content) : "").toContain(
    "alpha is in a.txt line 1",
  );
  // explore children read and search only; nobody delegates further or talks to the user.
  expect(childTools).toEqual(expect.arrayContaining(["read", "grep", "glob", "list_dir"]));
  for (const name of ["subagent", "write", "edit", "todo_write", "ask_user_question"])
    expect(childTools).not.toContain(name);
  // The child conversation is not one of the user's branches.
  expect((await session.treeItems()).every((item) => !item.text.includes("alpha is in"))).toBe(
    true,
  );
});

test("reverts the files a turn changed, and asks before overwriting later changes", async () => {
  const env = environment();
  env.settings.permissionMode = "full-access";
  const { session } = await env.open(env.newMeta("chat-revert"));
  env.faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall("write", { path: "new.txt", content: "created" }),
        fauxToolCall("edit", { path: "a.txt", edits: [{ oldText: "alpha", newText: "beta" }] }),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Done."),
  ]);
  await session.prompt("change things");
  const done = await settle(
    session,
    (snapshot) => idle(snapshot) && Object.keys(snapshot.edits).length > 0,
  );
  expect(env.files).toMatchObject({ "a.txt": "beta\n", "new.txt": "created" });
  const [entryId, summary] = Object.entries(done.edits)[0]!;
  expect(summary).toEqual({
    files: [
      { path: "new.txt", added: 1, removed: 0, created: true, skipped: false },
      { path: "a.txt", added: 1, removed: 1, created: false, skipped: false },
    ],
    added: 2,
    removed: 1,
    reverted: false,
  });

  env.files["a.txt"] = "beta changed by the user\n";
  const blocked = await session.revertRun(entryId);
  expect(blocked).toEqual({ reverted: [], conflicts: ["a.txt"], skipped: [] });
  expect(env.files["a.txt"]).toBe("beta changed by the user\n");

  const forced = await session.revertRun(entryId, true);
  expect(forced.reverted.sort()).toEqual(["a.txt", "new.txt"]);
  expect(env.files).toEqual({ "a.txt": "alpha\n" });
  expect(session.snapshot.edits[entryId]?.reverted).toBe(true);
  await expect(session.revertRun(entryId)).rejects.toThrow("already reverted");

  // The model is told, but the note is not shown as a chat message.
  let lastRequest = "";
  env.faux.setResponses([
    (context) => {
      lastRequest = JSON.stringify(context.messages.at(-2));
      return fauxAssistantMessage("ok");
    },
  ]);
  await session.prompt("next");
  await settle(session, (snapshot) =>
    snapshot.messages.some((message) => JSON.stringify(message).includes('"ok"')),
  );
  expect(lastRequest).toContain("reverted the file changes");
  expect(
    session.snapshot.messages.some((message) => JSON.stringify(message).includes("reverted the")),
  ).toBe(false);
});

test("stopping one subagent ends just that call and the run continues", async () => {
  const env = environment();
  const { session } = await env.open(env.newMeta("chat-subagent-stop"));
  let childAsked = false;
  env.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("subagent", { task: "Search forever." })], {
      stopReason: "toolUse",
    }),
    (_context, options) => {
      childAsked = true;
      return new Promise((_resolve, reject) =>
        options?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
      );
    },
    fauxAssistantMessage("Carried on without it."),
  ]);
  await session.prompt("delegate something");
  // Stop once the child is waiting on its model, so the scripted replies stay in order.
  await vi.waitFor(() => expect(childAsked).toBe(true));
  const running = await settle(session, (snapshot) =>
    snapshot.activities.some((item) => item.name === "subagent" && item.status === "running"),
  );
  await session.stopTool(running.activities.find((item) => item.name === "subagent")!.id);
  const done = await settle(session, (snapshot) =>
    snapshot.messages.some((message) => JSON.stringify(message).includes("Carried on")),
  );
  const result = done.messages.find((message) => message.role === "toolResult");
  expect(result?.role === "toolResult" && result.isError).toBe(true);
  expect(done.isRunning).toBe(false);
});

test("deferred tools stay out of requests until tool_search loads them, and stay loaded", async () => {
  const env = environment();
  const { session } = await env.open(env.newMeta("chat-deferred"));
  const offered: string[][] = [];
  const step =
    (message: ReturnType<typeof fauxAssistantMessage>): FauxResponseStep =>
    (context) => {
      offered.push(getCurrentTools(context.messages).map((tool) => tool.name));
      return message;
    };
  env.faux.setResponses([
    step(
      fauxAssistantMessage([fauxToolCall("rename_path", { path: "a.txt", new_name: "b.txt" })], {
        stopReason: "toolUse",
      }),
    ),
    step(
      fauxAssistantMessage([fauxToolCall("tool_search", { query: "rename a file" })], {
        stopReason: "toolUse",
      }),
    ),
    step(fauxAssistantMessage("Loaded.")),
  ]);

  await session.prompt("rename a.txt");
  const done = await settle(session, (snapshot) => idle(snapshot) && snapshot.messages.length >= 6);
  const results = done.messages.filter((message) => message.role === "toolResult");
  // Calling a deferred tool before loading it fails without running it.
  expect(results[0]?.role === "toolResult" && results[0].isError).toBe(true);
  expect(JSON.stringify(results[1])).toContain("rename_path");

  expect(offered[0]).toContain("tool_search");
  expect(offered[0]).toContain("read");
  for (const name of ["rename_path", "move_path", "delete_path", "ask_user_question"])
    expect(offered[0]).not.toContain(name);
  expect(offered[2]).toContain("rename_path");
  expect(offered[2]).not.toContain("delete_path");

  // A later prompt keeps what this branch loaded.
  env.faux.setResponses([step(fauxAssistantMessage("Still here."))]);
  await session.prompt("thanks");
  await settle(session, (snapshot) => idle(snapshot) && snapshot.messages.length >= 8);
  expect(offered[3]).toContain("rename_path");
  expect(offered[3]).not.toContain("ask_user_question");
});

test("a compaction that summarizes away a loaded tool unloads it at the next prompt", async () => {
  const env = environment();
  env.settings.compactionKeepRecentTokens = 1;
  const { session } = await env.open(env.newMeta("chat-unload"));
  const offered: string[][] = [];
  const step =
    (message: ReturnType<typeof fauxAssistantMessage>): FauxResponseStep =>
    (context) => {
      offered.push(getCurrentTools(context.messages).map((tool) => tool.name));
      return message;
    };
  env.faux.setResponses([
    step(
      fauxAssistantMessage([fauxToolCall("tool_search", { query: "rename_path" })], {
        stopReason: "toolUse",
      }),
    ),
    step(fauxAssistantMessage("Loaded.")),
  ]);
  await session.prompt("load the rename tool");
  await settle(session, (snapshot) => idle(snapshot) && snapshot.messages.length >= 4);
  expect(offered[1]).toContain("rename_path");

  // Without a compaction, the load is still in context: the tool stays.
  env.faux.appendResponses([step(fauxAssistantMessage("ok"))]);
  await session.prompt("next");
  await settle(session, (snapshot) => idle(snapshot) && snapshot.messages.length >= 6);
  expect(offered[2]).toContain("rename_path");

  env.faux.appendResponses([fauxAssistantMessage("Summary: loaded a tool earlier.")]);
  await session.compact();
  await settle(session, (snapshot) =>
    snapshot.messages.some((message) => message.role === "compactionSummary"),
  );
  env.faux.appendResponses([step(fauxAssistantMessage("after compaction"))]);
  await session.prompt("and now?");
  await settle(session, (snapshot) =>
    snapshot.messages.some((message) => JSON.stringify(message).includes("after compaction")),
  );
  expect(offered.at(-1)).not.toContain("rename_path");
  expect(offered.at(-1)).toContain("tool_search");
});

test("previews the context at a tree entry without branching there", async () => {
  const env = environment();
  const { session } = await env.open(env.newMeta("chat-context-at"));
  env.faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
  await session.prompt("first");
  await settle(session, (snapshot) => idle(snapshot) && snapshot.messages.length === 2);
  await session.prompt("second");
  await settle(session, (snapshot) => idle(snapshot) && snapshot.messages.length === 4);

  const items = await session.treeItems();
  const firstAnswer = items.find((item) => item.kind === "assistant")!;
  const last = items.at(-1)!;
  const early = await session.contextAt(firstAnswer.id);
  const now = await session.contextAt(last.id);
  expect(early.messages).toBe(2);
  expect(now.messages).toBe(4);
  expect(now.tokens).toBeGreaterThan(early.tokens);
  // Still on the same branch.
  expect(session.snapshot.messages).toHaveLength(4);
});

test("returns a sent prompt with its images for editing", async () => {
  const env = environment();
  const { session } = await env.open(env.newMeta("chat-prompt-at"));
  env.faux.setResponses([fauxAssistantMessage("seen")]);
  const image = { type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" };
  await session.prompt("what is in this picture?", "steer", [image]);
  const done = await settle(
    session,
    (snapshot) => idle(snapshot) && snapshot.messages.length === 2,
  );
  const user = done.messages[0] as { entryId?: number };
  const prompt = await session.promptAt(String(user.entryId));
  expect(prompt.text).toBe("what is in this picture?");
  expect(prompt.images).toEqual([expect.objectContaining({ mimeType: "image/png" })]);
  await expect(session.promptAt(String((user.entryId ?? 0) + 1))).rejects.toThrow();
});

test("session tools find chats and read their turns, tool calls, status, and usage", async () => {
  const env = environment();
  const first = env.newMeta("chat-old");
  await env.store.save(first);
  const old = await env.open(first);
  env.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("read", { path: "a.txt" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Done with the parser."),
  ]);
  await old.session.prompt("fix the parser");
  await settle(old.session, (snapshot) => idle(snapshot) && snapshot.messages.length >= 4);
  await old.session.dispose();

  const second = env.newMeta("chat-new");
  await env.store.save(second);
  const { session } = await env.open(second);
  env.faux.setResponses([fauxAssistantMessage("Hi.")]);
  await session.prompt("hello");
  await settle(session, idle);

  const [list, read] = createSessionTools(env.store, "chat-new");
  const parse = async (tool: typeof list, args: unknown) =>
    JSON.parse((await runTool(tool!, args)).content[0]!.text!);

  expect((await parse(list, { query: "parser" })).sessions).toEqual([
    expect.objectContaining({ id: "chat-old" }),
  ]);
  // Text the title lacks is found in the chat's replies, with a snippet.
  expect((await parse(list, { query: "done with" })).sessions).toEqual([
    expect.objectContaining({ id: "chat-old", match: "Done with the parser." }),
  ]);
  const paged = await parse(list, { limit: 1 });
  expect(paged).toMatchObject({ sessions: [{ id: "chat-new", current: true }], nextOffset: 1 });

  const closed = await parse(read, { id: "chat-old" });
  expect(closed).toMatchObject({ status: "idle", branches: 0, subagents: 0, turnCount: 1 });
  expect(closed.turns[0]).toMatchObject({
    prompt: "fix the parser",
    reply: "Done with the parser.",
    tools: { read: 1 },
  });
  expect(closed.turns[0].status).toBeUndefined();
  expect(closed.turns[0].usage.tokens).toBeGreaterThan(0);
  expect(closed.totals.tokens).toBe(closed.turns[0].usage.tokens);
  expect(Object.keys(closed.totals.byModel)).toEqual(closed.turns[0].models);

  const detail = await parse(read, { id: "chat-old", turn: 1 });
  expect(detail.items.map((item: { type: string }) => item.type)).toEqual([
    "prompt",
    "tool",
    "reply",
  ]);
  expect(detail.items[1]).toMatchObject({ name: "read", args: '{"path":"a.txt"}' });
  expect(detail.items[1].result).toContain("alpha");
  const cut = await parse(read, { id: "chat-old", turn: 1, maxChars: 100 });
  expect(cut.items[0]).toEqual({ type: "prompt", text: "fix the parser" });
  await expect(runTool(read!, { id: "chat-old", turn: 2 })).rejects.toThrow("has 1");

  const current = await parse(read, {});
  expect(current).toMatchObject({ id: "chat-new", turnCount: 1 });
  expect(current.totals.tokens).toBe(session.sessionInfo().tokens);

  // A script calls them like any tool and parses the JSON.
  const codemode = createCodemodeTool({
    tools: [list!, read!],
    runtime: inProcessRuntime(),
    approve: async () => undefined,
  });
  const scripted = await runTool(
    codemode,
    {
      code:
        'const { sessions } = JSON.parse(await tools.list_sessions({ query: "parser" }));\n' +
        "const chat = JSON.parse(await tools.read_session({ id: sessions[0].id }));\n" +
        "return chat.turns.map((turn) => turn.prompt);",
    },
    {
      api: {
        agent: async () => ({ tools: [list!, read!] }),
        commit: async (change: (tx: unknown) => unknown) =>
          change({ doc: async () => ({ values: {} }) }),
      } as never,
    },
  );
  expect(scripted.isError).toBeFalsy();
  expect(scripted.content.map((part) => part.text).join("")).toContain("fix the parser");

  // A read leaves the closed chat whole for its next owner.
  const reopened = await env.open(env.store.get("chat-old")!);
  expect(reopened.session.snapshot.messages).toHaveLength(4);
});

test("with codemode, each tool scripts can call says how", async () => {
  const env = environment();
  const { session } = await env.open(env.newMeta("chat-hints"));
  let tools: Array<{ name: string; description: string }> = [];
  env.faux.setResponses([
    (context) => {
      tools = getCurrentTools(context.messages);
      return fauxAssistantMessage("ok");
    },
  ]);
  await session.prompt("hi");
  await settle(session, idle);

  const description = (name: string) => tools.find((tool) => tool.name === name)?.description;
  expect(description("read")).toContain(
    "Codemode: `tools.read(args)` resolves to its text output.",
  );
  expect(description("todo_write")).toContain("`tools.todo_write(args)`");
  for (const name of ["codemode", "subagent", "tool_search"])
    expect(description(name)).not.toContain("Codemode: `tools.");
});
