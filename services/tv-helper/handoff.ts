/**
 * Helper side of the settings handoff (protocol in src/core/settings-handoff.ts).
 *
 * While the viewer has a handoff open, a second, LAN-facing listener answers
 * the TV on port 8797. It never returns settings in the clear: a TV gets them
 * only sealed to the one-time key it offered, and only after the viewer
 * approved that TV's code in the helper's own page. The settings are held in
 * memory only, and are dropped when a TV confirms them, the viewer stops, or
 * the session expires. Nothing is written to disk or logged.
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { parseSettingsFile, SETTINGS_FILE_FIELD_LABELS, type SettingsFileField, type SettingsFileValues } from "../../src/application/settings-file.ts";
import {
  createHandoffKeyPair,
  createHandoffNonce,
  HANDOFF_PATH,
  HANDOFF_PORT,
  HANDOFF_PROTOCOL,
  handoffCode,
  handoffCommitment,
  handoffNonceFrom,
  openSettings,
  publicKeyFrom,
  sealSettings,
  toBase64,
  type HandoffKeyPair,
} from "../../src/core/settings-handoff.ts";

export const SESSION_LIFETIME_MS = 10 * 60_000;
/** Offers not yet declined, from one address and in all; declined offers free their place. */
const MAX_OPEN_OFFERS_PER_ADDRESS = 2;
const MAX_OPEN_OFFERS = 6;
const MAX_OFFERS_PER_SESSION = 40;
/** An offer whose TV has not sent its nonce by then is dropped. */
const PENDING_OFFER_MS = 30_000;
/**
 * A TV showing its code asks about its offer every second. One that has not
 * asked for this long has gone (closed, lost the network, gave up), so its
 * offer stops taking up a place.
 */
const SILENT_OFFER_MS = 30_000;
const MAX_BODY_BYTES = 2048;
const FIELDS = Object.keys(SETTINGS_FILE_FIELD_LABELS) as SettingsFileField[];
/** What `hello` calls the helper on the network: fixed, so the computer's name is not published. */
const HELPER_NAME = "Substream TV helper";

/**
 * `refused`: the TV reported that the viewer declined there, or that nothing could be saved.
 * `gone`: the TV stopped asking about its offer before the viewer chose Send.
 */
export type OfferStatus = "waiting" | "approved" | "declined" | "refused" | "saved" | "gone";
export type HandoffOffer = { id: string; code: string; address: string; status: OfferStatus };
type OfferRecord = {
  id: string;
  address: string;
  tvKey: Uint8Array;
  helperNonce: Uint8Array;
  createdAt: number;
  /** When the TV last sent its nonce or asked about this offer. */
  lastSeen: number;
  /** Set once the TV has sent its nonce; until then the offer has no code and is not shown. */
  code?: string;
  status: OfferStatus | "pending";
};
export type HandoffView = {
  active: boolean;
  fields: SettingsFileField[];
  expiresAt?: number;
  offers: Array<Omit<HandoffOffer, never>>;
  /** The last completed transfer, kept after the settings are dropped. */
  completed?: { address: string; saved: SettingsFileField[]; invalid: SettingsFileField[] };
  listenError?: "port-in-use" | "listen-failed";
  /** The last handoff ran out of time with the settings unsent; cleared by the next start or stop. */
  expired?: true;
};

export class HandoffError extends Error {
  readonly code: "no-settings" | "invalid-settings" | "unknown-offer" | "not-waiting" | "already-approved";
  readonly invalid: SettingsFileField[];
  constructor(code: HandoffError["code"], invalid: SettingsFileField[] = []) {
    super(code);
    this.code = code;
    this.invalid = invalid;
  }
}

/** Keeps only recognised, valid settings, with the same rules as typed entry on the TV. */
export function validateSettings(input: unknown): { values: SettingsFileValues; invalid: SettingsFileField[] } {
  const record = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const fields: Record<string, string> = {};
  for (const field of FIELDS) {
    const value = record[field];
    if (typeof value === "string" && value.trim()) fields[field] = value.trim();
  }
  const parsed = parseSettingsFile(JSON.stringify(fields));
  if (parsed.status !== "ok") return { values: {}, invalid: [] };
  return { values: parsed.values, invalid: parsed.invalid };
}

type Session = { keys: HandoffKeyPair; values: SettingsFileValues; expiresAt: number; offers: Map<string, OfferRecord>; created: number };

export class HandoffService {
  private session: Session | undefined;
  private completed: HandoffView["completed"];
  private server: Server | undefined;
  private listenError: HandoffView["listenError"];
  private expired = false;
  private readonly now: () => number;
  private readonly port: number;
  private readonly host: string;
  private expiry: NodeJS.Timeout | undefined;

  constructor(options: { now?: () => number; port?: number; host?: string } = {}) {
    this.now = options.now ?? (() => Date.now());
    this.port = options.port ?? HANDOFF_PORT;
    this.host = options.host ?? "0.0.0.0";
  }

  view(): HandoffView {
    this.expireIfDue();
    this.dropSilentOffers();
    const session = this.session;
    return {
      active: Boolean(session),
      fields: session ? FIELDS.filter((field) => session.values[field]) : [],
      ...(session ? { expiresAt: session.expiresAt } : {}),
      offers: session ? [...session.offers.values()].flatMap((offer) =>
        offer.code && offer.status !== "pending" ? [{ id: offer.id, code: offer.code, address: offer.address, status: offer.status }] : []) : [],
      ...(this.completed ? { completed: this.completed } : {}),
      ...(this.listenError ? { listenError: this.listenError } : {}),
      ...(this.expired && !session ? { expired: true as const } : {}),
    };
  }

  /** Opens a handoff with these settings and starts answering TVs. */
  async start(settings: unknown): Promise<{ invalid: SettingsFileField[] }> {
    const { values, invalid } = validateSettings(settings);
    if (invalid.length) throw new HandoffError("invalid-settings", invalid);
    if (!FIELDS.some((field) => values[field])) throw new HandoffError("no-settings");
    this.stop();
    this.completed = undefined;
    this.session = { keys: createHandoffKeyPair(), values, expiresAt: this.now() + SESSION_LIFETIME_MS, offers: new Map(), created: 0 };
    this.expiry = setTimeout(() => this.expireIfDue(), SESSION_LIFETIME_MS + 100);
    this.expiry.unref();
    await this.listen();
    return { invalid };
  }

  /** The port TVs connect to while a handoff is open. */
  listeningPort(): number | undefined {
    const address = this.server?.address();
    return address && typeof address === "object" ? address.port : undefined;
  }

  /** Drops the settings and stops answering TVs. */
  stop() {
    this.expired = false;
    this.session = undefined;
    if (this.expiry) clearTimeout(this.expiry);
    this.expiry = undefined;
    this.listenError = undefined;
    const server = this.server;
    this.server = undefined;
    server?.close();
    server?.closeAllConnections();
  }

  /** Sends the settings to one TV: only one offer per handoff is ever approved. */
  approve(id: unknown) {
    const offer = this.offer(id);
    if (offer.status !== "waiting") throw new HandoffError("not-waiting");
    const offers = [...this.session?.offers.values() ?? []];
    if (offers.some((other) => other.status === "approved" || other.status === "saved")) throw new HandoffError("already-approved");
    offer.status = "approved";
    for (const other of offers) if (other !== offer && (other.status === "waiting" || other.status === "pending")) other.status = "declined";
  }

  decline(id: unknown) {
    const offer = this.offer(id);
    if (offer.status !== "waiting" && offer.status !== "approved") throw new HandoffError("not-waiting");
    offer.status = "declined";
  }

  private offer(id: unknown) {
    this.expireIfDue();
    const offer = typeof id === "string" ? this.session?.offers.get(id) : undefined;
    if (!offer || !offer.code) throw new HandoffError("unknown-offer");
    return offer;
  }

  private expireIfDue() {
    if (this.session && this.now() >= this.session.expiresAt) {
      this.stop();
      this.expired = true;
    }
  }

  /** Frees the places of offers whose TV never sent its nonce or stopped asking. */
  private dropSilentOffers() {
    const now = this.now();
    for (const offer of this.session?.offers.values() ?? []) {
      if (offer.status === "pending" && now - offer.createdAt > PENDING_OFFER_MS) offer.status = "declined";
      else if (offer.status === "waiting" && now - offer.lastSeen > SILENT_OFFER_MS) offer.status = "gone";
    }
  }

  private listen(): Promise<void> {
    if (this.server) return Promise.resolve();
    const server = createServer((request, response) => {
      this.handle(request, response).catch(() => reply(response, 500, { error: "unexpected-error" }));
    });
    this.server = server;
    return new Promise((resolve) => {
      server.once("error", (error: NodeJS.ErrnoException) => {
        this.listenError = error.code === "EADDRINUSE" ? "port-in-use" : "listen-failed";
        if (this.server === server) this.server = undefined;
        resolve();
      });
      server.listen(this.port, this.host, () => resolve());
    });
  }

  private async handle(request: IncomingMessage, response: ServerResponse) {
    this.expireIfDue();
    const url = new URL(request.url ?? "/", "http://handoff.invalid");
    // Web pages always send an http(s) Origin; the TV app's packaged page does not.
    // Refusing those keeps websites in the viewer's browsers out of the handoff.
    const origin = request.headers.origin;
    if (typeof origin === "string" && /^https?:/i.test(origin)) return reply(response, 403, { error: "origin-not-allowed" });
    if (request.method === "OPTIONS") return reply(response, 204);
    const session = this.session;
    if (!session || !url.pathname.startsWith(`${HANDOFF_PATH}/`)) return reply(response, 404, { error: "not-found" });
    const path = url.pathname.slice(HANDOFF_PATH.length);

    if (request.method === "GET" && path === "/hello") {
      return reply(response, 200, { protocol: HANDOFF_PROTOCOL, publicKey: toBase64(session.keys.publicKey), name: HELPER_NAME });
    }
    if (request.method === "POST" && path === "/offers") {
      const tvKey = publicKeyFrom((await readJson(request))?.publicKey);
      if (!tvKey) return reply(response, 400, { error: "invalid-offer" });
      const address = remoteAddress(request);
      const now = this.now();
      this.dropSilentOffers();
      const offers = [...session.offers.values()];
      // Once the viewer has sent the settings to one TV, no other may join.
      if (offers.some((offer) => offer.status === "approved")) return reply(response, 409, { error: "busy" });
      const open = offers.filter((offer) => offer.status === "pending" || offer.status === "waiting");
      if (open.length >= MAX_OPEN_OFFERS || open.filter((offer) => offer.address === address).length >= MAX_OPEN_OFFERS_PER_ADDRESS || session.created >= MAX_OFFERS_PER_SESSION) {
        return reply(response, 429, { error: "too-many-offers" });
      }
      const id = randomBytes(8).toString("hex");
      const helperNonce = createHandoffNonce();
      session.created += 1;
      session.offers.set(id, { id, address, tvKey, helperNonce, createdAt: now, lastSeen: now, status: "pending" });
      // Commit to our nonce now; reveal it only after the TV has sent its own.
      return reply(response, 201, { id, commitment: toBase64(handoffCommitment(session.keys.publicKey, tvKey, helperNonce)) });
    }
    const match = /^\/offers\/([a-f0-9]{16})(\/nonce|\/done)?$/.exec(path);
    const offer = match ? session.offers.get(match[1] as string) : undefined;
    if (!match || !offer) return reply(response, 404, { error: "not-found" });
    const action = match[2];
    if (request.method === "POST" && action === "/nonce") {
      const tvNonce = handoffNonceFrom((await readJson(request))?.nonce);
      if (!tvNonce) return reply(response, 400, { error: "invalid-nonce" });
      if (offer.status !== "pending") return reply(response, 409, { error: "nonce-already-sent" });
      offer.code = handoffCode(session.keys.publicKey, offer.tvKey, tvNonce, offer.helperNonce);
      offer.status = "waiting";
      offer.lastSeen = this.now();
      return reply(response, 200, { nonce: toBase64(offer.helperNonce) });
    }
    if (request.method === "GET" && !action) {
      offer.lastSeen = this.now();
      if (offer.status === "pending" || offer.status === "waiting") return reply(response, 200, { status: "waiting" });
      if (offer.status !== "approved") return reply(response, 200, { status: "declined" });
      // Approved (or a repeat poll after a lost reply): seal again for the same key.
      return reply(response, 200, { status: "sealed", sealed: sealSettings(JSON.stringify(session.values), offer.tvKey, session.keys) });
    }
    if (request.method === "POST" && action === "/done") {
      // The receipt is sealed by the TV's one-time key, so nobody else can report for it.
      const opened = openSettings((await readJson(request))?.sealed, offer.tvKey, session.keys);
      let receipt: Record<string, unknown> | undefined;
      try {
        const value: unknown = opened === undefined ? undefined : JSON.parse(opened);
        receipt = value && typeof value === "object" ? value as Record<string, unknown> : undefined;
      } catch {
        receipt = undefined;
      }
      if (!receipt) return reply(response, 400, { error: "invalid-receipt" });
      if (offer.status !== "pending" && offer.status !== "waiting" && offer.status !== "approved") return reply(response, 409, { error: "not-waiting" });
      const names = (value: unknown) => Array.isArray(value) ? FIELDS.filter((field) => value.includes(field)) : [];
      const saved = names(receipt.saved);
      if (offer.status !== "approved" || !saved.length) {
        // Declined or nothing saved on the TV: the handoff stays open for another try.
        offer.status = "refused";
        return reply(response, 204);
      }
      offer.status = "saved";
      this.completed = { address: offer.address, saved, invalid: names(receipt.invalid) };
      // The TV has the settings: drop them now, and stop listening once the reply is out.
      this.session = undefined;
      response.once("finish", () => { if (!this.session) this.stop(); });
      reply(response, 204);
      return;
    }
    return reply(response, 405, { error: "method-not-allowed" });
  }
}

function remoteAddress(request: IncomingMessage): string {
  return (request.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
}

function reply(response: ServerResponse, status: number, body?: unknown) {
  response.writeHead(status, {
    // The TV app's packaged origin is opaque; any origin may ask, but a TV
    // only receives sealed settings after the viewer approves its code.
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "600",
    "Cache-Control": "no-store",
    ...(body === undefined ? {} : { "Content-Type": "application/json; charset=utf-8" }),
  });
  response.end(body === undefined ? undefined : JSON.stringify(body));
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk as Buffer);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}
