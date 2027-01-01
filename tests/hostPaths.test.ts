import { afterEach, expect, test, vi } from "vitest";
import { currentUri, pathReplacements, previousUris } from "../src/platform/hostPaths";

afterEach(() => vi.unstubAllGlobals());

const OLD = "file:///var/mobile/Containers/Data/Application/OLD/Library/NoCloud";
const OLDER = "file:///var/mobile/Containers/Data/Application/OLDER/Library/NoCloud";
const NOW = "file:///var/mobile/Containers/Data/Application/NOW/Library/NoCloud";
const moves = [
  { from: OLD, to: NOW },
  { from: OLDER, to: NOW },
];

function host(platformId: string, exec: (...args: never[]) => void) {
  const spy = vi.fn(exec);
  vi.stubGlobal("cordova", { platformId, exec: spy });
  return spy;
}

test("only iOS is asked for earlier folder paths", async () => {
  const exec = host("android", () => undefined);
  expect(await pathReplacements()).toEqual([]);
  expect(exec).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  expect(await pathReplacements()).toEqual([]);
});

test("the host's moves come back without trailing slashes or malformed items", async () => {
  const exec = host("ios", ((success: (value: unknown) => void) =>
    success([
      { from: `${OLD}/`, to: `${NOW}/` },
      { from: NOW, to: NOW },
      { from: 1, to: NOW },
      null,
    ])) as never);
  expect(await pathReplacements()).toEqual([{ from: OLD, to: NOW }]);
  expect(exec.mock.calls[0]?.slice(2)).toEqual(["File", "getPathReplacements", []]);
});

test.each([
  ["fails", ((_ok: unknown, failure: (error: unknown) => void) => failure("nope")) as never],
  [
    "throws",
    (() => {
      throw new Error("no such service");
    }) as never,
  ],
  ["never answers", (() => undefined) as never],
  ["answers with something else", ((success: (value: unknown) => void) => success("x")) as never],
])("a host that %s counts as no moves", async (_name, exec) => {
  host("ios", exec);
  expect(await pathReplacements(10)).toEqual([]);
});

test("a saved URI under a moved folder points at where the folder is now", () => {
  expect(currentUri(`${OLD}/public/app`, moves)).toBe(`${NOW}/public/app`);
  expect(currentUri(OLDER, moves)).toBe(NOW);
  expect(currentUri(`${NOW}/public/app`, moves)).toBe(`${NOW}/public/app`);
  expect(currentUri(`${OLD}er/public/app`, moves)).toBe(`${OLD}er/public/app`);
  expect(currentUri("content://tree/app", moves)).toBe("content://tree/app");
});

test("a folder's earlier URIs are every moved root with the same path below it", () => {
  expect(previousUris(`${NOW}/public/app`, moves)).toEqual([
    `${OLD}/public/app`,
    `${OLDER}/public/app`,
  ]);
  expect(previousUris("file:///storage/emulated/0/app", moves)).toEqual([]);
  expect(previousUris(`${NOW}where/app`, moves)).toEqual([]);
});

test("an answer that comes after the wait is handed on instead of dropped", async () => {
  let answer: (value: unknown) => void = () => undefined;
  host("ios", ((success: (value: unknown) => void) => {
    answer = success;
  }) as never);
  const late = vi.fn();
  expect(await pathReplacements(5, late)).toEqual([]);
  expect(late).not.toHaveBeenCalled();
  answer([{ from: OLD, to: NOW }]);
  expect(late).toHaveBeenCalledWith([{ from: OLD, to: NOW }]);
});

test("an answer in time is not also reported as late", async () => {
  host("ios", ((success: (value: unknown) => void) => success([{ from: OLD, to: NOW }])) as never);
  const late = vi.fn();
  expect(await pathReplacements(50, late)).toEqual([{ from: OLD, to: NOW }]);
  expect(late).not.toHaveBeenCalled();
});
