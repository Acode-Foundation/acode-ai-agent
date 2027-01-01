import { accountUri } from "./pathSandbox";
import { folderSpelling, getAddedFolders } from "./sidebarFolders";

/**
 * The editor tab a file is open in. Acode looks tabs up by their exact URL, so a remote file
 * opened before its folder's password or options changed is found by account and path instead:
 * its unsaved edits must not be missed. Another account's tab is never taken for it.
 *
 * Such a tab is moved to the URL asked for. Saving it then uses the login that works, and Acode
 * finds it there too rather than opening the file a second time.
 */
export function openTab(uri: string): Acode.EditorFile | undefined {
  const manager = (globalThis as { editorManager?: typeof editorManager }).editorManager;
  if (!manager) return undefined;
  const exact = manager.getFile(uri, "uri");
  if (exact) return exact;
  const place = accountUri(uri);
  if (!place) return undefined;
  const tab = (manager.files ?? []).find((file) => file?.uri && accountUri(file.uri) === place);
  if (tab && inOpenFolder(uri)) moveTab(tab, uri);
  return tab;
}

/** Whether Acode has the file's folder open under this very URL, so it is not itself outdated. */
function inOpenFolder(uri: string): boolean {
  return getAddedFolders().some(({ url }) => {
    const [root = "", options = ""] = folderSpelling(url).split(/(?=\?)/, 2);
    return uri.startsWith(`${root}/`) && uri.endsWith(options);
  });
}

function moveTab(tab: Acode.EditorFile, uri: string): void {
  const { readOnly } = tab;
  try {
    tab.uri = uri;
    // Acode makes a tab writable when its URL changes.
    if (readOnly) tab.readOnly = true;
  } catch (error) {
    console.warn("An open file could not be moved to its folder's URL", error);
  }
}
