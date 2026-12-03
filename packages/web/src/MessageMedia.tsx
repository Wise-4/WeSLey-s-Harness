import { FileCode2, ImagePlus, X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  imageMimeTypes, messageMediaLimits, type ImageMimeType, type MessageImage, type MessageImageInput,
  type RoomFileReference, type RoomFileSearch,
} from "@myharness/shared";
import { api, errorText, roomAttachmentUrl, roomPath } from "./api.js";
import "./message-media.css";

interface DraftImage { id: string; name: string; mimeType: ImageMimeType; file: File; url: string }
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

export function useComposerMedia(onChange: () => void) {
  const [images, setImages] = useState<DraftImage[]>([]);
  const [references, setReferences] = useState<RoomFileReference[]>([]);
  const [warning, setWarning] = useState("");
  const imagesRef = useRef<DraftImage[]>([]);
  const referencesRef = useRef<RoomFileReference[]>([]);

  useEffect(() => () => {
    for (const { url } of imagesRef.current) URL.revokeObjectURL(url);
  }, []);

  function addImages(files: File[]) {
    const next = [...imagesRef.current];
    const rejected: string[] = [];
    for (const file of files) {
      if (next.length >= messageMediaLimits.images) { rejected.push(`每条消息最多 ${messageMediaLimits.images} 张图片。`); break; }
      const mimeType = imageMimeTypes.find((type) => type === file.type);
      const name = file.name.trim() || (mimeType ? `图片.${extensions[mimeType]}` : "未命名文件");
      if (!mimeType) { rejected.push(`${name}：支持 PNG、JPEG、WebP、GIF。`); continue; }
      if (!file.size || file.size > messageMediaLimits.imageBytes) { rejected.push(`${name}：图片须小于或等于 5 MiB，且包含内容。`); continue; }
      if (encoder.encode(name).length > 255 || /[\p{Cc}\\/]/u.test(name)) { rejected.push(`${name}：文件名无法作为附件名称。`); continue; }
      next.push({ id: crypto.randomUUID(), name, mimeType, file, url: URL.createObjectURL(file) });
    }
    setWarning(rejected.join("\n"));
    if (next.length !== imagesRef.current.length) {
      imagesRef.current = next;
      setImages(next);
      onChange();
    }
  }

  function removeImage(id: string) {
    const item = imagesRef.current.find((image) => image.id === id);
    if (!item) return;
    URL.revokeObjectURL(item.url);
    imagesRef.current = imagesRef.current.filter((image) => image.id !== id);
    setImages(imagesRef.current);
    setWarning("");
    onChange();
  }

  function addReference(reference: RoomFileReference) {
    if (referencesRef.current.some(({ source, path }) => source === reference.source && path === reference.path)) return true;
    if (referencesRef.current.length >= messageMediaLimits.fileReferences) {
      setWarning(`每条消息最多 ${messageMediaLimits.fileReferences} 个文件引用。`);
      return false;
    }
    referencesRef.current = [...referencesRef.current, reference];
    setReferences(referencesRef.current);
    setWarning("");
    onChange();
    return true;
  }

  function removeReference(reference: RoomFileReference) {
    referencesRef.current = referencesRef.current.filter(({ source, path }) => source !== reference.source || path !== reference.path);
    setReferences(referencesRef.current);
    setWarning("");
    onChange();
  }

  function reset() {
    for (const { url } of imagesRef.current) URL.revokeObjectURL(url);
    imagesRef.current = [];
    referencesRef.current = [];
    setImages([]);
    setReferences([]);
    setWarning("");
  }

  return { images, references, warning, setWarning, addImages, removeImage, addReference, removeReference, reset,
    encodeImages: () => Promise.all(imagesRef.current.map(encodedImage)) };
}

export function fileSourceLabel(source: RoomFileReference["source"]): string {
  return source === "task" ? "任务工作区" : "注册仓库";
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
        setResult({ key, files: supported.flatMap(({ source, paths }) => paths.slice(0, 10).map((path) => ({ source, path }))),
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
  return <dialog className="harness-dialog mh-image-preview" ref={dialog} aria-labelledby={heading}
    onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <header className="harness-dialog-head">
      <h2 id={heading}>{image.name}</h2>
      <button className="icon-button" type="button" aria-label="关闭图片预览" onClick={onClose}><X size={18} aria-hidden="true" /></button>
    </header>
    {failed ? <p role="alert" className="mh-media-warning">图片读取失败。</p> : <img src={image.url} alt={image.name} onError={() => setFailed(true)} />}
  </dialog>;
}

function ImageGallery({ images, onRemove }: { images: ImageTile[]; onRemove?(id: string): void }) {
  const [preview, setPreview] = useState<ImageTile>();
  if (!images.length) return null;
  return <>
    <ul className="mh-image-gallery" aria-label="图片附件">
      {images.map((image) => <li key={image.id}>
        <button className="mh-image-thumbnail" type="button" aria-label={`预览图片 ${image.name}`} title={image.name} onClick={() => setPreview(image)}>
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
    {references.map((item) => <li key={`${item.source}:${item.path}`} title={`${fileSourceLabel(item.source)} · ${item.path}`}>
      <FileCode2 size={13} aria-hidden="true" /><code>{item.path}</code><small>{fileSourceLabel(item.source)}</small>
      {onRemove && <button type="button" className="icon-button" aria-label={`移除文件引用 ${item.path}（${fileSourceLabel(item.source)}）`} onClick={() => onRemove(item)}>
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

export function AddImagesButton({ disabled, onAdd }: { disabled?: boolean; onAdd(files: File[]): void }) {
  const input = useRef<HTMLInputElement>(null);
  return <>
    <input type="file" ref={input} hidden accept={imageMimeTypes.join(",")} multiple onChange={(event) => {
      onAdd(Array.from(event.currentTarget.files ?? []));
      event.currentTarget.value = "";
    }} />
    <button type="button" className="icon-button" aria-label="添加图片" title="添加图片" disabled={disabled}
      onClick={() => input.current?.click()}><ImagePlus size={17} aria-hidden="true" /></button>
  </>;
}

export function StoredMessageMedia({ roomId, attachments, references }: { roomId: string; attachments: MessageImage[]; references: RoomFileReference[] }) {
  return <div className="mh-stored-media">
    <ImageGallery images={attachments.map(({ id, name }) => ({ id, name, url: roomAttachmentUrl(roomId, id) }))} />
    <FileReferences references={references} />
  </div>;
}
