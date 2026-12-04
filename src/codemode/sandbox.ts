import type { CodemodeSandboxBaseOptions } from "@earendil-works/pi-codemode";
// Imported from its module, not the `portable` barrel, which would pull the VM prelude into main.js.
import {
  CodemodeSandboxBase,
  type VmChannel,
  type VmLauncher,
} from "pi-codemode-internal/execution";
import type { WorkerInit } from "./protocol";

export type { CodemodeResult } from "@earendil-works/pi-codemode";

/** The worker as the host sees it: a Web Worker, or an in-process double in tests. */
export type WorkerLike = {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "error", listener: (event: { message?: string }) => void): void;
  terminate(): void;
};

/** What a sandbox needs to start scripts: the compiled QuickJS module and a way to start a worker. */
export type CodemodeRuntime = {
  wasm: WebAssembly.Module;
  createWorker(): WorkerLike;
};

/**
 * QuickJS's stack guard for scripts. Pi's 512 KiB default suits a Node worker's 4 MB stack; an
 * Android WebView worker overflows natively first (256 KiB already does on a Motorola edge 40 neo),
 * which crashes the script instead of throwing a catchable RangeError. 128 KiB allows about 500
 * nested calls.
 */
const WORKER_MAX_STACK_SIZE = 128 * 1024;

export type CodemodeSandboxOptions = CodemodeSandboxBaseOptions & {
  runtime: () => Promise<CodemodeRuntime>;
};

/**
 * Pi's code-mode sandbox with each VM in a Web Worker. Tools, globals, store, timeouts, aborts and
 * the bridge are pi's own (`CodemodeSandboxBase`); this only decides where the VM runs, because
 * pi's `CodemodeSandbox` needs Node's `worker_threads`. Each `execute()` gets its own worker, so a
 * runaway script is killed with `terminate()` and cannot affect a later run.
 */
export class CodemodeSandbox extends CodemodeSandboxBase {
  constructor({ runtime, ...options }: CodemodeSandboxOptions) {
    super(options, webWorkerLauncher(runtime));
  }
}

function webWorkerLauncher(runtime: () => Promise<CodemodeRuntime>): VmLauncher {
  return async (data, events): Promise<VmChannel> => {
    let loaded: CodemodeRuntime;
    try {
      loaded = await runtime();
    } catch (error) {
      throw new Error(`Failed to load the script runtime: ${errorMessage(error)}`);
    }
    // Only a cross-origin isolated page may share memory with a worker; elsewhere terminate()
    // alone stops a spinning script.
    const interrupt =
      typeof SharedArrayBuffer === "function" && globalThis.crossOriginIsolated
        ? new SharedArrayBuffer(4)
        : undefined;
    let worker: WorkerLike;
    try {
      worker = loaded.createWorker();
    } catch (error) {
      throw new Error(`Failed to start worker: ${errorMessage(error)}`);
    }
    worker.addEventListener("message", ({ data: message }) => events.message(message));
    worker.addEventListener("error", (event) =>
      events.failure({ kind: "sandbox", message: event.message || "The script worker failed" }),
    );
    const init: WorkerInit = {
      type: "init",
      data,
      wasm: loaded.wasm,
      interrupt,
      maxStackSize: WORKER_MAX_STACK_SIZE,
    };
    worker.postMessage(init);
    return {
      post: (message) => worker.postMessage(message),
      stop: async () => {
        if (interrupt) Atomics.store(new Int32Array(interrupt), 0, 1);
        try {
          worker.terminate();
        } catch {
          // A worker that cannot be terminated is already gone.
        }
      },
    };
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
