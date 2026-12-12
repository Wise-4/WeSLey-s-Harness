import { readPreference, savePreference } from "./preferences.js";

export const themes = [
  { id: "dark", label: "深色", swatch: "#0d0e10" },
  { id: "light", label: "浅色", swatch: "#fcfcfb" },
] as const;

export type Theme = (typeof themes)[number]["id"];

const storageKey = "myharness.theme";

export function readTheme(): Theme {
  const saved = readPreference(storageKey);
  return saved === "light" || saved === "crystal" || saved === "alabaster" ? "light" : "dark";
}

export function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  savePreference(storageKey, theme);
}
