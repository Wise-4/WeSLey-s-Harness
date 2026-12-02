import type { SessionConfigOption, SessionModeState } from "@agentclientprotocol/sdk/unstable";

export type AcpConfigKey = "model" | "effort" | "speed" | "mode";

export interface AcpConfigOptionView {
  id: string;
  key?: AcpConfigKey;
  name: string;
  category?: string;
  currentValue: string | boolean;
  options: Array<{ value: string | boolean; name: string }>;
}

export interface AcpSessionSettings {
  model?: string;
  effort?: string;
  speedTier?: "standard" | "fast";
  mode?: "readonly" | "edit";
}

export class AcpConfigurationError extends Error {
  constructor(
    readonly key: AcpConfigKey,
    readonly value: string,
    readonly configOptions: AcpConfigOptionView[],
  ) {
    super(`ACP did not apply ${key}=${value}`);
    this.name = "AcpConfigurationError";
  }
}

export function configKey({ category, id }: SessionConfigOption): AcpConfigKey | undefined {
  if (category === "model" || id === "model") return "model";
  if (category === "thought_level" || ["effort", "reasoning_effort", "thought_level"].includes(id)) return "effort";
  if (category === "speed" || ["speed", "fast", "fast-mode"].includes(id)) return "speed";
  if (category === "mode" || id === "mode") return "mode";
}

export function configViews(options: SessionConfigOption[], modes?: SessionModeState | null): AcpConfigOptionView[] {
  const views = options.map((option): AcpConfigOptionView => ({
    id: option.id,
    key: configKey(option),
    name: option.name,
    category: option.category ?? undefined,
    currentValue: option.currentValue,
    options: option.type === "boolean" ? [{ value: false, name: "Off" }, { value: true, name: "On" }]
      : option.options.flatMap((item) => "options" in item
        ? item.options.map(({ value, name }) => ({ value, name }))
        : [{ value: item.value, name: item.name }]),
  }));
  if (modes && !views.some(({ key }) => key === "mode")) {
    views.push({
      id: "mode",
      key: "mode",
      name: "Mode",
      currentValue: modes.currentModeId,
      options: modes.availableModes.map(({ id, name }) => ({ value: id, name })),
    });
  }
  return views;
}

export function configValue(option: AcpConfigOptionView, key: AcpConfigKey, requested: string): string | boolean | undefined {
  let candidates: Array<string | boolean> = [requested];
  if (key === "speed") {
    candidates = requested === "fast" ? [true, "fast", "on"] : [false, "standard", "normal", "default", "off"];
  }
  if (key === "mode") {
    candidates = requested === "readonly"
      ? ["read-only", "readonly", "plan"]
      : ["workspace-write", "accept-edits", "acceptEdits", "edit", "default"];
  }
  return candidates.find((value) => value === option.currentValue || option.options.some((item) => item.value === value));
}
