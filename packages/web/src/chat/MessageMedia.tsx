import { FileCode2, ImagePlus, X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  imageMimeTypes, messageMediaLimits, type ImageMimeType, type MessageImage, type MessageImageInput,
  type RoomFileReference, type RoomFileSearch,
} from "@myharness/shared";
import { api, errorText, roomAttachmentUrl, roomPath } from "../shared/api.js";
import { availableDraftImageBytes, type DraftImage, type RoomDraft } from "./room-drafts.js";
import "../styles/message-media.css";

type ImageTile = Pick<DraftImage, "id" | "name" | "url">;
const extensions: Record<ImageMimeType, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
const encoder = new TextEncoder();

function encodedImage(image: DraftImage): Promise<MessageImageInput> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const fail = () => reject(new Error(`无法读取图片 ${image.name}`));
    reader.onerror = fail;
    reader.onabort = fail;
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== "string" || !result.includes(";base64,")) { fail(); return; }
      resolve({ name: image.name, mimeType: image.mimeType, data: result.slice(result.indexOf(",") + 1) });
    };
    reader.readAsDataURL(image.file);
  });
}

export function useComposerMedia(draft: RoomDraft) {
  const [warning, setWarning] = useState("");

  function addImages(files: File[]) {
    const { images } = draft.read();
    const next = [...images];
    let available = availableDraftImageBytes();
    const rejected: string[] = [];
    for (const file of files) {
      if (next.length >= messageMediaLimits.images) { rejected.push(`每条消息最多 ${messageMediaLimits.images} 张图片。`); break; }
      const mimeType = imageMimeTypes.find((type) => type === file.type);
      const name = file.name.trim() || (mimeType ? `图片.${extensions[mimeType]}` : "未命名文件");
      if (!mimeType) { rejected.push(`${name}：支持 PNG、JPEG、WebP、GIF。`); continue; }
      if (!file.size || file.size > messageMediaLimits.imageBytes) { rejected.push(`${name}：图片须小于或等于 5 MiB，且包含内容。`); continue; }
      if (encoder.encode(name).length > 255 || /[\p{Cc}\\/]/u.test(name)) { rejected.push(`${name}：文件名无法作为附件名称。`); continue; }
      if (file.size > available) { rejected.push("已达到本标签页的草稿图片容量上限，请先发送或移除部分草稿图片。"); break; }
      available -= file.size;
      next.push({ id: crypto.randomUUID(), name, mimeType, file, url: URL.createObjectURL(file) });
    }
    setWarning(rejected.join("\n"));
    if (next.length > images.length && !draft.update({ images: next })) {
      for (const image of next.slice(images.length)) URL.revokeObjectURL(image.url);
    }
  }

  function removeImage(id: string) {
    draft.update({ images: draft.read().images.filter((image) => image.id !== id) });
    setWarning("");
  }

  function addReference(reference: RoomFileReference) {
    const { references } = draft.read();
    if (references.some(({ source, path, project }) => source === reference.source && path === reference.path && project === reference.project)) return true;
    if (references.length >= messageMediaLimits.fileReferences) {
      setWarning(`每条消息最多 ${messageMediaLimits.fileReferences} 个文件引用。`);
      return false;
    }
    setWarning("");
    return draft.update({ references: [...references, { ...reference }] });
  }

  function removeReference(reference: RoomFileReference) {
    draft.update({ references: draft.read().references.filter((item) => item !== reference) });
    setWarning("");
  }

  return { warning, addImages, removeImage, addReference, removeReference };
}

export const encodeDraftImages = (images: DraftImage[]) => Promise.all(images.map(encodedImage));

export function fileSourceLabel(source: RoomFileReference["source"]): string {
  return source === "task" ? "任务工作区" : "注册仓库";
}

export function projectRefLabel(project?: string): string {
  if (!project) return "主项目";
  const parts = project.split(/[\\/]/u).filter(Boolean);
  const name = parts.at(-1) ?? project;
  const parent = parts.at(-2);
  return parent ? `${name} · ${parent}` : name;
}

export function useFileSuggestions(roomId: string, query: string, taskRoot?: string) {
  const key = JSON.stringify([roomId, query, taskRoot]);
  const [result, setResult] = useState<{ key: string; files: RoomFileReference[]; error?: string; truncated: boolean }>();
  useEffect(() => {
    if (!query) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const sources: RoomFileReference["source"][] = taskRoot ? ["task", "repo"] : ["repo"];
      void Promise.allSettled(sources.map((source) => {
        const parameters = new URLSearchParams({ source, query, ...(source === "task" && taskRoot && { root: taskRoot }) });
        return api<RoomFileSearch>(roomPath(roomId) + `/files?${parameters}`, { signal: controller.signal });
      })).then((responses) => {
        if (controller.signal.aborted) return;
        const supported = responses.flatMap((response) => response.status === "fulfilled" ? [response.value] : []);
        const failure = responses.find((response) => response.status === "rejected");
        setResult({ key, files: supported.flatMap(({ source, paths, hits }) =>
          (hits ?? paths.map((path) => ({ project: undefined, projectName: "", path })))
            .slice(0, 10).map(({ project, path }) => ({ source, path, ...(project && { project }) }))),
          error: failure && errorText(failure.reason), truncated: supported.some(({ paths, truncated }) => truncated || paths.length > 10) });
      });
    }, 150);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, roomId, taskRoot, key]);
  const current = query && result?.key === key ? result : undefined;
  return { files: current?.files ?? [], error: current?.error, truncated: current?.truncated, loading: !!query && !current };
}

function ImagePreview({ image, onClose }: { image: ImageTile; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const [failed, setFailed] = useState(false);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => { element.close(); };
  }, []);
  return <dialog className="mh-dialog mh-image-preview" ref={dialog} aria-labelledby={heading}
    onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <header className="mh-dialog-head">
      <h2 id={heading}>{image.name}</h2>
      <button className="icon-button" type="button" aria-label="关闭图片预览" onClick={onClose}><X size={18} aria-hidden="true" /></button>
    </header>
    {failed ? <p role="alert" className="mh-media-warning">图片读取失败。</p> : <img src={image.url} alt={image.name} onError={() => setFailed(true)} />}
  </dialog>;
}

function ImageGallery({ images, onRemove }: { images: ImageTile[]; onRemove?(id: string): void }) {
  const [previewId, setPreview] = useState<string>();
  if (!images.length) return null;
  const preview = images.find(({ id }) => id === previewId);
  return <>
    <ul className="mh-image-gallery" aria-label="图片附件">
      {images.map((image) => <li key={image.id}>
        <button className="mh-image-thumbnail" type="button" aria-label={`预览图片 ${image.name}`} title={image.name} onClick={() => setPreview(image.id)}>
          <img src={image.url} alt="" loading="lazy" /><span>{image.name}</span>
        </button>
        {onRemove && <button type="button" className="icon-button mh-image-remove" aria-label={`移除图片 ${image.name}`} onClick={() => onRemove(image.id)}>
          <X size={14} aria-hidden="true" /></button>}
      </li>)}
    </ul>
    {preview && <ImagePreview key={preview.id} image={preview} onClose={() => setPreview(undefined)} />}
  </>;
}

function FileReferences({ references, onRemove }: { references: RoomFileReference[]; onRemove?(item: RoomFileReference): void }) {
  if (!references.length) return null;
  return <ul className="mh-file-references" aria-label="文件引用">
    {references.map((item) => <li key={`${item.source}:${item.project ?? ""}:${item.path}`} title={`${fileSourceLabel(item.source)} · ${projectRefLabel(item.project)} · ${item.path}`}>
      <FileCode2 size={13} aria-hidden="true" /><code>{item.path}</code><small>{fileSourceLabel(item.source)} · {projectRefLabel(item.project)}</small>
      {onRemove && <button type="button" className="icon-button" aria-label={`移除文件引用 ${item.path}（${fileSourceLabel(item.source)} · ${projectRefLabel(item.project)}）`} onClick={() => onRemove(item)}>
        <X size={13} aria-hidden="true" /></button>}
    </li>)}
  </ul>;
}

export function DraftMedia({ images, references, warning, onRemoveImage, onRemoveReference }: {
  images: DraftImage[]; references: RoomFileReference[]; warning: string;
  onRemoveImage(id: string): void; onRemoveReference(item: RoomFileReference): void;
}) {
  if (!images.length && !references.length && !warning) return null;
  return <div className="mh-draft-media">
    <ImageGallery images={images} onRemove={onRemoveImage} />
    <FileReferences references={references} onRemove={onRemoveReference} />
    {warning && <p className="mh-media-warning" role="alert">{warning}</p>}
  </div>;
}

export function AddImagesButton({ onAdd }: { onAdd(files: File[]): void }) {
  const input = useRef<HTMLInputElement>(null);
  return <>
    <input type="file" ref={input} hidden accept={imageMimeTypes.join(",")} multiple onChange={(event) => {
      onAdd(Array.from(event.currentTarget.files ?? []));
      event.currentTarget.value = "";
    }} />
    <button type="button" className="icon-button" aria-label="添加图片" title="添加图片"
      onClick={() => input.current?.click()}><ImagePlus size={17} aria-hidden="true" /></button>
  </>;
}

export function StoredMessageMedia({ roomId, attachments, references }: { roomId: string; attachments: MessageImage[]; references: RoomFileReference[] }) {
  return <div className="mh-stored-media">
    <ImageGallery images={attachments.map(({ id, name }) => ({ id, name, url: roomAttachmentUrl(roomId, id) }))} />
    <FileReferences references={references} />
  </div>;
}
