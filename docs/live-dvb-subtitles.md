# Embedded live subtitles

LG webOS reuses the HTML-video implementation and can reach its hls.js/worker subtitle paths when their runtime checks permit them. Live picture and sound acceptance does not validate LG DVB captions, language selection or timing. The Samsung standalone TS/AVPlay feed and subtitle-relay path are not enabled on LG. See [LG capability limits](../webos/README.md) and [verification](verification.md#lg-webos-physical-tv-check).

Embedded subtitles are optional to live playback. The app supports browser-side DVB bitmap decoding from HLS fragments and uses native AVPlay text tracks on Tizen when the device exposes them. A separate live subtitle relay is available for configured channels, including stream-based routing for Finnish channels in configured Tizen builds. Setup and relay behavior are described in the [live subtitle relay guide](live-subtitle-relay.md); validation steps are in the [verification guide](verification.md).

## Current behavior

In browsers using hls.js, MPEG-TS fragments are scanned in a worker. DVB subtitle PES is decoded to bounded RGBA frames and drawn in an overlay. A DVB track becomes selectable only after packets are observed on the advertised PID; a PMT descriptor without subtitle packets is not a usable track. When hls.js is unavailable but native HLS playback exists, video may still play, though fragment-based DVB discovery is unavailable.

Tizen uses AVPlay tracks when available. Finnish channels on the HLS source first start in the in-app player described below; when that cannot start, a configured relay and then direct AVPlay take over. The retired continuous TV-side TS scanner remains disabled. The optional live subtitle relay provides an alternate single-upstream route for configured channels; it keeps video and subtitle timing on the same relayed stream and displays decoded images above AVPlay. Both direct embedded-track selection and the relay prefer Finnish and then English when available. Availability depends on provider packets and device support.

Browser subtitle processing is isolated from video playback. Worker startup, parsing, rendering, or acknowledgement failures release subtitle resources while video continues. Browser HLS disables WebVTT, IMSC1, and CEA-708 hls.js decoders because they made an affected provider stream unresponsive. Native browser `TextTrack` support is not assumed for DVB bitmap subtitles.

## Dynamic Finnish subtitle discovery on one upstream

With relay enabled, Finnish live channels (`FI:`, `FIN:` or `FINLAND:` prefixes) select the stable server-owned relay channel ID regardless of `Multi-Sub` naming. Explicit device mappings take precedence. The relay scans the same upstream used for video and exposes usable DVB tracks only after observing subtitle packets. Finnish and then English are preferred when available. The route records `server-dvb-discovery` evidence; eligibility is not a claim that a programme has captions.

There is no device-side provider-media preflight. A preliminary HLS sample followed by a separate relay TS connection can compete for a one-connection provider account even after the sample request closes. Finnish channels retain relay video when no usable subtitle packets are found, avoiding another provider handover merely to choose a route. If relay setup fails, existing exclusive cleanup and direct fallback still apply. Stored relay opt-out retains direct playback and native AVPlay subtitle support. Other-country legacy marked-channel routing is unchanged.

Refresh the private relay allowlist to include all Finnish IDs, including unmarked feeds, before deploying this client. Allowlisting does not ingest a channel or declare subtitle support. Relay session creation contains only the stable channel ID and service-specific authentication; provider URLs and credentials come exclusively from the relay's independently provisioned server configuration. Public bundles contain no personal relay credentials. Physical-TV caption rendering and timing still require observation.

## In-app player on Tizen

AVPlay shows neither DVB bitmap subtitles nor its stream bytes, and the provider allows one connection. For channels named as Finnish (`FI:`, `FIN:`, `FINLAND:`) on the HLS source, a Samsung TV therefore plays the stream in the page instead of AVPlay: hls.js downloads the one stream into Media Source Extensions, and the same segments are scanned for DVB subtitles. The TV sends its requests straight to the provider, as AVPlay does; no other service is involved.

- hls.js demuxes in its own worker script (`hls.worker.js`), because the Tizen bundle has no module workers. Each segment is copied for the subtitle scanner before hls.js hands the bytes to that worker.
- Chromium 47 has neither module workers nor WebAssembly, so the subtitle scanner and the JavaScript decoder in `src/core/subtitles/dvb-decoder.ts` run on the page, one 512 KiB window per task. Tizen 5 and later use the same path.
- If the in-app player reports an error or shows no picture within 8 seconds before it has ever played, it is released first and the usual relay-or-AVPlay start follows. An error after it has played is shown as a playback error with Retry. **Try direct TS source** skips the in-app player.
- The status line reads `HLS · In-app subtitles` while it is active.

Observed on a UE75MU8005 (Tizen 3, Chromium 47) with a generated 720p H.264/AAC live stream carrying generated DVB subtitles: steady playback with a 14–17 second buffer, the Finnish track selected automatically, and each subtitle drawn in its region for its own display time. The provider's channels, MP2 audio, 1080p and long sessions have not been tested on a TV, and neither has the picture itself been watched by a person in that test; see the [verification guide](verification.md).

## Why continuous TV-side scanning stays disabled

The historical Tizen 3 investigation established that AVPlay does not expose its MPEG-TS bytes to JavaScript and did not expose DVB PIDs as native `TEXT` tracks on the tested TV. A second direct-TS request was therefore needed for JavaScript decoding alongside AVPlay's HLS request. On that Chromium 47 device, the progressive XHR retained response text, and starting, ending, or reconnecting the side request interfered with video playback. The sustained test stopped playback after roughly 35 seconds and showed a large subtitle-to-playhead offset. Caption display proved that scanning and decoding could work, but not that this two-source design was safe or synchronized.

The relay route was chosen to avoid the second high-bitrate TV request: one server-side upstream connection supplies both AVPlay media and subtitle extraction. This is a separate optional service with its own availability, network, and upstream limits. Do not re-enable the retired scanner as a fallback. The in-app player avoids the second request differently: the page owns the only stream.

## Browser resource limits

| Boundary | Limit or behavior |
| --- | --- |
| Source fragments | One active MPEG-TS fragment and two pending fragments, up to 20 MiB each; the oldest pending fragment is replaced when full |
| Worker transfer | Packet-aligned windows up to 512 KiB, advanced after acknowledgement |
| Worker backpressure | At most two unacknowledged fragment messages |
| Watchdog | Eight seconds without completing worker work disposes subtitle resources |
| PES reconstruction | 128 KiB maximum; malformed or unrelated private PES is rejected |
| Decoder | At most 256 retained cues; bitmap rendering at most once per 200 ms |
| Canvas frame | At most 4 MiB RGBA with dimensions and bounds checked before painting |

Only validated, capped RGBA data crosses from the worker to the UI. The worker owns TS scanning and the `libbitsub` WebAssembly parser. HLS listeners, worker, overlay, and retained fragments are released on channel change or player teardown. Cue timestamps use the first video PES timestamp in the fragment when available, preserving the cue's relative position within that fragment.

## Verification and observations

Synthetic tests cover descriptor discovery, packet activity, selected-page PES filtering, bounded fragment capture, oversized fragments, worker backpressure, invalid frame rejection, cleanup, and playback-failure isolation. Run `npm run check`; run the browser and Tizen builds before packaging. These checks do not replace sustained browser or physical-TV playback.

Historical provider observations are time-limited and are not guarantees about current feeds. Local Chrome checks displayed Finnish DVB captions on TV5 FHD. Sampled Yle TV1, TV2, and Teema Fem variants lacked active packets or decoded bitmaps. The V Film Premiere FHD Multi-Sub feed produced HLS fragments around 12.8 MB; this prompted raising the old 10 MiB fragment limit to 20 MiB. Development diagnostics report numeric sizes and backlog information only.

When captions are missing, distinguish an advertised PID from observed packet activity and decoder output. If the provider feed has no usable subtitle packets, the app cannot reconstruct captions from another broadcast. Keep media URLs, credentials, transport payloads, and caption text out of diagnostics.
