/**
 * TV side of the settings handoff (see src/core/settings-handoff.ts).
 *
 * Finds the viewer's TV helper on this network, shows the code to compare,
 * waits for the viewer to press Send on the computer, then opens the sealed
 * settings and saves them through the same device-owned writers as typed
 * entry and the USB import. Settings go nowhere else: the only requests are
 * to the helper the viewer confirmed, and the only thing reported back is
 * which settings were saved, by name.
 */
import type { SettingsHandoffPort } from "../contracts/runtime.ts";
import {
  commitmentMatches,
  createHandoffKeyPair,
  createHandoffNonce,
  fromBase64,
  HANDOFF_PATH,
  HANDOFF_PORT,
  handoffCode,
  handoffNonceFrom,
  handoffScanAddresses,
  openSettings,
  parseHello,
  parseOfferStatus,
  publicKeyFrom,
  sealSettings,
  toBase64,
  type HandoffKeyPair,
} from "../core/settings-handoff.ts";
import { parseSettingsFile, saveSettingsValues, SETTINGS_FILE_FIELD_LABELS, type SettingsFileField, type SettingsFileStore } from "./settings-file.ts";

export type HandoffProgress =
  | { phase: "searching" }
  | { phase: "code"; code: string; helperName: string };

/** What the viewer is asked to confirm on the TV before anything is saved: names, never values. */
export type HandoffConfirmation = { code: string; helperName: string; fields: SettingsFileField[]; invalid: SettingsFileField[] };

export type HandoffOutcome =
  | { status: "saved"; saved: SettingsFileField[]; invalid: SettingsFileField[]; helperName: string }
  | {
    /**
     * `busy`: the helper is already sending to a TV or has too many attempts open.
     * `expired`: the helper stopped answering (stopped, closed or out of time).
     * `timed-out`: nobody chose Send on the computer while this TV waited.
     */
    status: "no-address" | "not-found" | "busy" | "declined" | "expired" | "timed-out" | "nothing-to-save" | "failed" | "cancelled";
  };

/** Lets the screen stop a running handoff; old TV browsers have no AbortController. */
export type HandoffCancel = { cancelled: boolean };

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const SCAN_TIMEOUT_MS = 1500;
const SCAN_CONCURRENCY = 24;
const REQUEST_TIMEOUT_MS = 5000;
const POLL_INTERVAL_MS = 1000;
const WAIT_LIMIT_MS = 5 * 60_000;

function baseUrl(address: string): string {
  return `http://${address}:${HANDOFF_PORT}${HANDOFF_PATH}`;
}

async function hello(port: SettingsHandoffPort, address: string, timeoutMs: number) {
  try {
    const response = await port.request(`${baseUrl(address)}/hello`, { method: "GET", timeoutMs });
    const parsed = response.status === 200 ? parseHello(response.body) : undefined;
    return parsed ? { address, hello: parsed } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The first helper that answers: at the address the viewer typed, or else
 * anywhere on this TV's /24 network. Only a helper with an open handoff
 * session answers.
 */
export async function findHelper(port: SettingsHandoffPort, cancel: HandoffCancel, typedAddress?: string) {
  if (typedAddress !== undefined) {
    return IPV4.test(typedAddress) ? hello(port, typedAddress, REQUEST_TIMEOUT_MS) : undefined;
  }
  const own = await port.localIpv4().catch(() => undefined);
  const addresses = own ? handoffScanAddresses(own) : [];
  if (!addresses.length) return "no-address" as const;
  let found: Awaited<ReturnType<typeof hello>>;
  let next = 0;
  const worker = async () => {
    while (!found && !cancel.cancelled && next < addresses.length) {
      const result = await hello(port, addresses[next++] as string, SCAN_TIMEOUT_MS);
      if (result && !found) found = result;
    }
  };
  await Promise.all(Array.from({ length: SCAN_CONCURRENCY }, worker));
  return found;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function receiveSettings(options: {
  port: SettingsHandoffPort;
  store: SettingsFileStore;
  cancel: HandoffCancel;
  onProgress: (progress: HandoffProgress) => void;
  /**
   * Asks the viewer on the TV to save what arrived. A device posing as the
   * helper could send settings without the viewer's approval on the computer;
   * the viewer declines here when the helper did not show this code.
   */
  confirm: (details: HandoffConfirmation) => Promise<boolean>;
  /** The helper's address as the viewer typed it, when the scan cannot run or found nothing. */
  address?: string;
  now?: () => number;
}): Promise<HandoffOutcome> {
  const { port, store, cancel, onProgress } = options;
  const now = options.now ?? (() => Date.now());
  onProgress({ phase: "searching" });
  const helper = await findHelper(port, cancel, options.address);
  if (cancel.cancelled) return { status: "cancelled" };
  if (helper === "no-address") return { status: "no-address" };
  if (!helper) return { status: "not-found" };
  const helperKey = publicKeyFrom(helper.hello.publicKey);
  if (!helperKey) return { status: "failed" };

  const keys = createHandoffKeyPair();
  const base = baseUrl(helper.address);
  let offerId: string | undefined;
  let code: string;
  // Tells the helper which settings were saved; an empty list also frees this TV's offer there.
  const report = async (saved: SettingsFileField[], invalid: SettingsFileField[]) => {
    if (offerId) await sendReceipt(port, `${base}/offers/${offerId}/done`, { saved, invalid }, helperKey, keys);
  };
  try {
    const offered = await port.request(`${base}/offers`, {
      method: "POST",
      body: JSON.stringify({ publicKey: toBase64(keys.publicKey) }),
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
    const offer = offered.body && typeof offered.body === "object" ? offered.body as Record<string, unknown> : {};
    const commitment = fromBase64(offer.commitment);
    if (offered.status === 409 || offered.status === 429) return { status: "busy" };
    if (offered.status !== 201 || typeof offer.id !== "string" || !/^[a-f0-9]{16}$/.test(offer.id) || !commitment) return { status: "failed" };
    offerId = offer.id;
    // Our nonce goes out only after the helper has committed to its own.
    const tvNonce = createHandoffNonce();
    const revealed = await port.request(`${base}/offers/${offerId}/nonce`, {
      method: "POST",
      body: JSON.stringify({ nonce: toBase64(tvNonce) }),
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
    const helperNonce = revealed.status === 200 && revealed.body && typeof revealed.body === "object"
      ? handoffNonceFrom((revealed.body as Record<string, unknown>).nonce)
      : undefined;
    if (!helperNonce || !commitmentMatches(commitment, helperKey, keys.publicKey, helperNonce)) {
      await report([], []);
      return { status: "failed" };
    }
    code = handoffCode(helperKey, keys.publicKey, tvNonce, helperNonce);
  } catch {
    // A lost reply: don't leave the offer holding a place on the helper.
    await report([], []);
    return { status: "failed" };
  }
  onProgress({ phase: "code", code, helperName: helper.hello.name });

  const started = now();
  let failures = 0;
  while (!cancel.cancelled) {
    if (now() - started > WAIT_LIMIT_MS) {
      await report([], []);
      return { status: "timed-out" };
    }
    await wait(POLL_INTERVAL_MS);
    if (cancel.cancelled) break;
    let state: ReturnType<typeof parseOfferStatus>;
    try {
      const response = await port.request(`${base}/offers/${offerId}`, { method: "GET", timeoutMs: REQUEST_TIMEOUT_MS });
      state = response.status === 200 ? parseOfferStatus(response.body) : response.status === 404 ? { status: "expired" } : undefined;
    } catch {
      state = undefined;
    }
    if (!state) {
      // A busy network can drop a poll; give up only after several in a row.
      // By then the helper has most likely been stopped or has run out of time.
      if (++failures >= 5) {
        await report([], []);
        return { status: "expired" };
      }
      continue;
    }
    failures = 0;
    if (state.status === "waiting") continue;
    if (state.status !== "sealed") return { status: state.status };
    const text = openSettings(state.sealed, helperKey, keys);
    if (text === undefined) {
      await report([], []);
      return { status: "failed" };
    }
    const parsed = parseSettingsFile(text);
    const fields = parsed.status === "ok" ? (Object.keys(SETTINGS_FILE_FIELD_LABELS) as SettingsFileField[]).filter((field) => parsed.values[field]) : [];
    if (parsed.status !== "ok" || !fields.length) {
      await report([], parsed.status === "ok" ? parsed.invalid : []);
      return { status: "nothing-to-save" };
    }
    const accepted = await options.confirm({ code, helperName: helper.hello.name, fields, invalid: parsed.invalid }).catch(() => false);
    if (!accepted || cancel.cancelled) {
      await report([], parsed.invalid);
      return { status: "cancelled" };
    }
    const saved = saveSettingsValues(parsed.values, store);
    await report(saved, parsed.invalid);
    return { status: "saved", saved, invalid: parsed.invalid, helperName: helper.hello.name };
  }
  // Tell the helper this TV stopped, so it does not keep the offer open.
  await report([], []);
  return { status: "cancelled" };
}

/**
 * Tells the helper which settings were saved, by name, sealed to the helper's
 * key so that nobody else on the network can report in this TV's place. An
 * empty list means the viewer declined or stopped on the TV.
 */
async function sendReceipt(port: SettingsHandoffPort, url: string, receipt: { saved: SettingsFileField[]; invalid: SettingsFileField[] }, helperKey: Uint8Array, keys: HandoffKeyPair) {
  try {
    await port.request(url, { method: "POST", body: JSON.stringify({ sealed: sealSettings(JSON.stringify(receipt), helperKey, keys) }), timeoutMs: REQUEST_TIMEOUT_MS });
  } catch { /* the outcome on the TV stands; the helper just won't show it */ }
}
