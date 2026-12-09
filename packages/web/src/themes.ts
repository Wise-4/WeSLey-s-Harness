export const themes = [
  { id: "dark", label: "深色", swatch: "#101112" },
  { id: "light", label: "浅色", swatch: "#fcfcfb" },
] as const;

export type Theme = (typeof themes)[number]["id"];

const storageKey = "myharness.theme";

export function readTheme(): Theme {
  try {
    const saved = localStorage.getItem(storageKey);
    return saved === "light" || saved === "crystal" || saved === "alabaster" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

export function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem(storageKey, theme); } catch { /* Theme still applies to the current page. */ }
}
