import type { VmStartData } from "pi-codemode-internal/protocol";

export {
  isHostToWorkerMessage,
  type HostToWorkerMessage,
  type WorkerToHostMessage,
} from "pi-codemode-internal/protocol";

/**
 * What the host sends first to start one script: pi's VM start data plus what a Web Worker
 * cannot get on its own. Every later message is pi's `HostToWorkerMessage`.
 */
export type WorkerInit = {
  type: "init";
  data: VmStartData;
  wasm: WebAssembly.Module;
  /**
   * Set to 1 by the host to stop a running VM. Only usable where `SharedArrayBuffer` exists;
   * otherwise `Worker.terminate()` alone stops the script.
   */
  interrupt?: SharedArrayBuffer;
  /** QuickJS's own stack guard in bytes; it must trip before the worker's native stack runs out. */
  maxStackSize?: number;
};

/** The side of a message channel one end sees: a Web Worker's global scope or a test double. */
export type MessagePortLike = {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
};

export function isWorkerInit(value: unknown): value is WorkerInit {
  return (
    typeof value === "object" && value !== null && (value as { type?: unknown }).type === "init"
  );
}
