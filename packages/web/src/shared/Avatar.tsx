import { Bot, Box, CodeXml, Compass, Gem, Rocket, ShieldCheck, Sparkles, Terminal, UserRound, Zap } from "lucide-react";
import type { RoleProfile } from "@myharness/shared";
import "../styles/avatar.css";

type AvatarRole = Pick<RoleProfile, "avatar" | "handle" | "displayName">;
const tones = ["iris", "violet", "blue", "teal", "rose", "amber"] as const;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export const avatarPresets = [
  { id: "prism", label: "棱镜", Icon: Gem, tone: "iris" },
  { id: "lightning", label: "闪电", Icon: Zap, tone: "amber" },
  { id: "cube", label: "魔方", Icon: Box, tone: "blue" },
  { id: "shield", label: "盾牌", Icon: ShieldCheck, tone: "teal" },
  { id: "terminal", label: "终端", Icon: Terminal, tone: "teal" },
  { id: "spark", label: "星辰", Icon: Sparkles, tone: "violet" },
  { id: "robot", label: "机器人", Icon: Bot, tone: "blue" },
  { id: "code", label: "代码", Icon: CodeXml, tone: "iris" },
  { id: "compass", label: "罗盘", Icon: Compass, tone: "amber" },
  { id: "rocket", label: "火箭", Icon: Rocket, tone: "rose" },
] as const;

export function avatarGlyph(text: string, limit = 2): string {
  return [...graphemes.segment(text)].slice(0, limit).map(({ segment }) => segment).join("");
}

export function roleTone(role?: { handle: string; avatar?: string }): (typeof tones)[number] | "neutral" {
  if (!role) return "neutral";
  if (!role.avatar && role.handle === "astra") return "teal";
  const preset = avatarPresets.find(({ id }) => id === role.avatar);
  if (preset) return preset.tone;
  let hash = 0;
  for (const char of role.handle) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return tones[hash % tones.length]!;
}

export function RoleAvatar({ role, active, size = "md" }: { role?: AvatarRole; active?: boolean; size?: "sm" | "md" | "lg" }) {
  const preset = avatarPresets.find(({ id }) => id === role?.avatar);
  const astra = role?.handle === "astra" && !role.avatar;
  const Icon = preset?.Icon ?? (astra ? Sparkles : role ? Bot : UserRound);
  const image = role?.avatar?.startsWith("data:image/") ? role.avatar : undefined;
  const glyph = preset || image || astra ? "" : role?.avatar ? avatarGlyph(role.avatar) : role && avatarGlyph(role.displayName || role.handle, 1).toUpperCase();
  return <span className="mh-role-avatar" data-role-tone={roleTone(role)} data-size={size} aria-hidden="true">
    {image ? <img className="mh-role-avatar-image" src={image} alt="" /> : glyph || <Icon size={size === "lg" ? 19 : size === "sm" ? 13 : 16} strokeWidth={1.8} />}
    {active && <i className="mh-role-avatar-active" />}
  </span>;
}
