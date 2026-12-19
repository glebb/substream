import { DvbSubtitleDecoder } from "../../core/subtitles/dvb-decoder.ts";
import { LiveDvbSubtitleProcessor } from "./live-dvb-processor.ts";
import type { LiveDvbWorkerRequest, LiveDvbWorkerResponse, WorkerPort } from "./live-dvb-worker-protocol.ts";

/**
 * Stands in for the subtitle worker on engines that have neither module
 * workers nor WebAssembly (Tizen 3 is Chromium 47). The same processor runs
 * on the page with the JavaScript decoder. Every request is handled in its
 * own task and transport-stream windows are capped at 512 KiB, so one task
 * stays short and playback controls keep responding.
 */
export function createInThreadDvbWorkerPort(schedule: (task: () => void) => void = (task) => { setTimeout(task, 0); }): WorkerPort {
  const listeners = new Set<EventListener>();
  let terminated = false;
  const processor = new LiveDvbSubtitleProcessor(
    (message: LiveDvbWorkerResponse) => schedule(() => {
      if (terminated) return;
      listeners.forEach((listener) => listener({ data: message } as unknown as Event));
    }),
    () => new DvbSubtitleDecoder(),
  );
  return {
    postMessage(message: LiveDvbWorkerRequest) {
      if (terminated) return;
      schedule(() => { if (!terminated || message.type === "dispose") processor.handle(message); });
    },
    addEventListener(type, listener) { if (type === "message") listeners.add(listener); },
    removeEventListener(type, listener) { if (type === "message") listeners.delete(listener); },
    terminate() {
      terminated = true;
      listeners.clear();
      processor.handle({ type: "dispose" });
    },
  };
}
