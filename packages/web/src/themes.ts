import { readPreference, readPreferenceObject, savePreference } from "./preferences.js";

export const themes = [
  { id: "dark", label: "深色", swatch: "#131416" },
  { id: "light", label: "浅色", swatch: "#ffffff" },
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

const readingKey = "myharness.reading";
export const readingOptions = {
  face: { label: "正文字体", choices: { mono: "等宽混排", sans: "黑体", serif: "宋体" }, initial: "mono" },
  size: { label: "正文字号", choices: { small: "15", normal: "16", large: "18" }, initial: "normal" },
  code: { label: "代码字号", choices: { small: "13", normal: "14", large: "16" }, initial: "normal" },
  width: { label: "阅读宽度", choices: { focus: "聚焦", normal: "标准", wide: "宽屏" }, initial: "normal" },
} as const;

type ReadingKey = keyof typeof readingOptions;
export const readingKeys = Object.keys(readingOptions) as ReadingKey[];
export type Reading = Record<ReadingKey, string>;

export function readingPreferences(saved = readPreferenceObject(readingKey)): Reading {
  const selected = {} as Reading;
  for (const key of readingKeys) {
    const { choices, initial } = readingOptions[key];
    const value = saved[key];
    selected[key] = typeof value === "string" && Object.hasOwn(choices, value) ? value : initial;
  }
  return selected;
}

export function applyReading(preferences: Reading, persist = false) {
  const root = document.documentElement;
  root.dataset.reading = preferences.face;
  root.dataset.measure = preferences.width;
  root.dataset.textSize = preferences.size;
  root.dataset.codeSize = preferences.code;
  if (persist) savePreference(readingKey, preferences);
}
