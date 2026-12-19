import { expect, it } from "vitest";
import { encodeDvbClear, encodeDvbDisplaySet, syntheticSubtitleBitmap } from "../../core/subtitles/dvb-synthetic-encoder.ts";
import { muxDvbSubtitleTs } from "../../core/subtitles/dvb-synthetic-ts.ts";
import { createInThreadDvbWorkerPort } from "./live-dvb-in-thread-port.ts";
import type { LiveDvbWorkerResponse } from "./live-dvb-worker-protocol.ts";

const PAGE = 0x2a;

function syntheticStream(): ArrayBuffer {
  const subtitle = encodeDvbDisplaySet({
    pageId: PAGE, ptsSeconds: 2, timeoutSeconds: 4,
    regions: [{ id: 1, x: 100, y: 480, width: 200, height: 24, depth: 4, pixels: syntheticSubtitleBitmap(200, 24, 4, 3) }],
  });
  const bytes = muxDvbSubtitleTs([subtitle, encodeDvbClear(PAGE, 5)], PAGE, 6);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function open() {
  const tasks: Array<() => void> = [];
  const messages: LiveDvbWorkerResponse[] = [];
  const port = createInThreadDvbWorkerPort((task) => { tasks.push(task); });
  port.addEventListener("message", (event) => messages.push((event as MessageEvent<LiveDvbWorkerResponse>).data));
  const settle = async () => {
    for (let round = 0; round < 20; round += 1) {
      while (tasks.length) tasks.shift()!();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };
  return { port, messages, tasks, settle };
}

it("finds a DVB subtitle track and draws it with the JavaScript decoder, without a worker or WebAssembly", async () => {
  const { port, messages, settle } = open();
  port.postMessage({ type: "fragment", buffer: syntheticStream(), startSeconds: 0 });
  await settle();
  const tracks = messages.find((message) => message.type === "tracks");
  expect(tracks).toMatchObject({ tracks: [{ language: "fin" }] });
  expect(messages.some((message) => message.type === "ack")).toBe(true);
  expect(messages.some((message) => message.type === "error")).toBe(false);

  const trackId = (tracks as Extract<LiveDvbWorkerResponse, { type: "tracks" }>).tracks[0]!.id;
  port.postMessage({ type: "select", trackId });
  port.postMessage({ type: "fragment", buffer: syntheticStream(), startSeconds: 0 });
  await settle();
  await new Promise((resolve) => setTimeout(resolve, 220));
  port.postMessage({ type: "time", seconds: 3 });
  await settle();
  const frame = messages.find((message) => message.type === "frame") as Extract<LiveDvbWorkerResponse, { type: "frame" }> | undefined;
  expect(frame).toMatchObject({ screenWidth: 720, screenHeight: 576 });
  expect(frame!.rgba.byteLength).toBe(frame!.width * frame!.height * 4);
  expect(frame!.x).toBeGreaterThanOrEqual(100);
  expect(frame!.y).toBeGreaterThanOrEqual(480);
  port.terminate();
});

it("does not run the request inside postMessage, and stops after terminate", async () => {
  const { port, messages, tasks, settle } = open();
  port.postMessage({ type: "fragment", buffer: syntheticStream(), startSeconds: 0 });
  expect(messages).toEqual([]);
  expect(tasks.length).toBe(1);
  port.terminate();
  await settle();
  expect(messages).toEqual([]);
});
