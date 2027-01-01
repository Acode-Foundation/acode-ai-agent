/** A folder prefix the host moved: URIs under `from` now live under `to`. */
export type PathReplacement = { from: string; to: string };

type NativeExec = (
  success: (value: unknown) => void,
  failure: (error: unknown) => void,
  service: string,
  action: string,
  args: unknown[],
) => void;

const TIMEOUT_MS = 2_000;

/**
 * Where the app's own folders used to be. iOS gives the app a new data container path on
 * every install and update, and Acode keeps the earlier ones so saved file URLs can follow.
 * Empty on other platforms, and when the host cannot answer. Startup does not wait longer than
 * `timeoutMs`; an answer that comes after that goes to `onLate`.
 */
export function pathReplacements(
  timeoutMs = TIMEOUT_MS,
  onLate?: (replacements: PathReplacement[]) => void,
): Promise<PathReplacement[]> {
  const cordova = (globalThis as { cordova?: { platformId?: string; exec?: NativeExec } }).cordova;
  const exec = cordova?.exec;
  if (cordova?.platformId !== "ios" || typeof exec !== "function") return Promise.resolve([]);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(parseReplacements(value));
    };
    const answer = (value: unknown) => {
      if (settled) onLate?.(parseReplacements(value));
      else finish(value);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    try {
      exec.call(cordova, answer, () => finish(undefined), "File", "getPathReplacements", []);
    } catch {
      finish(undefined);
    }
  });
}

function parseReplacements(value: unknown): PathReplacement[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const { from, to } = (item ?? {}) as Partial<PathReplacement>;
    return typeof from === "string" && typeof to === "string" && from && to && from !== to
      ? [{ from: trimSlashes(from), to: trimSlashes(to) }]
      : [];
  });
}

/** The URI a saved one points at now: the host's move applied, if it was under a moved folder. */
export function currentUri(uri: string, replacements: readonly PathReplacement[]): string {
  if (replacements.some(({ to }) => under(uri, to))) return uri;
  const moved = [...replacements]
    .sort((a, b) => b.from.length - a.from.length)
    .find(({ from }) => under(uri, from));
  return moved ? moved.to + uri.slice(moved.from.length) : uri;
}

/** Every URI the host would have given `uri` before its folder moved. */
export function previousUris(uri: string, replacements: readonly PathReplacement[]): string[] {
  return [
    ...new Set(
      replacements
        .filter(({ to }) => under(uri, to))
        .map(({ from, to }) => from + uri.slice(to.length)),
    ),
  ];
}

function under(uri: string, root: string): boolean {
  return uri === root || uri.startsWith(`${root}/`);
}

function trimSlashes(uri: string): string {
  return uri.replace(/\/+$/, "");
}
