import type { IncomingMessage } from "node:http";

/**
 * The gateway spends the user's credentials without asking for any, so loopback
 * alone is not a boundary: every web page the user visits can reach it too.
 */

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const MAX_BODY_BYTES = 64 * 1024 * 1024;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** How containers name the host machine; not a name public DNS can serve. */
const LOCAL_HOSTS = new Set([...LOOPBACK, "host.docker.internal"]);

export function rejectForeignCaller(req: IncomingMessage, boundHost: string): void {
  // A DNS-rebinding page is same-origin to the browser, so only Host betrays it.
  // Binding to another interface is an explicit choice to serve other names.
  const loopbackOnly = LOOPBACK.has(boundHost) || boundHost === "::1";
  if (loopbackOnly && !LOCAL_HOSTS.has(hostnameOf(`http://${req.headers.host}`) ?? "")) {
    throw new HttpError(403, "switchyard: unexpected Host header");
  }
  const origin = req.headers.origin;
  if (origin !== undefined && isWebPage(origin)) {
    throw new HttpError(403, "switchyard: requests from web pages are not allowed");
  }
}

/** Editor webviews use their own schemes; "null" is a sandboxed or local page. */
function isWebPage(origin: string): boolean {
  if (origin === "null") return true;
  return /^https?:/i.test(origin) && !LOOPBACK.has(hostnameOf(origin) ?? "");
}

function hostnameOf(url: string): string | undefined {
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

export function requireJson(req: IncomingMessage): void {
  if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
    throw new HttpError(415, "switchyard: content-type must be application/json");
  }
}

export async function readBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Keep the socket open on early exit so the 413 can still be delivered.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new HttpError(413, "switchyard: request body is too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}
