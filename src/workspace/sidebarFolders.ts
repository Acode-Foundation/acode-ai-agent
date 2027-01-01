import type { WorkspaceInfo } from "../core/types";
import { workspaceId } from "./pathSandbox";

function acodeHost(): typeof acode | undefined {
  return (globalThis as typeof globalThis & { acode?: typeof acode }).acode;
}

export function getAddedFolders(): Acode.Folder[] {
  let fromApi: unknown;
  try {
    fromApi = acodeHost()?.require("addedfolder");
  } catch {
    // No host to ask, as in a worker or a test: no folders are open.
  }
  const folders = Array.isArray(fromApi)
    ? fromApi
    : (globalThis as typeof globalThis & { addedFolder?: Acode.Folder[] }).addedFolder;
  if (!Array.isArray(folders)) return [];
  return folders.filter((folder): folder is Acode.Folder =>
    Boolean(folder && typeof folder.url === "string" && folder.url),
  );
}

export function getAvailableWorkspaces(): WorkspaceInfo[] {
  // Acode can have one folder open twice, with and without a trailing slash: one workspace.
  // Only that is merged: two accounts on one server share an id but are different folders.
  const spellings = new Set<string>();
  return getAddedFolders()
    .map((folder) => workspaceFromFolder(folder))
    .filter((workspace) => {
      const spelling = folderSpelling(workspace.rootUri);
      if (spellings.has(spelling)) return false;
      spellings.add(spelling);
      return true;
    });
}

/** A folder URL without the trailing slash Acode adds or leaves out depending on how it was opened. */
export function folderSpelling(url: string): string {
  return url.replace(/\/+(?=$|\?)/, "");
}

/**
 * The URL Acode has a folder open under now; `rootUri` itself while the folder is not open.
 * A folder comes back under another URL when it is closed and opened again another way (with or
 * without its trailing slash) or, for a remote one, with a corrected password or other options.
 */
export function openFolderUrl(rootUri: string): string {
  const open = getAddedFolders();
  if (!open.length) return rootUri;
  // First the folder itself, as Acode lists it first: that listing is the one Acode keeps indexed.
  const spelling = folderSpelling(rootUri);
  for (const { url } of open) if (url === rootUri || folderSpelling(url) === spelling) return url;
  // Then the same place reached with other connection details, by the same account only: on a
  // server another account's folder can be a different directory, and a chat never moves to it.
  const id = folderId(rootUri);
  const user = userOf(rootUri);
  return (
    open.map((folder) => folder.url).find((url) => folderId(url) === id && userOf(url) === user) ??
    rootUri
  );
}

const folderIds = new Map<string, string>();

/** `workspaceId`, remembered: it is asked for every open folder on each file access. */
function folderId(url: string): string {
  let id = folderIds.get(url);
  if (id === undefined) {
    if (folderIds.size > 200) folderIds.clear();
    id = workspaceId(url);
    folderIds.set(url, id);
  }
  return id;
}

/** The account a remote folder's URL signs in with; empty when it names none. */
export function userOf(url: string): string {
  try {
    return new URL(url).username;
  } catch {
    return "";
  }
}

export function workspaceFromFolder(folder: Acode.Folder): WorkspaceInfo {
  const rootUri = folder.url;
  const scheme = /^([a-z][a-z\d+.-]*):/i.exec(rootUri)?.[1]?.toLowerCase() ?? "file";
  return {
    id: workspaceId(rootUri),
    name: folder.title || rootUri.split("/").pop() || "Workspace",
    rootUri,
    scheme,
    remote: scheme === "ftp" || scheme === "sftp",
  };
}

export function subscribeToSidebarFolders(listener: () => void): () => void {
  const manager = window.editorManager;
  if (!manager?.on) return () => undefined;
  manager.on("add-folder", listener);
  manager.on("remove-folder", listener);
  manager.on("update-folder", listener);
  return () => {
    manager.off("add-folder", listener);
    manager.off("remove-folder", listener);
    manager.off("update-folder", listener);
  };
}
