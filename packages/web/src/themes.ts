export const themes = [
  { id: "obsidian", label: "深空石墨", swatch: "#0b0c0e", mode: "dark" },
  { id: "warm", label: "暖炭玄岩", swatch: "#161413", mode: "dark" },
  { id: "crystal", label: "白昼冷晶", swatch: "#f4f5f7", mode: "light" },
  { id: "alabaster", label: "暖白画册", swatch: "#faf8f3", mode: "light" },
] as const;

export type Theme = (typeof themes)[number]["id"];

const storageKey = "myharness.theme";

export function readTheme(): Theme {
  try {
    const saved = localStorage.getItem(storageKey);
    return themes.find(({ id }) => id === saved)?.id ?? "obsidian";
  } catch {
    return "obsidian";
  }
}

export function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem(storageKey, theme); } catch { /* Theme still applies to the current page. */ }
}

export function isDarkTheme(theme: Theme): boolean {
  return themes.find(({ id }) => id === theme)?.mode === "dark";
}
