// @vitest-environment happy-dom
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { expect, onTestFinished, test, vi } from "vitest";
import type { AgentController } from "../src/app/agentController";
import type { PublicAgentState } from "../src/core/types";
import { ChatSheet } from "../src/ui/App";
import { workspaceId } from "../src/workspace/pathSandbox";
import { getAvailableWorkspaces } from "../src/workspace/sidebarFolders";

test("the session list keeps its folder when Acode reopens it under another URL", async () => {
  const site = (user: string, password: string, slash = "") => ({
    title: user,
    url: `ftp://${user}:${password}@host:21/site${slash}`,
  });
  const other = { title: "other", url: "file:///storage/emulated/0/other" };
  let folders = [site("bob", "old"), other];
  vi.stubGlobal("acode", {
    require: (name: string) => (name === "addedfolder" ? folders : undefined),
  });
  const root = document.body.appendChild(document.createElement("div"));
  onTestFinished(() => {
    act(() => render(null, root));
    root.remove();
    vi.unstubAllGlobals();
  });
  const chat = (title: string, url: string) => ({
    id: title,
    title,
    workspaceId: workspaceId(url),
    workspaceName: title,
    updatedAt: 1,
    running: false,
  });
  const newConversation = vi.fn(async () => undefined);
  const controller = {
    get workspaces() {
      return getAvailableWorkspaces();
    },
    newConversation,
  } as unknown as AgentController;
  const workspace = getAvailableWorkspaces()[0];
  const show = () =>
    act(async () => {
      const state = {
        workspace,
        chats: [chat("In site", folders[0]!.url), chat("In other", other.url)],
      } as unknown as PublicAgentState;
      render(h(ChatSheet, { controller, state, onClose: vi.fn(), onError: vi.fn() }), root);
    });
  const shown = () => [...root.querySelectorAll(".chat-copy b")].map((title) => title.textContent);
  await show();
  expect(shown()).toEqual(["In site"]);

  folders = [site("bob", "old", "/"), other];
  await show();
  expect(shown()).toEqual(["In site"]);

  folders = [site("bob", "new"), other];
  await show();
  expect(shown()).toEqual(["In site"]);
  await act(async () =>
    root.querySelector<HTMLButtonElement>('[aria-label="New session"]')!.click(),
  );
  expect(newConversation).toHaveBeenCalledExactlyOnceWith(site("bob", "new").url);

  // Closed and added again, as when its password is corrected: the choice is kept.
  folders = [other];
  await show();
  expect(shown()).toEqual(["In site", "In other"]);
  folders = [site("bob", "newer"), other];
  await show();
  expect(shown()).toEqual(["In site"]);

  // Another account's folder is not the chosen one.
  folders = [site("alice", "pw"), other];
  await show();
  expect(shown()).toEqual(["In site", "In other"]);
});
