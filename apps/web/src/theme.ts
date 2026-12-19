import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { isDesktopPlatform, type DesktopAppearance } from "./platform.ts";
import "./density.css";

type Density = DesktopAppearance["density"];
export type ThemePreference = DesktopAppearance["theme"];
export type ResolvedTheme = "light" | "dark";

const THEME_STORAGE_KEY = "pa_theme";
const DENSITY_STORAGE_KEY = "pa_density";
const INSPECTOR_STORAGE_KEY = "pao-inspector-open-v2";

function initialAppearance(): DesktopAppearance {
  // The desktop loopback port changes between launches. Never trust a previous
  // occupant of this origin for preferences, or migrate other renderer data.
  if (isDesktopPlatform()) return { theme: window.desktopAPI?.initialTheme ?? "dark", density: "compact", inspectorOpen: true };
  try {
    const theme = localStorage.getItem(THEME_STORAGE_KEY);
    const inspector = localStorage.getItem(INSPECTOR_STORAGE_KEY);
    return {
      theme: theme === "light" || theme === "system" ? theme : "dark",
      density: localStorage.getItem(DENSITY_STORAGE_KEY) === "comfortable" ? "comfortable" : "compact",
      inspectorOpen: inspector !== "0" && inspector !== "false",
    };
  } catch {
    return { theme: "dark", density: "compact", inspectorOpen: false };
  }
}

function readSystemTheme(): ResolvedTheme {
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "dark";
}

export function resolveTheme(preference: ThemePreference): ResolvedTheme {
  return preference === "system" ? readSystemTheme() : preference;
}

export function applyThemeToDocument(resolved: ResolvedTheme): void {
  if (typeof document !== "undefined") document.documentElement.dataset.theme = resolved;
}

const listeners = new Set<() => void>();
let appearance = initialAppearance();
let saveFailed = false;
let hasLocalChanges = false;

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}

function applyAppearance(next: DesktopAppearance) {
  appearance = next;
  if (typeof document !== "undefined") document.documentElement.dataset.density = next.density;
  applyThemeToDocument(resolveTheme(next.theme));
  for (const notify of listeners) notify();
}

applyAppearance(appearance);

// Bootstrap runs while the desktop loading screen is visible. A late response
// must never undo an interaction or write the defaults back to the profile.
export function restoreDesktopAppearance(stored: DesktopAppearance) {
  if (isDesktopPlatform() && !hasLocalChanges) applyAppearance(stored);
}

async function saveDesktopAppearance(next: DesktopAppearance) {
  let ok = false;
  try {
    ok = Boolean((await window.desktopAPI?.saveAppearance?.(next))?.ok);
  } catch { /* Keep the in-memory choice and show the storage warning. */ }
  if (appearance !== next) return;
  saveFailed = !ok;
  for (const notify of listeners) notify();
}

function updateAppearance(change: Partial<DesktopAppearance>) {
  const next = { ...appearance, ...change };
  hasLocalChanges = true;
  applyAppearance(next);
  if (isDesktopPlatform()) {
    // Send synchronously on the click, before the desktop quit/flush handshake.
    void saveDesktopAppearance(next);
    return;
  }
  try {
    if (change.theme) localStorage.setItem(THEME_STORAGE_KEY, next.theme);
    if (change.density) localStorage.setItem(DENSITY_STORAGE_KEY, next.density);
    if (change.inspectorOpen !== undefined) localStorage.setItem(INSPECTOR_STORAGE_KEY, next.inspectorOpen ? "1" : "0");
  } catch { /* The browser may restrict local storage. */ }
}

export function setDensity(density: Density) {
  updateAppearance({ density });
}

export function toggleDesktopInspector() {
  updateAppearance({ inspectorOpen: !appearance.inspectorOpen });
}

// Re-anchor the timeline after changing the font size while settings is open.
export function useDensity() {
  return useSyncExternalStore(subscribe, () => appearance.density, () => appearance.density);
}

export function useAppearanceWarning() {
  const failed = useSyncExternalStore(subscribe, () => saveFailed, () => false);
  return failed ? "外观设置未能保存，重启后可能恢复原样。请在外观设置中重新选择以重试。" : "";
}

export function useTheme() {
  const { theme: preference, inspectorOpen } = useSyncExternalStore(subscribe, () => appearance, () => appearance);
  const [resolved, setResolved] = useState<ResolvedTheme>(() => resolveTheme(preference));

  const setTheme = useCallback((theme: ThemePreference) => updateAppearance({ theme }), []);
  const toggleTheme = useCallback(() => {
    setTheme(resolved === "dark" ? "light" : "dark");
  }, [resolved, setTheme]);

  useEffect(() => {
    const nextResolved = resolveTheme(preference);
    setResolved(nextResolved);
    applyThemeToDocument(nextResolved);

    if (preference !== "system" || typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (event: MediaQueryListEvent) => {
      const updated: ResolvedTheme = event.matches ? "dark" : "light";
      setResolved(updated);
      applyThemeToDocument(updated);
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [preference]);

  return { preference, resolved, setTheme, toggleTheme, inspectorOpen };
}
