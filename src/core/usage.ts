import type { Usage } from "@earendil-works/pi-ai";

/**
 * Sum spends into one. Missing numbers read as 0, so usage read back from storage, which may
 * predate a field, still adds up.
 */
export function addUsage(total: Usage | undefined, usage: Usage): Usage {
  if (!total) return structuredClone(usage);
  const sum = (a: number | undefined, b: number | undefined) => (a ?? 0) + (b ?? 0);
  // Breakdowns only some providers report: kept when either side has one, absent otherwise.
  const optional = (key: "cacheWrite1h" | "reasoning" | "imageOutput") =>
    total[key] === undefined && usage[key] === undefined
      ? {}
      : { [key]: sum(total[key], usage[key]) };
  return {
    input: sum(total.input, usage.input),
    output: sum(total.output, usage.output),
    ...optional("reasoning"),
    ...optional("imageOutput"),
    cacheRead: sum(total.cacheRead, usage.cacheRead),
    cacheWrite: sum(total.cacheWrite, usage.cacheWrite),
    ...optional("cacheWrite1h"),
    totalTokens: sum(total.totalTokens, usage.totalTokens),
    cost: {
      input: sum(total.cost?.input, usage.cost?.input),
      output: sum(total.cost?.output, usage.cost?.output),
      cacheRead: sum(total.cost?.cacheRead, usage.cost?.cacheRead),
      cacheWrite: sum(total.cost?.cacheWrite, usage.cost?.cacheWrite),
      total: sum(total.cost?.total, usage.cost?.total),
      // Billed only when every part was billed; one catalog estimate makes the sum an estimate.
      ...(total.cost?.totalFromProvider && usage.cost?.totalFromProvider
        ? { totalFromProvider: true }
        : {}),
    },
  };
}
