import { createContext, useContext, useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { installTouchNavigationStyles } from "../platform/browser/touch-interaction.ts";
import type { AppRuntime } from "../contracts/runtime.ts";
import { createAppRuntime } from "../bootstrap/runtime.ts";

const RuntimeContext = createContext<AppRuntime | null>(null);

export function RuntimeProvider({ runtime, children }: { runtime?: AppRuntime; children: ReactNode }) {
  const [resolvedRuntime] = useState(() => runtime ?? createAppRuntime());
  useEffect(() => { resolvedRuntime.input.registerKeys(); }, [resolvedRuntime]);
  useEffect(() => {
    if (resolvedRuntime.interactionProfile === "touch") return installTouchNavigationStyles(document);
  }, [resolvedRuntime]);
  // TV-distance type scale hooks off the root element so every rem-based size follows it.
  useLayoutEffect(() => {
    if (resolvedRuntime.interactionProfile !== "tv") return;
    const root = document.documentElement;
    root.classList.add("tv-profile");
    return () => root.classList.remove("tv-profile");
  }, [resolvedRuntime]);
  return <RuntimeContext.Provider value={resolvedRuntime}>{children}</RuntimeContext.Provider>;
}

export function useRuntime(): AppRuntime {
  const runtime = useContext(RuntimeContext);
  if (!runtime) throw new Error("RuntimeProvider is missing.");
  return runtime;
}
