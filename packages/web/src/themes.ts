export const themes = [
  { id: "obsidian", label: "深空黑曜", swatch: "#202030" },
  { id: "warm", label: "暖炭玄岩", swatch: "#3a302d" },
  { id: "crystal", label: "白昼冷晶", swatch: "#e9eefb" },
  { id: "alabaster", label: "暖白画册", swatch: "#f1e8d9" },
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
