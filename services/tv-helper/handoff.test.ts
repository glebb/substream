import { afterEach, describe, expect, it } from "vitest";
import {
  commitmentMatches,
  createHandoffKeyPair,
  createHandoffNonce,
  fromBase64,
  HANDOFF_PATH,
  handoffCode,
  handoffNonceFrom,
  openSettings,
  publicKeyFrom,
  sealSettings,
  toBase64,
  type HandoffKeyPair,
} from "../../src/core/settings-handoff.ts";
import { HandoffError, HandoffService, SESSION_LIFETIME_MS, validateSettings } from "./handoff.ts";

const synthetic = {
  playlistUrl: "http://provider.example/get.php?username=synthetic-user&password=synthetic-pass",
  tmdbApiKey: "synthetic-tmdb-key",
};
const services: HandoffService[] = [];
afterEach(() => {
  for (const service of services.splice(0)) service.stop();
});

const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

async function open(now?: () => number) {
  const service = new HandoffService({ port: 0, host: "127.0.0.1", ...(now ? { now } : {}) });
  services.push(service);
  await service.start(synthetic);
  const base = `http://127.0.0.1:${service.listeningPort()}${HANDOFF_PATH}`;
  const hello = await (await fetch(`${base}/hello`)).json() as { publicKey: string; protocol: number; name: string };
  const helperKey = publicKeyFrom(hello.publicKey) as Uint8Array;
  return { service, base, hello, helperKey };
}

/** Plays a TV: offers a key, sends its nonce, checks the commitment, and works out the code. */
async function tvJoins(base: string, helperKey: Uint8Array) {
  const keys = createHandoffKeyPair();
  const offered = await post(`${base}/offers`, { publicKey: toBase64(keys.publicKey) });
  const { id, commitment } = await offered.json() as { id: string; commitment: string };
  const tvNonce = createHandoffNonce();
  const revealed = await (await post(`${base}/offers/${id}/nonce`, { nonce: toBase64(tvNonce) })).json() as { nonce: string };
  const helperNonce = handoffNonceFrom(revealed.nonce) as Uint8Array;
  expect(commitmentMatches(fromBase64(commitment) as Uint8Array, helperKey, keys.publicKey, helperNonce)).toBe(true);
  return { id, keys, offeredStatus: offered.status, code: handoffCode(helperKey, keys.publicKey, tvNonce, helperNonce) };
}

const receipt = (base: string, id: string, body: unknown, helperKey: Uint8Array, keys: HandoffKeyPair) =>
  post(`${base}/offers/${id}/done`, { sealed: sealSettings(JSON.stringify(body), helperKey, keys) });

describe("helper handoff session", () => {
  it("answers TVs only while open, and shows the same code as the TV once it has both nonces", async () => {
    const { service, base, hello, helperKey } = await open();
    expect(hello).toMatchObject({ protocol: 1, name: "Substream TV helper" });
    const keys = createHandoffKeyPair();
    const pending = await (await post(`${base}/offers`, { publicKey: toBase64(keys.publicKey) })).json() as { id: string };
    expect(service.view().offers).toEqual([]);
    expect((await post(`${base}/offers/${pending.id}/nonce`, { nonce: toBase64(createHandoffNonce()) })).status).toBe(200);
    expect((await post(`${base}/offers/${pending.id}/nonce`, { nonce: toBase64(createHandoffNonce()) })).status).toBe(409);
    service.decline(pending.id);
    const tv = await tvJoins(base, helperKey);
    expect(tv.offeredStatus).toBe(201);
    expect(service.view().offers).toContainEqual({ id: tv.id, code: tv.code, address: "127.0.0.1", status: "waiting" });
    expect(JSON.stringify(service.view())).not.toContain("synthetic");
    expect(service.view().fields).toEqual(["playlistUrl", "tmdbApiKey"]);
  });

  it("gives a TV nothing until the viewer approves its code, then only sealed settings for its key", async () => {
    const { service, base, helperKey } = await open();
    const tv = await tvJoins(base, helperKey);
    expect(await (await fetch(`${base}/offers/${tv.id}`)).json()).toEqual({ status: "waiting" });
    service.approve(tv.id);
    const sealedText = await (await fetch(`${base}/offers/${tv.id}`)).text();
    expect(sealedText).not.toContain("synthetic");
    const sealed = JSON.parse(sealedText) as { status: string; sealed: unknown };
    expect(sealed.status).toBe("sealed");
    expect(JSON.parse(openSettings(sealed.sealed, helperKey, tv.keys) as string)).toEqual(synthetic);
    expect(openSettings(sealed.sealed, helperKey, createHandoffKeyPair())).toBeUndefined();
  });

  it("drops the settings and stops listening once the TV's sealed receipt arrives", async () => {
    const { service, base, helperKey } = await open();
    const tv = await tvJoins(base, helperKey);
    service.approve(tv.id);
    await fetch(`${base}/offers/${tv.id}`);
    expect((await receipt(base, tv.id, { saved: ["playlistUrl", "tmdbApiKey", "made-up"], invalid: [] }, helperKey, tv.keys)).status).toBe(204);
    expect(service.view()).toEqual({ active: false, fields: [], offers: [], completed: { address: "127.0.0.1", saved: ["playlistUrl", "tmdbApiKey"], invalid: [] } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(service.listeningPort()).toBeUndefined();
  });

  it("ignores a receipt not sealed by that TV, and keeps the handoff open when the TV declines", async () => {
    const { service, base, helperKey } = await open();
    const tv = await tvJoins(base, helperKey);
    service.approve(tv.id);
    expect((await post(`${base}/offers/${tv.id}/done`, { saved: ["playlistUrl"], invalid: [] })).status).toBe(400);
    expect((await receipt(base, tv.id, { saved: ["playlistUrl"], invalid: [] }, helperKey, createHandoffKeyPair())).status).toBe(400);
    expect(service.view().active).toBe(true);
    expect((await receipt(base, tv.id, { saved: [], invalid: [] }, helperKey, tv.keys)).status).toBe(204);
    expect(service.view()).toMatchObject({ active: true, offers: [{ id: tv.id, status: "refused" }] });
    expect(await (await fetch(`${base}/offers/${tv.id}`)).json()).toEqual({ status: "declined" });
    // The viewer can now send to a TV again.
    const again = await tvJoins(base, helperKey);
    service.approve(again.id);
  });

  it("approves only one TV per handoff and refuses new offers after an approval", async () => {
    const { service, base, helperKey } = await open();
    const first = await tvJoins(base, helperKey);
    const second = await tvJoins(base, helperKey);
    service.approve(first.id);
    expect(await (await fetch(`${base}/offers/${second.id}`)).json()).toEqual({ status: "declined" });
    expect(() => service.approve(second.id)).toThrow(HandoffError);
    expect((await post(`${base}/offers`, { publicKey: toBase64(createHandoffKeyPair().publicKey) })).status).toBe(409);
    expect(() => service.decline("0000000000000000")).toThrow(HandoffError);
  });

  it("limits open offers per address, frees declined ones, and refuses malformed offers", async () => {
    const { service, base, helperKey } = await open();
    expect((await post(`${base}/offers`, { publicKey: "short" })).status).toBe(400);
    const first = await tvJoins(base, helperKey);
    await tvJoins(base, helperKey);
    expect((await post(`${base}/offers`, { publicKey: toBase64(createHandoffKeyPair().publicKey) })).status).toBe(429);
    service.decline(first.id);
    expect((await post(`${base}/offers`, { publicKey: toBase64(createHandoffKeyPair().publicKey) })).status).toBe(201);
    expect((await fetch(`${base}/elsewhere`)).status).toBe(404);
  });

  it("refuses requests from web pages", async () => {
    const { base } = await open();
    expect((await post(`${base}/offers`, { publicKey: toBase64(createHandoffKeyPair().publicKey) }, { Origin: "https://attacker.example" })).status).toBe(403);
    expect((await fetch(`${base}/hello`, { headers: { Origin: "http://192.0.2.9" } })).status).toBe(403);
    expect((await fetch(`${base}/hello`, { headers: { Origin: "file://" } })).status).toBe(200);
  });

  it("expires with its settings after the session lifetime", async () => {
    let time = 1_000;
    const { service, base } = await open(() => time);
    time += SESSION_LIFETIME_MS;
    expect(service.view().active).toBe(false);
    await expect(fetch(`${base}/hello`)).rejects.toThrow();
    // The page can say why the handoff ended, until the viewer starts or stops one.
    expect(service.view().expired).toBe(true);
    await service.start(synthetic);
    expect(service.view().expired).toBeUndefined();
  });

  it("frees the place of a TV that stopped asking about its offer, so later attempts are not refused", async () => {
    let time = 1_000;
    const { service, base, helperKey } = await open(() => time);
    const first = await tvJoins(base, helperKey);
    const second = await tvJoins(base, helperKey);
    // Both places for this address are taken while the TVs still ask.
    time += 20_000;
    expect((await fetch(`${base}/offers/${second.id}`)).status).toBe(200);
    expect((await post(`${base}/offers`, { publicKey: toBase64(createHandoffKeyPair().publicKey) })).status).toBe(429);
    // The first TV has now been silent for over half a minute; the second asked recently.
    time += 15_000;
    const statuses = Object.fromEntries(service.view().offers.map((offer) => [offer.id, offer.status]));
    expect(statuses).toEqual({ [first.id]: "gone", [second.id]: "waiting" });
    expect((await (await fetch(`${base}/offers/${first.id}`)).json() as { status: string }).status).toBe("declined");
    expect(() => service.approve(first.id)).toThrow(HandoffError);
    expect((await tvJoins(base, helperKey)).offeredStatus).toBe(201);
  });

  it("lets the viewer take back an approval when the TV vanished, so another attempt can join", async () => {
    const { service, base, helperKey } = await open();
    const lost = await tvJoins(base, helperKey);
    service.approve(lost.id);
    expect((await post(`${base}/offers`, { publicKey: toBase64(createHandoffKeyPair().publicKey) })).status).toBe(409);
    service.decline(lost.id);
    expect((await (await fetch(`${base}/offers/${lost.id}`)).json() as { status: string }).status).toBe("declined");
    expect((await tvJoins(base, helperKey)).offeredStatus).toBe(201);
  });
});

describe("validating settings to send", () => {
  it("keeps recognised valid values and names invalid ones", () => {
    expect(validateSettings({ ...synthetic, other: "ignored", openSubtitlesApiKey: "  " })).toEqual({ values: synthetic, invalid: [] });
    expect(validateSettings({ playlistUrl: "ftp://nope" })).toEqual({ values: {}, invalid: ["playlistUrl"] });
    expect(validateSettings("text")).toEqual({ values: {}, invalid: [] });
  });

  it("refuses to start with invalid or no settings", async () => {
    const service = new HandoffService({ port: 0, host: "127.0.0.1" });
    services.push(service);
    await expect(service.start({ playlistUrl: "ftp://nope" })).rejects.toMatchObject({ code: "invalid-settings", invalid: ["playlistUrl"] });
    await expect(service.start({})).rejects.toMatchObject({ code: "no-settings" });
    expect(service.listeningPort()).toBeUndefined();
  });
});
