/**
 * Sending through the caller's session.
 *
 * The session stays the caller's: a run only sends through it, so the cookies
 * Cloudflare issues land in it.
 *
 * @module
 */

import type { Session } from "lkrequest-js";

import { CloudflareBrowserRequestError, CloudflareError } from "../errors.js";
import type { HeaderList } from "./headers.js";

/** Time limit of each browser-side request. */
const REQUEST_TIMEOUT_MS = 30_000;

/** What a browser-side request brought back. */
export class Reply {
  /** The HTTP status code. */
  readonly status: number;
  /** The response body, already decompressed. */
  readonly body: Uint8Array;
  /** The response headers by lowercase name, keeping the first of repeated ones. */
  readonly #headers: ReadonlyMap<string, string>;

  constructor(status: number, headers: ReadonlyMap<string, string>, body: Uint8Array) {
    this.status = status;
    this.#headers = headers;
    this.body = body;
  }

  /** The body as text, decoded leniently as UTF-8, byte order mark kept. */
  text(): string {
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(this.body);
  }

  /** One response header, by lowercase name. */
  header(name: string): string | undefined {
    return this.#headers.get(name);
  }
}

/**
 * Sends a GET through `session`. The status is not checked; the flow reads it
 * itself.
 *
 * @throws CloudflareBrowserRequestError when the request fails.
 */
export function get(
  session: Session,
  url: string,
  headers: HeaderList,
  signal: AbortSignal | undefined,
): Promise<Reply> {
  return send(session, "GET", url, headers, undefined, signal);
}

/**
 * Sends a POST with a text body through `session`. The status is not checked.
 *
 * @throws CloudflareBrowserRequestError when the request fails.
 */
export function post(
  session: Session,
  url: string,
  headers: HeaderList,
  body: string,
  signal: AbortSignal | undefined,
): Promise<Reply> {
  return send(session, "POST", url, headers, body, signal);
}

/**
 * Sends a request with the headers in the listed order, within the time
 * limit, and copies its response out.
 *
 * A Chrome preset's header order outranks the order headers are given in, and
 * would move every header it does not know (`cf-chl`, the full client hints)
 * behind the ones it does. Setting the list as the request's own header order
 * keeps the reference flow's order; anything the list leaves out, such as the
 * jar's cookies or an automatic content length, follows it.
 */
async function send(
  session: Session,
  method: "GET" | "POST",
  url: string,
  headers: HeaderList,
  body: string | undefined,
  signal: AbortSignal | undefined,
): Promise<Reply> {
  try {
    const response = await session.request(url, {
      method,
      headers,
      headerOrder: headers.map(([name]) => name),
      timeout: REQUEST_TIMEOUT_MS,
      ...(body === undefined ? {} : { body }),
      ...(signal === undefined ? {} : { signal }),
    });
    const received = new Map<string, string>();
    for (const [name, value] of response.headerList) {
      if (!received.has(name)) received.set(name, value);
    }
    return new Reply(response.status, received, await response.bytes());
  } catch (cause) {
    throw new CloudflareBrowserRequestError(`${method} ${url}`, { cause });
  }
}

/**
 * The cookies `session` holds for `url`, keeping the first of repeated names.
 *
 * @throws CloudflareError when the session cannot read them.
 */
export function cookies(session: Session, url: string): Record<string, string> {
  let held: ReturnType<Session["cookies"]["getAll"]>;
  try {
    held = session.cookies.getAll(url);
  } catch (cause) {
    throw new CloudflareError(`reading the session's cookies: ${messageOf(cause)}`, { cause });
  }
  const byName: Record<string, string> = {};
  for (const cookie of held) {
    if (Object.hasOwn(byName, cookie.name)) continue;
    // Defined rather than assigned, so a cookie named __proto__ stays a cookie.
    Object.defineProperty(byName, cookie.name, {
      value: cookie.value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return byName;
}

/** The message of a caught value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
