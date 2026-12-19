import type { IncomingMessage } from "node:http";
import { HttpError } from "../errors.js";

export const bindAddress = "127.0.0.1";
const loopbackHosts = [bindAddress, "localhost", "[::1]"];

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
