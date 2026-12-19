const MAX_CACHED_BYTES = 2 * 1024 * 1024;
const MAX_REQUEST_BYTES_LIMIT = 16 * 1024 * 1024;
/** Responses at least this large measure bandwidth; smaller ones mostly measure latency. */
const MIN_RATE_SAMPLE_BYTES = 1024 * 1024;
const ADAPTIVE_STEP_BYTES = 256 * 1024;
/** Backoff for a dropped request once the provider has already served this file. */
const TRANSIENT_RETRY_DELAYS_MS = [500, 1_500, 3_000];
const REQUEST_TIMEOUT_MS = 15_000;
/** Larger read-ahead requests get time for a slow provider: at least 2 Mbit/s. */
const MIN_TIMEOUT_BITS_PER_SECOND = 2_000_000;

export class VodRangeSourceError extends Error {
  constructor(readonly reason: "request" | "redirect" | "timeout" | "status" | "metadata" | "range" | "size" | "disposed") {
    const messages: Record<VodRangeSourceError["reason"], string> = {
      request: "Video range request failed",
      redirect: "Video provider redirected the media request",
      timeout: "Video provider range request timed out",
      status: "Video provider does not support byte ranges",
      metadata: "Video provider range metadata is missing or hidden",
      range: "Video provider returned an invalid byte range",
      size: "Video range request exceeds the request size limit",
      disposed: "Video range source has been disposed",
    };
    super(messages[reason]);
    this.name = "VodRangeSourceError";
  }
}

export class VodRangeSourceAbortedError extends Error {
  constructor() {
    super("Video range request was cancelled");
    this.name = "AbortError";
  }
}

type RangeRequest = typeof fetch;
type CacheEntry = { start: number; end: number; bytes: Uint8Array };

/** Reads bounded byte ranges directly from a provider URL without exposing request errors or URLs. */
export class VodRangeSource {
  private readonly request: RangeRequest;
  /**
   * Two most recent responses, newest first. A one-off read elsewhere (the
   * index at the end of the file, a header probe) must not evict the
   * sequential read position and force it to be downloaded again.
   */
  private caches: CacheEntry[] = [];
  private size?: number;
  private disposed = false;
  private activeController: AbortController | undefined;
  private removeExternalAbort = () => {};
  private cancelActive: (() => void) | undefined;
  private readQueue: Promise<void> = Promise.resolve();
  private readonly maxRequestBytes: number;
  private readonly minRequestBytes: number;
  private readonly adaptiveMaxRequestBytes: number;
  /** Current read-ahead size; grows with measured speed when adaptive sizing is on. */
  private requestBytes: number;
  private rateBytesPerSecond: number | undefined;
  /** Response bytes received so far; used for a download-speed diagnostic. */
  downloadedBytes = 0;

  constructor(
    private readonly url: string,
    private readonly options: {
      signal?: AbortSignal; request?: typeof fetch;
      /** Largest single range request and cache entry (default 2 MiB, at most 16 MiB). */
      maxRequestBytes?: number;
      /** Read ahead: fetch at least this many bytes per request and serve later reads from the cache. */
      minRequestBytes?: number;
      /**
       * Retry a timed-out, dropped or rejected request after the provider has
       * already served this file, instead of failing the whole stream.
       */
      retryTransientFailures?: boolean;
      /**
       * Grow read-ahead with measured speed, up to this size, so each request
       * spends most of its time transferring rather than waiting for the
       * provider's redirect and first byte. Providers that allow only one
       * connection cannot be sped up with parallel requests instead.
       */
      adaptiveMaxRequestBytes?: number;
      /** Transfer time each adaptive request aims for (default 3.5 seconds). */
      adaptiveTargetSeconds?: number;
      /** Clock for tests. */
      now?: () => number;
    } = {},
  ) {
    const bytes = (value: number | undefined, fallback: number) =>
      value !== undefined && Number.isSafeInteger(value) && value > 0 ? Math.min(MAX_REQUEST_BYTES_LIMIT, value) : fallback;
    const adaptiveMax = bytes(options.adaptiveMaxRequestBytes, 0);
    this.maxRequestBytes = Math.max(bytes(options.maxRequestBytes, MAX_CACHED_BYTES), adaptiveMax);
    this.minRequestBytes = Math.min(this.maxRequestBytes, bytes(options.minRequestBytes, 0));
    this.adaptiveMaxRequestBytes = Math.max(this.minRequestBytes, adaptiveMax);
    this.requestBytes = this.minRequestBytes;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("protocol");
    } catch {
      throw new VodRangeSourceError("request");
    }
    this.request = options.request ?? fetch.bind(globalThis);
  }

  async read(start: number, end: number): Promise<Uint8Array> {
    const predecessor = this.readQueue;
    let unlock!: () => void;
    this.readQueue = new Promise<void>((resolve) => { unlock = resolve; });
    await predecessor;
    try {
      this.assertUsable();
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
        throw new VodRangeSourceError("range");
      }
      if (end === start) return new Uint8Array(0);
      if (end - start > this.maxRequestBytes) throw new VodRangeSourceError("size");
      if (this.size !== undefined) {
        if (start >= this.size) return new Uint8Array(0);
        end = Math.min(end, this.size);
      }
      const hit = this.caches.find((entry) => start >= entry.start && end <= entry.end);
      if (hit) {
        this.remember(hit);
        return hit.bytes.slice(start - hit.start, end - hit.start);
      }

      // A read that starts inside a cached response fetches only the missing tail.
      const cached = this.caches.find((entry) => start >= entry.start && start < entry.end);
      const head = cached ? cached.bytes.slice(start - cached.start) : undefined;
      const fetchStart = head ? cached!.end : start;
      // Fewer, larger requests: the provider's per-request latency, not its
      // bandwidth, often limits sequential range reads.
      let requestEnd = Math.max(end, fetchStart + this.requestBytes);
      if (this.size !== undefined) requestEnd = Math.min(requestEnd, this.size);
      let result: Awaited<ReturnType<VodRangeSource["fetchRange"]>>;
      for (let attempt = 0; ; attempt++) {
        try {
          const started = this.clock();
          result = await this.fetchRange(fetchStart, requestEnd, end);
          this.learnRate(result.bytes.byteLength, this.clock() - started);
          break;
        } catch (error) {
          const delay = TRANSIENT_RETRY_DELAYS_MS[attempt];
          // Only after a successful response: a provider that rejects the
          // first request (CORS, no ranges) should fail fast to native playback.
          const transient = error instanceof VodRangeSourceError && ["timeout", "request", "status"].includes(error.reason);
          if (!this.options.retryTransientFailures || this.size === undefined || !transient || delay === undefined) throw error;
          await this.pause(delay);
        }
      }
      this.assertUsable();
      this.size = result.total;
      this.remember({ start: result.start, end: result.start + result.bytes.length, bytes: result.bytes });
      if (head) {
        const tail = result.bytes.slice(0, Math.max(0, Math.min(end, result.start + result.bytes.length) - result.start));
        const joined = new Uint8Array(head.length + tail.length);
        joined.set(head);
        joined.set(tail, head.length);
        return joined;
      }
      if (start >= result.start + result.bytes.length) return new Uint8Array(0);
      return result.bytes.slice(start - result.start, Math.min(end, result.start + result.bytes.length) - result.start);
    } finally {
      unlock();
    }
  }

  async getSize(): Promise<number> {
    this.assertUsable();
    if (this.size !== undefined) return this.size;
    await this.read(0, 1);
    this.assertUsable();
    if (this.size === undefined) throw new VodRangeSourceError("range");
    return this.size;
  }

  private clock(): number {
    return this.options.now?.() ?? (typeof performance !== "undefined" ? performance.now() : Date.now());
  }

  /** Smoothed whole-request speed (latency included) sets the next read-ahead size. */
  private learnRate(bytes: number, milliseconds: number): void {
    if (this.adaptiveMaxRequestBytes <= this.minRequestBytes || bytes < MIN_RATE_SAMPLE_BYTES || milliseconds <= 0) return;
    const sample = bytes / (milliseconds / 1000);
    this.rateBytesPerSecond = this.rateBytesPerSecond === undefined ? sample : (this.rateBytesPerSecond + sample) / 2;
    const target = this.rateBytesPerSecond * (this.options.adaptiveTargetSeconds ?? 3.5);
    const stepped = Math.round(target / ADAPTIVE_STEP_BYTES) * ADAPTIVE_STEP_BYTES;
    this.requestBytes = Math.min(this.adaptiveMaxRequestBytes, Math.max(this.minRequestBytes, stepped));
  }

  /** Current read-ahead request size, for diagnostics. */
  get currentRequestBytes(): number { return this.requestBytes; }

  private remember(entry: CacheEntry): void {
    this.caches = [entry, ...this.caches.filter((other) => other !== entry)].slice(0, 2);
  }

  /** Waits for a retry delay, ending early with the usual error if disposed or aborted. */
  private pause(milliseconds: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer);
        this.options.signal?.removeEventListener("abort", finish);
        try { this.assertUsable(); resolve(); } catch (error) { reject(error); }
      };
      const timer = setTimeout(finish, milliseconds);
      this.options.signal?.addEventListener("abort", finish, { once: true });
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.activeController?.abort();
    this.cancelActive?.();
    this.removeExternalAbort();
    this.caches = [];
  }

  private assertUsable(): void {
    if (this.disposed) throw new VodRangeSourceError("disposed");
    if (this.options.signal?.aborted) throw new VodRangeSourceAbortedError();
  }

  /**
   * `requiredEnd` is what the caller needs; bytes up to `requestedEnd` are
   * read-ahead. Providers may cap a range response, so a shorter answer that
   * still covers `requiredEnd` is valid.
   */
  private async fetchRange(start: number, requestedEnd: number, requiredEnd = requestedEnd): Promise<{ start: number; bytes: Uint8Array; total: number }> {
    const controller = typeof AbortController === "function" ? new AbortController() : undefined;
    this.activeController = controller;
    const init: RequestInit = {
      method: "GET",
      headers: { Range: `bytes=${start}-${requestedEnd - 1}` },
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      redirect: "follow",
      ...(controller ? { signal: controller.signal } : {}),
    };
    let rejectCancelled!: (error: Error) => void;
    const cancelled = new Promise<never>((_resolve, reject) => { rejectCancelled = reject; });
    const timeout = setTimeout(() => {
      controller?.abort();
      rejectCancelled(new VodRangeSourceError("timeout"));
    }, Math.max(REQUEST_TIMEOUT_MS, Math.ceil((requestedEnd - start) * 8 / MIN_TIMEOUT_BITS_PER_SECOND * 1000)));
    const onExternalAbort = () => {
      controller?.abort();
      rejectCancelled(new VodRangeSourceAbortedError());
    };
    this.cancelActive = () => rejectCancelled(this.disposed ? new VodRangeSourceError("disposed") : new VodRangeSourceAbortedError());
    this.options.signal?.addEventListener("abort", onExternalAbort, { once: true });
    this.removeExternalAbort = () => this.options.signal?.removeEventListener("abort", onExternalAbort);
    try {
      if (this.options.signal?.aborted) throw new VodRangeSourceAbortedError();
      const response = await Promise.race([this.request(this.url, init), cancelled]);
      this.assertUsable();
      if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
        await cancelBody(response);
        throw new VodRangeSourceError("redirect");
      }
      if (response.status !== 206) {
        await cancelBody(response);
        throw new VodRangeSourceError("status");
      }
      const contentRange = response.headers.get("content-range");
      let parsed = parseContentRange(contentRange);
      if (contentRange === null) {
        try {
          let total = this.size;
          if (total === undefined) {
            // Content-Length is CORS-safelisted; Content-Range is not. A HEAD
            // request can discover the whole-file size without downloading it.
            const { headers: _rangeHeaders, ...headInit } = init;
            // Some media gateways reject HEAD. In that case, obtain the
            // whole-file headers with GET and cancel its body immediately.
            for (const method of ["HEAD", "GET"] as const) {
              try {
                const probe = await Promise.race([this.request(this.url, { ...headInit, method }), cancelled]);
                const length = probe.headers.get("content-length");
                const probeSize = length && /^\d+$/.test(length) ? Number(length) : NaN;
                const type = probe.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
                await cancelBody(probe);
                if (probe.status === 200 && Number.isSafeInteger(probeSize) && probeSize > 0
                  && type !== "text/html" && type !== "application/json") {
                  total = probeSize;
                  break;
                }
              } catch (error) {
                this.assertUsable();
                if (controller?.signal.aborted) throw new VodRangeSourceError("timeout");
                if (error instanceof VodRangeSourceError || error instanceof VodRangeSourceAbortedError) throw error;
                // Browser network errors expose no safe response details.
                // Try the header-only GET before reporting missing metadata.
              }
            }
            if (total === undefined) throw new VodRangeSourceError("metadata");
          }
          if (start >= total) throw new VodRangeSourceError("range");
          parsed = { start, end: Math.min(requestedEnd, total) - 1, total };
          const partialLength = response.headers.get("content-length");
          const length = partialLength !== null && /^\d+$/.test(partialLength) ? Number(partialLength) : NaN;
          // A capped read-ahead response reports its own shorter length.
          if (Number.isSafeInteger(length) && length > 0 && length < parsed.end - start + 1
            && start + length >= Math.min(requiredEnd, total)) parsed = { start, end: start + length - 1, total };
          if (partialLength !== null && length !== parsed.end - start + 1) {
            throw new VodRangeSourceError("range");
          }
        } catch (error) {
          await cancelBody(response);
          throw error;
        }
      }
      if (!parsed || parsed.start !== start || parsed.end > requestedEnd - 1
        || (parsed.end < requiredEnd - 1 && parsed.end + 1 !== parsed.total)) {
        await cancelBody(response);
        throw new VodRangeSourceError("range");
      }
      const expectedLength = parsed.end - parsed.start + 1;
      if (expectedLength > this.maxRequestBytes) {
        await cancelBody(response);
        throw new VodRangeSourceError("size");
      }
      const bytes = await Promise.race([readBoundedBody(response, expectedLength), cancelled]);
      this.assertUsable();
      this.downloadedBytes += bytes.byteLength;
      return { start: parsed.start, bytes, total: parsed.total };
    } catch (error) {
      if (error instanceof VodRangeSourceError || error instanceof VodRangeSourceAbortedError) throw error;
      if (this.disposed) throw new VodRangeSourceError("disposed");
      if (this.options.signal?.aborted) throw new VodRangeSourceAbortedError();
      throw new VodRangeSourceError("request");
    } finally {
      this.removeExternalAbort();
      clearTimeout(timeout);
      this.removeExternalAbort = () => {};
      this.cancelActive = undefined;
      this.activeController = undefined;
    }
  }
}

function parseContentRange(value: string | null): { start: number; end: number; total: number } | undefined {
  const match = value?.trim().match(/^bytes (\d+)-(\d+)\/(\d+)$/i);
  if (!match) return undefined;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (![start, end, total].every(Number.isSafeInteger) || start < 0 || end < start || total <= end) return undefined;
  return { start, end, total };
}

async function readBoundedBody(response: Response, expectedLength: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) throw new VodRangeSourceError("range");
  const chunks: Uint8Array[] = [];
  let received = 0;
  let completed = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) { completed = true; break; }
      if (!value) continue;
      received += value.byteLength;
      // `expectedLength` was already checked against this source's request limit.
      if (received > expectedLength) throw new VodRangeSourceError("range");
      chunks.push(value);
    }
    // A body that ends early is a dropped connection, which a retry can recover.
    if (received !== expectedLength) throw new VodRangeSourceError("request");
    const bytes = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes;
  } finally {
    if (!completed) {
      try { await reader.cancel(); } catch { /* preserve the original safe error */ }
    }
    reader.releaseLock();
  }
}

async function cancelBody(response: Response): Promise<void> {
  try { await response.body?.cancel(); } catch { /* response is rejected regardless */ }
}
