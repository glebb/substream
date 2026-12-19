/**
 * Entry point of the standalone helper (scripts/build-tv-helper.mjs bundles
 * this into one executable per platform). From a clone, use main.ts through
 * `npm run tv-helper` instead.
 */
import { main } from "./main.ts";

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : "The helper could not start."}\n`);
  // Started by a double-click (no options), the window would close before this can be read.
  setTimeout(() => process.exit(1), process.argv.length > 2 ? 0 : 15_000);
});
