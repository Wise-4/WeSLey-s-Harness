import { STATUS_CODES, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { HttpError } from "../errors.js";

export const bindAddress = "127.0.0.1";
export const maxBodySize = 1024 * 1024;
const loopbackHosts = [bindAddress, "localhost", "[::1]"];

export type McpHandler = (token: string, request: IncomingMessage, response: ServerResponse) => Promise<void>;

export function validateRequest(request: IncomingMessage, port: number): URL {
  const host = request.headers.host?.toLowerCase();
  if (!host || !loopbackHosts.some((loopback) =>
    host === `${loopback}:${port}` || (port === 80 && host === loopback))) {
    throw new HttpError(403, "Host must name this loopback server");
  }
  const origin = new URL(`http://${host}`).origin;
  if (request.headers.origin !== undefined && request.headers.origin !== origin) {
    throw new HttpError(403, "Cross-origin requests are forbidden");
  }
  const path = request.url;
  if (!path?.startsWith("/") || path.startsWith("//")) throw new HttpError(400, "Invalid request target");
  const url = new URL(path, origin);
  if (url.origin !== origin) throw new HttpError(400, "Invalid request target");
  return url;
}

export function readJsonBody(request: IncomingMessage, limit = maxBodySize, allowEmpty = false): Promise<unknown> {
  const tooLarge = new HttpError(413, "JSON request body exceeds the size limit");
  if (Number(request.headers["content-length"]) > limit) {
    request.resume();
    return Promise.reject(tooLarge);
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    function onData(chunk: Buffer) {
      size += chunk.length;
      if (size > limit) {
        chunks.length = 0;
        request.off("data", onData);
        request.resume();
        reject(tooLarge);
        return;
      }
      chunks.push(chunk);
    }
    request.on("data", onData);
    request.once("error", reject);
    request.once("end", () => {
      if (size > limit) return;
      try {
        if (!size && allowEmpty) return resolve({});
        resolve(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size))));
      } catch {
        reject(new HttpError(400, "Invalid JSON request body"));
      }
    });
  });
}

export function respond(response: ServerResponse, status: number, value: unknown): true {
  const body = JSON.stringify(value ?? null);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...(status === 413 && { Connection: "close" }),
  });
  response.end(body);
  return true;
}

export function errorResponse(error: unknown): { status: number; error: string } {
  if (error instanceof HttpError) return { status: error.status, error: error.message };
  console.error(error);
  return { status: 500, error: "Internal server error" };
}

export function rejectUpgrade(socket: Duplex, status: number, error: string): void {
  const body = JSON.stringify({ error });
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\n` +
    `Content-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

export function pathSegments(url: URL): string[] {
  try {
    return url.pathname.split("/").slice(1).map(decodeURIComponent);
  } catch {
    throw new HttpError(400, "Malformed path encoding");
  }
}

export function httpString(value: unknown, field: string, maxBytes: number): string {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > maxBytes || /[\p{Cc}\ud800-\udfff]/u.test(value)) {
    throw new HttpError(400, `Invalid ${field}`);
  }
  return value;
}

export function httpNumber(value: string, field: string, minimum: number, maximum = Number.MAX_SAFE_INTEGER): number {
  const number = Number(value);
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw new HttpError(400, `Invalid ${field}`);
  }
  return number;
}
