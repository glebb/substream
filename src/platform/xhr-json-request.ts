/**
 * A JSON request with a hard timeout, for the settings handoff on TVs.
 * XMLHttpRequest is used because the Tizen 3 browser has no AbortController,
 * and a fetch to an address with no device behind it would otherwise wait for
 * the system's connection timeout.
 */
export function xhrJsonRequest(
  url: string,
  init: { method: "GET" | "POST"; body?: string; timeoutMs: number },
  createRequest: () => XMLHttpRequest = () => new XMLHttpRequest(),
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const request = createRequest();
    request.open(init.method, url, true);
    request.timeout = init.timeoutMs;
    request.withCredentials = false;
    if (init.body !== undefined) request.setRequestHeader("Content-Type", "application/json");
    request.onload = () => {
      let body: unknown;
      try {
        body = request.responseText ? JSON.parse(request.responseText) : undefined;
      } catch {
        body = undefined;
      }
      resolve({ status: request.status, body });
    };
    request.onerror = () => reject(new Error("network"));
    request.ontimeout = () => reject(new Error("timeout"));
    request.send(init.body ?? null);
  });
}
