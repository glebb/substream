import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import legacy from "@vitejs/plugin-legacy";
import { ensurePersonalRelayEnvironment } from "./scripts/live-relay-personal-config.ts";
import { createWebosPackageDefaults } from "./scripts/webos-config.mjs";
import { emulateChromium47Css } from "./scripts/chromium47-css.ts";

export default defineConfig(({ mode, command }) => {
  const isWebosBuild = process.env.WEBOS_BUILD === "1";
  const isAndroidBuild = process.env.ANDROID_BUILD === "1";
  const isWebosPersonalBuild = isWebosBuild && process.env.PERSONAL_BUILD === "1";
  const env = isWebosPersonalBuild ? loadEnv(mode, process.cwd(), "") : isWebosBuild ? {} : loadEnv(mode, process.cwd(), "");
  const apiKey = env.OPENSUBTITLES_API_KEY;
  const tmdbApiReadAccessToken = env.TMDB_API_READ_ACCESS_TOKEN;
  const tmdbApiKey = env.TMDB_API_KEY;
  const companionServerUrl = env.COMPANION_SERVER_URL;
  const isPersonalBuild = process.env.PERSONAL_BUILD === "1";
  // Only Tizen artifacts get the private relay defaults. Browser builds never
  // load or embed the relay-specific env file.
  const isTizenBuild = process.env.TIZEN_BUILD === "1"
    || process.argv.some((arg, index, args) => arg === "tizen/dist" && args[index - 1] === "--outDir");
  const relayEnv = isPersonalBuild && isTizenBuild && process.env.PUBLIC_BUILD !== "1" ? ensurePersonalRelayEnvironment(process.cwd()) : {};
  // A public build is a static browser-only artifact. It deliberately ignores
  // all .env defaults, including the LAN-only companion URL. This keeps
  // provider credentials and companion routing out of deployment artifacts.
  const isPublicBuild = process.env.PUBLIC_BUILD === "1";
  const useLocalProviderProxy = process.env.CHROMIUM47_PREVIEW === "1";
  // Development-only: serve the stylesheet as Chromium 47 would parse it, so
  // a modern browser shows the Tizen 3 fallback layout. Never for artifacts.
  const chromium47CssPreview = process.env.CSS47 === "1";
  if (chromium47CssPreview && command !== "serve") {
    throw new Error("CSS47 is a development-server preview and cannot be used for builds");
  }
  if (isWebosBuild && (useLocalProviderProxy || isTizenBuild
    || (isWebosPersonalBuild && process.env.PUBLIC_BUILD === "1")
    || (!isWebosPersonalBuild && (isPersonalBuild || process.env.PUBLIC_BUILD !== "1")))) {
    throw new Error("LG webOS builds require either clean public mode or explicit personal mode, without preview-proxy or Tizen settings");
  }
  if (isPublicBuild && useLocalProviderProxy) {
    throw new Error("PUBLIC_BUILD cannot be combined with the CHROMIUM47_PREVIEW provider proxy");
  }
  if (isPublicBuild && isPersonalBuild) {
    throw new Error("PUBLIC_BUILD and PERSONAL_BUILD cannot be used together");
  }
  if (isPersonalBuild && (!env.IPTV_M3U_URL || !apiKey || (!tmdbApiReadAccessToken && !tmdbApiKey))) {
    throw new Error("Personal builds require IPTV_M3U_URL, OPENSUBTITLES_API_KEY, and TMDB_API_READ_ACCESS_TOKEN or TMDB_API_KEY in .env");
  }
  const packageDefaults = createWebosPackageDefaults(env, {
    personal: isPersonalBuild,
    publicBuild: isPublicBuild,
    webos: isWebosBuild,
  });
  const relayUrl = relayEnv.LIVE_SUBTITLE_RELAY_URL ?? "";
  const relayToken = relayEnv.LIVE_SUBTITLE_RELAY_TOKEN ?? "";
  const relayEnabled = relayEnv.LIVE_SUBTITLE_RELAY_ENABLED === "1";
  const relayLanHttp = relayEnv.LIVE_SUBTITLE_RELAY_ALLOW_LAN_HTTP === "1";
  const liveRelayDefaults = isPersonalBuild && isTizenBuild && relayEnabled
    ? { enabled: true, serviceUrl: relayUrl, deviceCredential: relayToken, allowLanHttp: relayLanHttp, channelMappings: {}, offsetMs: 0, diagnosticsEnabled: true }
    : null;
  return {
    base: "./",
    ...((isWebosBuild || isAndroidBuild) ? { envDir: false } : {}),
    // The optional DVB decoder uses a module worker so its WASM decoder and
    // worker-only dependencies never enter the browser UI bundle.
    worker: { format: "es" },
    // libbitsub resolves its DVB decoder WASM relative to its own module URL.
    // Keeping it out of Vite's development prebundle preserves that package
    // relationship; production builds still emit a hashed WASM asset.
    optimizeDeps: { exclude: ["libbitsub"] },
    // One Tizen package serves every TV from Tizen 3 (Chromium 47) upwards, so
    // its CSS is emitted for the oldest engine. Other builds keep the legacy
    // plugin's default CSS target.
    ...(isWebosBuild ? {
      build: { target: "chrome120" },
    } : isTizenBuild ? {
      build: {
        cssTarget: "chrome47",
      },
    } : {}),
    // Values are only embedded by the explicit personal-TV command. Never use
    // VITE_ variables for them: that would expose them in every browser build.
    define: {
      __SUBSTREAM_PACKAGE_DEFAULTS__: JSON.stringify(packageDefaults),
      __PERSONAL_LIVE_RELAY_DEFAULTS__: JSON.stringify(liveRelayDefaults),
      __SUBSTREAM_LOCAL_PROVIDER_PROXY__: JSON.stringify(useLocalProviderProxy),
      __SUBSTREAM_TV_UI_PREVIEW__: JSON.stringify(useLocalProviderProxy || chromium47CssPreview),
    },
    // UE75MU8005 is a 2017 TV running Tizen 3.0 (Chromium M47), which has
    // no ES-module support. Emit a SystemJS-compatible legacy bundle and
    // automatically include only the polyfills referenced by application code.
    plugins: [
      ...(chromium47CssPreview ? [{
        name: "substream-chromium47-css-preview",
        enforce: "pre" as const,
        transform(code: string, id: string) {
          if (!/\.css(\?|$)/.test(id) || id.includes("/node_modules/")) return undefined;
          return { code: emulateChromium47Css(code).css, map: null };
        },
        transformIndexHtml(html: string) {
          return html.replace(/(<style[^>]*>)([\s\S]*?)(<\/style>)/g,
            (_match, open: string, css: string, close: string) => `${open}${emulateChromium47Css(css).css}${close}`);
        },
      }] : []),
      react(),
      ...(!isWebosBuild ? [legacy({
        targets: ["Chrome >= 47"],
        // Tizen 5 and later advertise support for module scripts, but when the
        // modern entry fails there (observed on Tizen 6) Vite's feature probe
        // still prevents the legacy fallback from loading. The Tizen package
        // therefore ships only the SystemJS-compatible entry, which is also
        // the only one Tizen 3 can run.
        ...(isTizenBuild ? { renderModernChunks: false } : {}),
        polyfills: true,
      })] : []),
    ],
    server: {
      proxy: {
        // Media preparation is deliberately loopback-only. A configured LAN
        // relay is for TV pairing; routing browser media there is rejected.
        "/api/media": {
          changeOrigin: true,
          target: "http://127.0.0.1:8787",
        },
        // Browser development needs a CORS bridge for the public XMLTV feed.
        // Packaged Tizen requests the public guide directly and never uses the
        // companion relay for guide data.
        "/api/nordic-epg": {
          changeOrigin: true,
          rewrite: () => "/epgshare01/epg_ripper_SE1.xml.gz",
          target: "https://epgshare01.online",
        },
        // Keep local web development convenient while the actual TV relay runs
        // as a separate process. Browser Settings can still point at any LAN
        // relay explicitly; that address bypasses this same-origin proxy.
        "/api": {
          changeOrigin: true,
          target: companionServerUrl || "http://127.0.0.1:8787",
        },
        // TMDb does not permit browser-origin requests in all environments.
        // This development-only proxy keeps the browser request same-origin;
        // the client still supplies its bearer token/API key in the request.
        "/tmdb-api": {
          changeOrigin: true,
          followRedirects: true,
          rewrite: (path) => path.replace(/^\/tmdb-api/, "/3"),
          target: "https://api.themoviedb.org",
        },
        ...(apiKey ? {
        "/opensubtitles-api": {
          changeOrigin: true,
          followRedirects: true,
          configure: (proxy) => {
            proxy.on("proxyReq", (request) => {
              request.setHeader("Api-Key", apiKey);
              request.setHeader("User-Agent", "substream v0.1.0");
            });
          },
          rewrite: (path) => path.replace(/^\/opensubtitles-api/, ""),
          target: "https://api.opensubtitles.com",
        },
        } : {}),
    },
    },
  };
});
