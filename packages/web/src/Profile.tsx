import { ImagePlus, Type, X } from "lucide-react";
import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { avatarGlyph, avatarPresets, RoleAvatar } from "./Avatar.js";
import { defaultOperatorProfile, limitOperatorName, type OperatorProfile } from "./preferences.js";
import "./profile.css";

const maxImageBytes = 10 * 1024 * 1024;

async function compressAvatar(file: File): Promise<string> {
  if (!file.type.startsWith("image/")) throw new Error("请选择图片文件。");
  if (file.size > maxImageBytes) throw new Error("图片不能超过 10 MiB。");
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 128 / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("当前浏览器无法压缩图片。");
    context.drawImage(bitmap, 0, 0, width, height);
    return canvas.toDataURL("image/png");
  } finally {
    bitmap.close();
  }
}

export function ProfileDialog({ profile, onSave, onClose }: {
  profile: OperatorProfile;
  onSave(profile: OperatorProfile): void;
  onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(profile.name);
  const [avatar, setAvatar] = useState(profile.avatar);
  const isPreset = avatarPresets.some(({ id }) => id === avatar);
  const isImage = avatar?.startsWith("data:image/") ?? false;
  const [custom, setCustom] = useState(!!avatar && !isPreset && !isImage);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  const role = { handle: "operator", displayName: name.trim() || defaultOperatorProfile.name, avatar };

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    element.querySelector<HTMLElement>("[data-dialog-focus]:not(:disabled)")?.focus();
    return () => element.close();
  }, []);

  async function loadImage(file?: File) {
    if (!file) return;
    setReading(true);
    setError("");
    try {
      setAvatar(await compressAvatar(file));
      setCustom(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "图片读取失败。");
    } finally {
      setReading(false);
      if (fileInput.current) fileInput.current.value = "";
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name.trim()) {
      setError("显示名称不能为空。");
      return;
    }
    onSave({ name: name.trim(), ...(avatar && { avatar }) });
  }

  return <dialog ref={dialog} className="harness-dialog" aria-labelledby="operator-profile-title"
    onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <header className="harness-dialog-head">
      <div>
        <h2 id="operator-profile-title">个人资料</h2>
        <p>仅保存在本机浏览器，用于消息气泡的昵称与头像。</p>
      </div>
      <button className="icon-button" type="button" aria-label="关闭个人资料" title="关闭个人资料" onClick={onClose}>
        <X size={18} aria-hidden="true" />
      </button>
    </header>
    <form className="harness-dialog-body" onSubmit={submit}>
      <section className="harness-form-section">
        <h3>显示身份</h3>
        <div className="mh-profile-preview">
          <RoleAvatar role={role} size="lg" />
          <span><strong>{role.displayName}</strong><small>{isImage ? "本地图片头像" : isPreset ? "预设头像" : "文字头像"}</small></span>
        </div>
        <label className="harness-field">
          我的显示名称
          <input data-dialog-focus value={name} placeholder="例如 小林"
            onChange={(event) => { setName(limitOperatorName(event.currentTarget.value)); setError(""); }} />
        </label>
      </section>
      <fieldset className="harness-avatar-selector">
        <legend>我的头像</legend>
        <RoleAvatar role={role} size="lg" />
        <div className="harness-avatar-controls">
          <div className="harness-avatar-options">
            <button type="button" className="harness-avatar-option harness-avatar-auto" aria-label="自动头像"
              aria-pressed={!avatar} title="自动头像" onClick={() => { setCustom(false); setAvatar(undefined); }}>Aa</button>
            {avatarPresets.map(({ id, label, Icon, tone }) => <button key={id} type="button" className="harness-avatar-option" data-role-tone={tone}
              aria-label={label} aria-pressed={avatar === id} title={label}
              onClick={() => { setCustom(false); setAvatar(id); }}><Icon size={16} aria-hidden="true" /></button>)}
            <button type="button" className="harness-avatar-option" aria-label="输入自定义头像" aria-pressed={custom}
              title="输入自定义头像" onClick={() => { setCustom(true); if (isPreset || isImage) setAvatar(undefined); }}>
              <Type size={16} aria-hidden="true" />
            </button>
            <button type="button" className="harness-avatar-option" aria-label="选择本地图片头像" aria-pressed={isImage}
              title="选择本地图片头像" disabled={reading} onClick={() => fileInput.current?.click()}>
              <ImagePlus size={16} aria-hidden="true" />
            </button>
          </div>
          {custom && <label className="harness-field">自定义头像
            <input maxLength={24} value={isPreset || isImage ? "" : avatar ?? ""} placeholder="例如 我 或 ✨"
              onChange={(event) => setAvatar(avatarGlyph(event.currentTarget.value) || undefined)} />
          </label>}
          <input ref={fileInput} type="file" accept="image/*" hidden onChange={(event) => { void loadImage(event.currentTarget.files?.[0]); }} />
          <p className="mh-profile-note">本地图片会在浏览器内压缩到 128×128 以内再保存。</p>
        </div>
      </fieldset>
      {error && <p role="alert" className="harness-dialog-error">{error}</p>}
      <div className="harness-dialog-actions">
        <button className="button secondary" type="button" onClick={onClose}>取消</button>
        <button className="button primary" type="submit" disabled={reading || !name.trim()}>{reading ? "读取图片中…" : "保存资料"}</button>
      </div>
    </form>
  </dialog>;
}
