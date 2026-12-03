import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { messageMediaLimits, type ImageMimeType, type MessageImage, type MessageImageInput } from "@myharness/shared";
import { HttpError } from "../runtime/inputs.js";

const extensions: Record<ImageMimeType, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
const maxBase64Length = Math.ceil(messageMediaLimits.imageBytes / 3) * 4;
export const messageBodyLimit = maxBase64Length * messageMediaLimits.images + 1024 * 1024;
export const attachmentIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;

function signatureMatches(data: Buffer, mimeType: ImageMimeType): boolean {
  switch (mimeType) {
    case "image/png": return data.length > 8 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    case "image/jpeg": return data.length > 3 && data[0] === 255 && data[1] === 216 && data[2] === 255;
    case "image/gif": return data.length > 6 && ["GIF87a", "GIF89a"].includes(data.toString("ascii", 0, 6));
    case "image/webp": return data.length >= 12 && data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP";
  }
}

function decodeImage(input: MessageImageInput): Buffer {
  if (input.data.length > maxBase64Length) throw new HttpError(413, "Each image is limited to 5 MiB");
  if (input.data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(input.data)) throw new HttpError(400, "Invalid image base64");
  const bytes = Buffer.from(input.data, "base64");
  if (bytes.length > messageMediaLimits.imageBytes) throw new HttpError(413, "Each image is limited to 5 MiB");
  if (bytes.toString("base64") !== input.data) throw new HttpError(400, "Invalid image base64");
  if (!signatureMatches(bytes, input.mimeType)) throw new HttpError(415, "Image content does not match its MIME type");
  return bytes;
}

export class AttachmentStore {
  constructor(private readonly dataDir: string) {}

  private async directory(roomId: string, create: boolean): Promise<string> {
    const base = await realpath(this.dataDir);
    const root = join(base, "attachments");
    const directory = join(root, roomId);
    for (const path of [root, directory]) {
      if (create) await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      const info = await lstat(path);
      if (!info.isDirectory() || await realpath(path) !== path) throw new HttpError(409, "Attachment storage is no longer a real directory");
    }
    return directory;
  }

  private location(directory: string, attachment: MessageImage): string {
    return join(directory, attachment.id + "." + extensions[attachment.mimeType]);
  }

  async save(roomId: string, images: MessageImageInput[]): Promise<MessageImage[]> {
    if (!images.length) return [];
    const entries = images.map((input) => {
      const bytes = decodeImage(input);
      const attachment: MessageImage = { id: randomUUID(), mimeType: input.mimeType, name: input.name, size: bytes.length };
      return { attachment, bytes };
    });
    const directory = await this.directory(roomId, true);
    const created: MessageImage[] = [];
    try {
      for (const { attachment, bytes } of entries) {
        const file = await open(this.location(directory, attachment), "wx", 0o600);
        created.push(attachment);
        try { await writeFile(file, bytes); }
        finally { await file.close(); }
      }
      return created;
    } catch (error) {
      await Promise.allSettled(created.map((image) => rm(this.location(directory, image), { force: true })));
      throw error;
    }
  }

  async read(roomId: string, image: MessageImage): Promise<Buffer> {
    try {
      const directory = await this.directory(roomId, false);
      const path = this.location(directory, image);
      const before = await lstat(path);
      if (!before.isFile() || before.nlink !== 1) throw new HttpError(404, "Image attachment not found");
      const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const opened = await file.stat();
        if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino ||
            opened.size !== image.size || opened.size > messageMediaLimits.imageBytes) throw new HttpError(409, "Image attachment changed");
        const bytes = Buffer.alloc(image.size);
        for (let offset = 0; offset < bytes.length;) {
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
          if (!bytesRead) throw new HttpError(409, "Image attachment changed");
          offset += bytesRead;
        }
        const after = await file.stat();
        if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs ||
            await realpath(path) !== path || !signatureMatches(bytes, image.mimeType)) throw new HttpError(409, "Image attachment changed");
        return bytes;
      } finally { await file.close(); }
    } catch (error) {
      if (["ENOENT", "ELOOP", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw new HttpError(404, "Image attachment not found");
      throw error;
    }
  }

  async discard(roomId: string, images: MessageImage[]): Promise<void> {
    if (!images.length) return;
    const directory = await this.directory(roomId, false).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (directory) await Promise.all(images.map((image) => rm(this.location(directory, image), { force: true })));
  }

  async deleteRoom(roomId: string): Promise<void> {
    const directory = await this.directory(roomId, false).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}
