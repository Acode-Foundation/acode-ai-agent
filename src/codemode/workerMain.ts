import { startVm, type VmSession } from "pi-codemode-internal/vm";
import {
  isHostToWorkerMessage,
  isWorkerInit,
  type HostToWorkerMessage,
  type MessagePortLike,
} from "./protocol";

/**
 * One worker runs one script inside a fresh QuickJS VM (its own wasm instance), driven by pi's
 * own VM bridge, and relays its messages to the host. The host terminates the worker when the
 * script settles, times out, or is aborted. Keeping the VM off the UI thread means a spinning
 * script never freezes Acode.
 */
export function runCodemodeWorker(port: MessagePortLike): void {
  let started = false;
  let session: VmSession | undefined;
  // The VM may call tools before `startVm` resolves; their results wait for the session.
  const queued: HostToWorkerMessage[] = [];
  const post = (message: unknown) => port.postMessage(message);

  port.addEventListener("message", ({ data }) => {
    if (isWorkerInit(data)) {
      if (started) return;
      started = true;
      const interrupt = data.interrupt ? new Int32Array(data.interrupt) : undefined;
      startVm({
        data: data.data,
        wasm: data.wasm,
        maxStackSize: data.maxStackSize,
        post,
        shouldInterrupt: interrupt ? () => Atomics.load(interrupt, 0) !== 0 : () => false,
      }).then(
        (created) => {
          session = created;
          for (const message of queued.splice(0)) created.deliver(message);
        },
        (error: unknown) =>
          post({
            type: "crash",
            message: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
          }),
      );
      return;
    }
    if (!isHostToWorkerMessage(data)) return;
    if (session) session.deliver(data);
    else queued.push(data);
  });
}
