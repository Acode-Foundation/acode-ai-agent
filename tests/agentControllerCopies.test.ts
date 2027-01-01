// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, expect, test, vi } from "vitest";
import { AgentController } from "../src/app/agentController";

// Import, fork and clone make a chat through the controller, here with real sessions.
let controller: AgentController | undefined;

afterEach(async () => {
  await controller?.dispose();
  controller = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("an imported session and a clone of it each become a chat with the messages", async () => {
  const session = [
    { type: "session", version: 3, id: "s", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/" },
    {
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: "2026-01-01T00:00:01.000Z",
      message: { role: "user", content: "Ship it", timestamp: 1 },
    },
  ];
  const folders = [{ url: "file:///storage/emulated/0/app", title: "app" }];
  const browser = async () => ({ url: "file:///s.jsonl", name: "Old work.jsonl" });
  const missing = async () => {
    throw new Error("not found");
  };
  const host = {
    require: (name: string) =>
      name === "addedfolder" ? folders : name === "fileBrowser" ? browser : undefined,
    joinUrl: (base: string, path: string) => `${base.replace(/\/+$/, "")}/${path}`,
    pushNotification: vi.fn(),
    fsOperation: (uri: string) => ({
      readFile: async () =>
        uri === "file:///s.jsonl"
          ? session.map((line) => JSON.stringify(line)).join("\n")
          : missing(),
      lsDir: missing,
      stat: missing,
      exists: async () => false,
    }),
  };
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("fetch", vi.fn(missing));
  vi.stubGlobal("acode", host);
  Object.assign(window, { acode: host, editorManager: { on: vi.fn(), off: vi.fn(), files: [] } });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  localStorage.clear();

  controller = new AgentController(null);
  await controller.initialize();
  await controller.importConversation();
  const imported = controller.state.activeChatId!;
  expect(controller.state.messages).toHaveLength(1);
  await controller.forkConversation();
  expect(controller.state.activeChatId).not.toBe(imported);
  expect(controller.state.messages).toHaveLength(1);
  const titles = controller.state.chats.map((chat) => chat.title);
  expect(titles).toContain("Old work");
  expect(titles).toContain("Old work (clone)");
});
