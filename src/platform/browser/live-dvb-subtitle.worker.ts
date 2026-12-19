import { DvbParser, initWasm } from "libbitsub";
import { LiveDvbSubtitleProcessor } from "./live-dvb-processor.ts";
import type { LiveDvbWorkerRequest, LiveDvbWorkerResponse } from "./live-dvb-worker-protocol.ts";

const scope = self as unknown as { postMessage(message: LiveDvbWorkerResponse, transfer?: Transferable[]): void; addEventListener(type: "message", listener: (event: MessageEvent<LiveDvbWorkerRequest>) => void): void };

// The worker keeps the WASM decoder and its dependencies out of the UI bundle.
const processor = new LiveDvbSubtitleProcessor(
  (message, transfer) => scope.postMessage(message, transfer),
  async () => { await initWasm(); return new DvbParser(); },
);

scope.addEventListener("message", (event) => processor.handle(event.data));
