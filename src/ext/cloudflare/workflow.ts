/**
 * The Cloudflare workflows, following the reference flow `CloudFlare.py` (v0.2).
 *
 * The reference flow is one class in one file. This module is the same flow as
 * functions, under the same names and in the same order, so a new reference
 * version can be compared with it section by section. What the SDK adds stands
 * where the reference flow sets up its instance, after the response types:
 *
 * - {@link BrowserSession} sends every browser-side request through the
 *   caller's session, with the headers in exactly their order. Its `identity`
 *   holds what the reference flow keeps in `self.user_agent` and the other
 *   header fields.
 * - {@link CloudflareState} keeps what steps 1 and 10 named for the life of a
 *   client; the reference flow asks for both when it is built.
 * - {@link postToEz} runs a step through the client, and {@link requiredText}
 *   checks that its answer holds a field the next step needs.
 * - {@link isSitePath} keeps the addresses a challenge page names on the
 *   page's site, and {@link scrawlJsdPage} follows its redirect only within the
 *   site; the reference flow requests them wherever they point.
 *
 * The exported functions are the entry points. `json5.ts` stands in for the
 * reference flow's `json5` and `json.dumps`, and the WHATWG URL parser, with a
 * few string cuts, for its `urllib.parse`. `README.md` in this directory
 * describes the flows, and where they differ from the reference flow on
 * purpose.
 *
 * @module
 */

import { randomInt } from "node:crypto";

import { Decompress, ZstdErrorCode } from "fzstd";
import type { Session } from "lkrequest-js";

import type { CallOptions, EzCapSolverClient } from "../../client.js";
import { isApiError, TransportError } from "../../errors.js";
import type { CloudflareSolution } from "../../solutions.js";
import type {
  CloudflareJsdPage,
  CloudflareMainBody,
  CloudflareParams,
  CloudflareTurnstileScript,
  WithExtras,
} from "../../tasks.js";
import { sleep } from "../../transport.js";
import { CloudflareBrowserRequestError, CloudflareError } from "../errors.js";
import {
  compactJson,
  decodeString,
  Json5Error,
  type JsonValue,
  objectEnd,
  parseJson5,
} from "./json5.js";
import type {
  CloudflareBrowser,
  CloudflareClearance,
  CloudflareTurnstileOptions,
  CloudflareTurnstileToken,
} from "./types.js";

/**
 * What the reference flow's patterns mean by `\s`: Python's whitespace, which
 * is Unicode's White_Space and the separators U+001C to U+001F, as a character
 * class body. JavaScript's own `\s` differs from it, taking U+FEFF and leaving
 * out U+001C to U+001F and U+0085.
 */
const SPACE_CHARS =
  "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";

/** Compiles one of the patterns below, reading `\s` as Python does. */
function pattern(source: string, flags = ""): RegExp {
  return new RegExp(source.replaceAll(String.raw`\s`, `[${SPACE_CHARS}]`), flags);
}

/** The assignment of the challenge page's options object. */
const OPTIONS_START = pattern(String.raw`window\s*\.\s*_cf_chl_opt\s*=\s*`);
/**
 * A single- or double-quoted JavaScript string literal, escapes and line
 * continuations included.
 */
const JS_STRING = String.raw`'(?:\\(?:\r\n|[^])|[^'\\\r\n])*'|"(?:\\(?:\r\n|[^])|[^"\\\r\n])*"`;
/** The challenge script address the page loads, as `.src = '...'`. */
const SCRIPT_URL = pattern(String.raw`\.\s*src\s*=\s*(${JS_STRING})`, "g");
/** The path the page rewrites its address to while the challenge runs. */
const HISTORY = pattern(
  String.raw`\bhistory\s*\.\s*replaceState\s*\(\s*null\s*,\s*null\s*,\s*(${JS_STRING})`,
  "g",
);

/**
 * What follows a value that is only part of a larger expression: comments and
 * whitespace, then an operator, a member access, a call, or `in` /
 * `instanceof`. Anchored, as the reference flow's `match` is.
 */
const EXPRESSION_SUFFIX = pattern(
  String.raw`^(?:\s|//[^\r\n]*|/\*[^]*?\*/)*(?:[.(\[?:,+*/%<>=!&|^\x60-]|\b(?:in|instanceof)\b)`,
);
/**
 * Options a challenge page must carry, each as a non-empty string. `mdrd` may
 * be left out, but must be a string when it is there.
 */
const REQUIRED_OPTIONS = [
  "cvId",
  "cZone",
  "cType",
  "cRay",
  "cH",
  "cUPMDTk",
  "cFPWv",
  "cITimeS",
  "fa",
  "md",
] as const;

/** The challenge token inside `cUPMDTk`. */
const CHALLENGE_TOKEN = new RegExp(`__cf_chl_tk=[^${SPACE_CHARS}&]*`);
/**
 * The call a precursor challenge page computes some options with. Sticky, as
 * the reference flow's `match` at a position is.
 */
const PRECURSOR_BTOA = pattern(String.raw`btoa\s*\(\s*String\s*\(\s*(\d+)\s*\)\s*\)`, "y");
/** The `desc` parameter of a `Server-Timing` header. */
const SERVER_TIMING_DESC = /(?:^|;)[ \t]*desc[ \t]*=[ \t]*"([^"]*)"/i;
/** A letter, as Python's `str.isalpha()` reads one. */
const LETTER = /^\p{L}$/u;
/** A letter or a number, as Python's `str.isalnum()` reads one. */
const LETTER_OR_NUMBER = /^[\p{L}\p{N}]$/u;

/**
 * Replaces each `btoa(String(<digits>))` outside strings and comments by its
 * result (`_replace_precursor_btoa`).
 *
 * A precursor challenge page computes some options with that call, which a
 * static reader cannot run. Each call becomes the JSON string it evaluates to,
 * the base64 of the digits, so the options read as before. Strings and
 * comments are copied unchanged, and a number beyond `Number.MAX_SAFE_INTEGER`
 * is left as it is. Unlike Python, so is a number written in digits other than
 * ASCII ones.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: it follows the reference flow's _replace_precursor_btoa statement for statement
function replacePrecursorBtoa(source: string): string {
  let output = "";
  let index = 0;
  let previous: string | undefined;
  while (index < source.length) {
    const character = String.fromCodePoint(source.codePointAt(index) ?? 0);
    // A string literal: copy it through its closing quote, escapes included.
    if (character === "'" || character === '"') {
      let end = index + 1;
      while (end < source.length) {
        const current = source[end];
        end += 1;
        if (current === "\\" && end < source.length) {
          end += 1;
          continue;
        }
        if (current === character) break;
      }
      output += source.slice(index, end);
      previous = characterBefore(source, end);
      index = end;
      continue;
    }
    // A line comment: copy it through the end of its line.
    if (source.startsWith("//", index)) {
      const lineEnd = source.indexOf("\n", index);
      if (lineEnd < 0) {
        output += source.slice(index);
        break;
      }
      output += source.slice(index, lineEnd + 1);
      index = lineEnd + 1;
      previous = "\n";
      continue;
    }
    // A block comment: copy it through its closing "*/".
    if (source.startsWith("/*", index)) {
      const commentEnd = source.indexOf("*/", index + 2);
      if (commentEnd < 0) {
        output += source.slice(index);
        break;
      }
      output += source.slice(index, commentEnd + 2);
      index = commentEnd + 2;
      previous = "/";
      continue;
    }
    // The call can only start where an identifier does. Python reads the
    // character before the first one as "", which counts as "_$".
    const startsIdentifier = LETTER.test(character) || character === "_" || character === "$";
    const afterIdentifier =
      previous === undefined ||
      LETTER_OR_NUMBER.test(previous) ||
      previous === "_" ||
      previous === "$";
    if (startsIdentifier && !afterIdentifier) {
      PRECURSOR_BTOA.lastIndex = index;
      const digits = PRECURSOR_BTOA.exec(source)?.[1];
      // Number.MAX_SAFE_INTEGER, the largest integer JavaScript holds exactly.
      if (digits !== undefined && BigInt(digits) <= 9007199254740991n) {
        output += JSON.stringify(Buffer.from(String(BigInt(digits)), "utf8").toString("base64"));
        index = PRECURSOR_BTOA.lastIndex;
        previous = ")";
        continue;
      }
    }
    output += character;
    index += character.length;
    previous = character;
  }
  return output;
}

/** The character that ends at `end` in `text`, a surrogate pair whole. */
function characterBefore(text: string, end: number): string | undefined {
  const last = text.codePointAt(end - 1);
  if (last === undefined) return undefined;
  const pair = end >= 2 ? text.codePointAt(end - 2) : undefined;
  if (last >= 0xdc00 && last <= 0xdfff && pair !== undefined && pair > 0xffff) {
    return String.fromCodePoint(pair);
  }
  return String.fromCodePoint(last);
}

// ChallengeResponse is CloudflareMainBody in the task model: steps 2, 3, 4 and
// 9 take it.

/** What step 2 returns. */
interface FirstScriptResponse {
  /** The `payload` of step 2, for steps 3, 8 and 9. */
  readonly payload: unknown;
  /** Where the page's flow payloads are posted. */
  readonly firstFlowUrl: string;
  /** The first payload to post there. */
  readonly encodePayload: string;
}

/** What step 3 returns. */
interface FirstFlowResponse {
  /** The `payload` of step 3, for steps 4 and 8. */
  readonly payload: unknown;
  /** The Turnstile page the challenge page embeds; empty when it embeds none. */
  readonly turnPageUrl: string;
}

// TurnstileScriptResponse is CloudflareTurnstileScript in the task model:
// steps 5 and 7 take it.

/** What step 5 returns: its payload, and the three addresses to probe. */
interface TurnstileFirstFlowResponse {
  /** The `payload` of step 5, for step 6. */
  readonly payload: unknown;
  /** Where the token probe goes. */
  readonly tokenUrl: string;
  /** Where the status probe goes. */
  readonly statusUrl: string;
  /** Where the probe image is. */
  readonly pngUrl: string;
}

/** What the image probe found (`get_png`). */
interface PngResponse {
  /** The image, base64-encoded. */
  readonly pngBase64: string;
  /** The `desc` of the image's `Server-Timing` header; empty when it has none. */
  readonly serverTimingDesc: string;
}

/** What step 6 returns. */
interface BigArrayPayloadResponse {
  /** The `payload` of step 6, for steps 7 and 8. */
  readonly payload: unknown;
  /** The big-array payload to post. */
  readonly encodePayload: string;
}

// EncodedPayloadResponse is the string of its encodePayload, as steps 7, 8 and
// 9 return it. JsdPageResponse is CloudflareJsdPage in the task model: step 11
// takes it.

/** What step 11 returns. */
interface JsdPayloadResponse {
  /** Where to post the submission. */
  readonly finallyUrl: string;
  /** The submission. */
  readonly encodePayload: string;
}

// The reference flow's CloudFlare instance holds the client key and the API
// address (the client here), what steps 1 and 10 named (CloudflareState) and
// the header fields every request sends (the identity of BrowserSession).

/**
 * One kept answer. It travels in this box so that a run can later drop the
 * answer it was given, and only that one: the Turnstile version is a string,
 * and comparing strings would also drop an equal answer another run just
 * fetched.
 */
interface KeptAnswer<T> {
  readonly value: T;
}

/** One answer of the service: fetched on first use, kept until a step reports it retired. */
class Kept<T> {
  /** The answer, or `undefined` before the first fetch, after a failed one, and after a discard. */
  #answer: KeptAnswer<T> | undefined;
  /** Settles when the caller before the last one to arrive has finished with the answer. */
  #queue: Promise<void> = Promise.resolve();

  /**
   * The kept answer, or the one `fetch` returns when there is none.
   *
   * Callers take turns, so callers arriving while `fetch` runs wait for its
   * answer instead of paying for one of their own. A failed fetch keeps
   * nothing, and the next caller fetches again.
   *
   * @throws TransportError, named after `waiting`, when `signal` aborts
   *   before this caller's turn.
   * @throws Whatever `fetch` throws.
   */
  async get(
    fetch: () => Promise<T>,
    signal: AbortSignal | undefined,
    waiting: string,
  ): Promise<KeptAnswer<T>> {
    const release = await this.#turn(signal, waiting);
    try {
      this.#answer ??= { value: await fetch() };
      return this.#answer;
    } finally {
      release();
    }
  }

  /**
   * Drops `retired`, which a step reported no longer supported, so the next
   * {@link Kept.get} fetches a replacement.
   *
   * A replacement another run already fetched is kept, so runs that ran into
   * the same retired answer together pay for one new one. Nothing awaits
   * between the check and the drop, so no other run can step in between.
   */
  discard(retired: KeptAnswer<T>): void {
    if (this.#answer === retired) this.#answer = undefined;
  }

  /** Waits for this caller's turn, and returns what ends it. */
  async #turn(signal: AbortSignal | undefined, waiting: string): Promise<() => void> {
    let release = (): void => {};
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const before = this.#queue;
    this.#queue = before.then(() => mine);
    try {
      await untilAborted(before, signal, waiting);
    } catch (error) {
      // The callers after this one still get their turn.
      release();
      throw error;
    }
    return release;
  }
}

/** Waits for `waited`, or fails with a `TransportError` when `signal` aborts first. */
function untilAborted(
  waited: Promise<void>,
  signal: AbortSignal | undefined,
  operation: string,
): Promise<void> {
  if (signal === undefined) return waited;
  const aborted = () => new TransportError(operation, { cause: signal.reason });
  if (signal.aborted) return Promise.reject(aborted());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(aborted());
    signal.addEventListener("abort", onAbort, { once: true });
    void waited.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

/** What the Cloudflare workflows keep for one client. */
interface CloudflareState {
  /** The browser to present, from step 1. */
  readonly browser: Kept<CloudflareBrowser>;
  /** The Turnstile version (`now_version`) standalone widgets load, from step 10. */
  readonly turnstileVersion: Kept<string>;
}

/** The state of every client the workflows ran with, released with the client. */
const states = new WeakMap<EzCapSolverClient, CloudflareState>();

/** What the Cloudflare workflows keep for `client`, created on first use. */
function stateOf(client: EzCapSolverClient): CloudflareState {
  let state = states.get(client);
  if (state === undefined) {
    state = { browser: new Kept(), turnstileVersion: new Kept() };
    states.set(client, state);
  }
  return state;
}

/** What a browser-side request brought back. */
class Reply {
  /** The HTTP status code. */
  readonly status: number;
  /** The response headers, in the order lkrequest-js reports them. */
  readonly headerList: ReadonlyArray<readonly [string, string]>;
  /** The response body, already decompressed when `Content-Encoding` declares it. */
  readonly body: Uint8Array;

  constructor(
    status: number,
    headerList: ReadonlyArray<readonly [string, string]>,
    body: Uint8Array,
  ) {
    this.status = status;
    this.headerList = headerList;
    this.body = body;
  }

  /** The body as text, decoded leniently as UTF-8, byte order mark kept (`response.text()`). */
  text(): string {
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(this.body);
  }

  /**
   * One response header, by lowercase name (`response.headers.get(name)`): the
   * first of repeated ones, and an empty string for a value that is not visible
   * ASCII, as lkrequest's Python binding reads them.
   */
  header(name: string): string | undefined {
    const found = this.headerList.find(([key]) => key === name);
    return found === undefined ? undefined : asciiValue(found[1]);
  }
}

/** A header value as lkrequest's Python binding reads it: an empty string unless it is visible ASCII. */
function asciiValue(value: string): string {
  return /^[\t\x20-\x7e]*$/.test(value) ? value : "";
}

/** The caller's session, and the browser identity every request presents. */
class BrowserSession {
  /** The client of the run, whose logger the requests log to. */
  readonly client: EzCapSolverClient;
  /** The caller's session; it stays open, because it belongs to the caller. */
  readonly #session: Session;
  /** The browser every request presents, in the box it is kept in. */
  readonly kept: KeptAnswer<CloudflareBrowser>;
  /** Ends the run when it aborts. */
  readonly signal: AbortSignal | undefined;

  constructor(
    client: EzCapSolverClient,
    session: Session,
    kept: KeptAnswer<CloudflareBrowser>,
    signal: AbortSignal | undefined,
  ) {
    this.client = client;
    this.#session = session;
    this.kept = kept;
    this.signal = signal;
  }

  /** The browser every request presents. */
  get identity(): CloudflareBrowser {
    return this.kept.value;
  }

  /** Sends a GET with `headers`, in their order. The status is not checked. */
  get(url: string, headers: Readonly<Record<string, string>>): Promise<Reply> {
    return this.#send("GET", url, headers, undefined);
  }

  /** Sends a POST of `body` with `headers`, in their order. The status is not checked. */
  post(url: string, headers: Readonly<Record<string, string>>, body: Uint8Array): Promise<Reply> {
    return this.#send("POST", url, headers, body);
  }

  /**
   * The cookies the session holds for `url`; the first of a name wins.
   *
   * @throws CloudflareError when the session cannot read them.
   */
  cookies(url: string): Record<string, string> {
    let held: ReturnType<Session["cookies"]["getAll"]>;
    try {
      held = this.#session.cookies.getAll(url);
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

  /**
   * Sends a request with its headers in exactly the given order, within 30
   * seconds, and copies its response out.
   *
   * A Chrome preset has a header order of its own, which moves every header it
   * does not know (`cf-chl`, the full client hints) behind the ones it does, so
   * each request passes its own order; anything the list leaves out, such as
   * the jar's cookies, follows it.
   *
   * @throws CloudflareBrowserRequestError when the request fails.
   */
  async #send(
    method: "GET" | "POST",
    url: string,
    headers: Readonly<Record<string, string>>,
    body: Uint8Array | undefined,
  ): Promise<Reply> {
    try {
      const response = await this.#session.request(url, {
        method,
        headers: Object.entries(headers),
        headerOrder: Object.keys(headers),
        timeout: 30_000,
        ...(body === undefined ? {} : { body }),
        ...(this.signal === undefined ? {} : { signal: this.signal }),
      });
      return new Reply(response.status, response.headerList, await response.bytes());
    } catch (cause) {
      throw new CloudflareBrowserRequestError(`${method} ${url}`, { cause });
    }
  }
}

/** The error of a request answered with the status 0, which the reference flow reads as a failed proxy. */
function proxyError(method: string, url: string): CloudflareBrowserRequestError {
  return new CloudflareBrowserRequestError(`${method} ${url}`, {
    cause: "proxy error (status 0)",
  });
}

/**
 * The browser the Cloudflare workflows of `client` present, asking step 1 the
 * first time.
 *
 * Step 1 runs once per client; later calls return the same browser until a
 * workflow reports it retired. Fetch the page with these headers, through a
 * session whose TLS fingerprint is that of the same Chrome version.
 *
 * @throws CloudflareError when step 1 answers without a field of the browser,
 *   which is then not kept, so the next call asks again.
 * @throws Any error of the API call, as from
 *   {@link EzCapSolverClient.syncSolveCloudFlareTaskProxyless}.
 */
export async function cloudflareBrowser(
  client: EzCapSolverClient,
  options: CallOptions = {},
): Promise<CloudflareBrowser> {
  return (await keptBrowser(client, options.signal)).value;
}

/**
 * The kept browser, running step 1 when there is none yet. It comes in the box
 * it is kept in, so a run that finds it retired drops exactly the one it used.
 */
function keptBrowser(
  client: EzCapSolverClient,
  signal: AbortSignal | undefined,
): Promise<KeptAnswer<CloudflareBrowser>> {
  return stateOf(client).browser.get(
    () => getSupportUaVersion(client, signal),
    signal,
    "waiting for cloudflare step 1",
  );
}

/** The kept Turnstile version, running step 10 when there is none yet. */
function keptTurnstileVersion(
  client: EzCapSolverClient,
  signal: AbortSignal | undefined,
): Promise<KeptAnswer<string>> {
  return stateOf(client).turnstileVersion.get(
    () => getSupportVersion(client, signal),
    signal,
    "waiting for cloudflare step 10",
  );
}

/**
 * Drops the browser a step refused, and asks step 1 for a new one at once
 * (`self.get_support_ua_version()`).
 *
 * The session belongs to the caller, so the run itself is not retried: the
 * caller builds a session for the new browser, which the next
 * {@link cloudflareBrowser} returns without another step 1.
 */
async function renewBrowser(
  client: EzCapSolverClient,
  retired: KeptAnswer<CloudflareBrowser>,
  signal: AbortSignal | undefined,
): Promise<void> {
  stateOf(client).browser.discard(retired);
  client.logger?.warn?.(
    { userAgent: retired.value.userAgent },
    "the service no longer supports the cloudflare browser; asking step 1 for a new one",
  );
  await keptBrowser(client, signal);
}

/**
 * Drops the Turnstile version step 4 refused, and asks step 10 for a new one at
 * once (`self.get_support_version()`). The run is not retried; the next one
 * loads the widget at the new version.
 */
async function renewTurnstileVersion(
  client: EzCapSolverClient,
  retired: KeptAnswer<string>,
  signal: AbortSignal | undefined,
): Promise<void> {
  stateOf(client).turnstileVersion.discard(retired);
  client.logger?.warn?.(
    { nowVersion: retired.value },
    "the service no longer supports the Turnstile version; asking step 10 for a new one",
  );
  await keptTurnstileVersion(client, signal);
}

/** Step 1: the browser identity the service supports (`get_support_ua_version`). */
async function getSupportUaVersion(
  client: EzCapSolverClient,
  signal: AbortSignal | undefined,
): Promise<CloudflareBrowser> {
  const uaSolution = await postToEz(client, { step: 1 }, signal);
  const browser: CloudflareBrowser = Object.freeze({
    userAgent: requiredText(uaSolution.user_agent, 1, "user_agent"),
    secChUa: requiredText(uaSolution.sec_ch_ua, 1, "sec_ch_ua"),
    secChUaFullVersion: requiredText(
      uaSolution.sec_ch_ua_full_version,
      1,
      "sec_ch_ua_full_version",
    ),
    secChUaFullVersionList: requiredText(
      uaSolution.sec_ch_ua_full_version_list,
      1,
      "sec_ch_ua_full_version_list",
    ),
    acceptLanguage: requiredText(uaSolution.accept_language, 1, "accept_language"),
    secChUaPlatformVersion: requiredText(
      uaSolution.sec_ch_ua_platform_version,
      1,
      "sec_ch_ua_platform_version",
    ),
  });
  client.logger?.info?.(
    { userAgent: browser.userAgent },
    "cloudflare step 1 named the browser to present; later runs reuse it",
  );
  return browser;
}

/** Step 10: the Turnstile version the service supports (`get_support_version`). */
async function getSupportVersion(
  client: EzCapSolverClient,
  signal: AbortSignal | undefined,
): Promise<string> {
  const versionSolution = await postToEz(client, { step: 10 }, signal);
  const nowVersion = requiredText(versionSolution.now_version, 10, "now_version");
  client.logger?.info?.(
    { nowVersion },
    "cloudflare step 10 named the Turnstile version; later runs reuse it",
  );
  return nowVersion;
}

/**
 * Runs one step and returns its answer (`post_to_ez`).
 *
 * A failed step is logged with its number, because the error does not say
 * which step it came from, and then thrown as it is.
 */
async function postToEz(
  client: EzCapSolverClient,
  params: WithExtras<CloudflareParams>,
  signal: AbortSignal | undefined,
): Promise<CloudflareSolution> {
  client.logger?.debug?.({ step: params.step }, "running a cloudflare step");
  try {
    return (await client.syncSolveCloudFlareTaskProxyless(params, { signal })).solution;
  } catch (error) {
    client.logger?.warn?.({ step: params.step, error: messageOf(error) }, "cloudflare step failed");
    throw error;
  }
}

/**
 * A text field of a step's answer that the flow needs. `field` is the field's
 * name on the wire, which the error names when the step left it out.
 */
function requiredText(value: unknown, step: number, field: string): string {
  if (typeof value !== "string") throw missing(step, field);
  return value;
}

/** An opaque payload of a step's answer that the next step takes back. */
function requiredJson(value: unknown, step: number, field: string): unknown {
  if (value === undefined || value === null) throw missing(step, field);
  return value;
}

/** The error for a field the next step needs that a step left out. */
function missing(step: number, field: string): CloudflareError {
  return new CloudflareError(`step ${step} returned no \`${field}\``);
}

/** Whether `error` is the service refusing a step with error code `code`. */
function hasErrorCode(error: unknown, code: string): boolean {
  return isApiError(error) && error.errorCode === code;
}

/** The error about a page the flow cannot read. */
function pageError(detail: string): CloudflareError {
  return new CloudflareError(`challenge page: ${detail}`);
}

/**
 * Whether an address a challenge page names is a path on the page's own site.
 *
 * The flow appends both addresses to the site as text, so each must start with
 * a single `/`. Anything else moves the address off the site: `@host` turns the
 * site into userinfo, `.suffix` or `suffix` extends its host, and `:port`
 * changes its port. A leading `//` or `/\` would name another host to any URL
 * resolver, such as a browser's, and so would one hidden behind a tab or a
 * newline, which URL parsers drop.
 */
function isSitePath(address: string): boolean {
  return (
    address.startsWith("/") &&
    !address.startsWith("//") &&
    !address.startsWith("/\\") &&
    !/[\t\n\r]/.test(address)
  );
}

/**
 * Reads a challenge page into the `main_body` the steps take
 * (`scrape_5s_first_page`).
 *
 * Every rule follows the reference flow, so the same pages pass and fail. The
 * page assigns its options as a JavaScript object literal, which is read as the
 * reference flow's `json5` reads it, stopping where the object ends.
 * `domainFull` is the page address; the history path is appended to its
 * origin.
 *
 * @throws CloudflareError naming what the page lacks.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: it follows the reference flow's scrape_5s_first_page statement for statement
function scrape5sFirstPage(html: string, domainFull: string): CloudflareMainBody {
  if (!html.includes("cf_chl_rt_tk")) throw pageError("no 5-second challenge found");
  const optionsMatch = OPTIONS_START.exec(html);
  if (optionsMatch === null) throw pageError("`window._cf_chl_opt` not found");
  const rest = html.slice(optionsMatch.index + optionsMatch[0].length);
  const scriptEnd = rest.indexOf("</script>");
  const script = replacePrecursorBtoa(scriptEnd < 0 ? rest : rest.slice(0, scriptEnd));
  const optionsEnd = objectEnd(script);
  if (optionsEnd === undefined) throw pageError("`window._cf_chl_opt` is not a closed object");
  let options: JsonValue;
  try {
    options = parseJson5(script.slice(0, optionsEnd));
  } catch (error) {
    if (!(error instanceof Json5Error)) throw error;
    throw pageError(`\`window._cf_chl_opt\` is not a static object: ${error.message}`);
  }
  if (options.kind !== "object") {
    throw pageError("`window._cf_chl_opt` is not a static object: not an object");
  }
  if (EXPRESSION_SUFFIX.test(script.slice(optionsEnd))) {
    throw pageError("`window._cf_chl_opt` is part of an expression, not a static object");
  }
  const members = options.members;
  for (const key of REQUIRED_OPTIONS) requiredOption(members, key);
  const mdrd = members.get("mdrd");
  if (mdrd !== undefined && mdrd.kind !== "string") {
    throw pageError("option `mdrd` is not a string");
  }

  // The first string literal `addressPattern` captures after the options
  // object. The search starts at `optionsEnd` inside the whole script rather
  // than in a slice, so a word boundary there still sees the text before it.
  // The address must be a path on the page's own site; see `isSitePath`.
  const readAddress = (addressPattern: RegExp, what: string): string => {
    addressPattern.lastIndex = optionsEnd;
    const literal = addressPattern.exec(script)?.[1];
    if (literal === undefined) throw pageError(`${what} not found`);
    let address: string;
    try {
      address = decodeString(literal);
    } catch (error) {
      if (!(error instanceof Json5Error)) throw error;
      throw pageError(`${what} cannot be read: ${error.message}`);
    }
    if (address === "") throw pageError(`${what} is empty`);
    if (!isSitePath(address)) throw pageError(`${what} is not a path on the site`);
    return address;
  };
  const scriptUrl = readAddress(SCRIPT_URL, "challenge script address");
  const historyPath = readAddress(HISTORY, "history path");
  const tokenStart = historyPath.indexOf("cf_chl_rt_tk=");
  const token =
    tokenStart < 0
      ? ""
      : (historyPath.slice(tokenStart + "cf_chl_rt_tk=".length).split(/[&#]/, 1)[0] ?? "");
  if (token === "") throw pageError("the history path has no `cf_chl_rt_tk` token");

  // The page's scheme://host[:port], serialised the way a browser does: the
  // host IDNA-encoded, an IPv6 host in brackets, the scheme's default port left
  // out. That is the WHATWG origin, for the same five schemes.
  let pageUrl: URL;
  try {
    pageUrl = new URL(domainFull);
  } catch (error) {
    throw pageError(`the page address \`${domainFull}\` is not a valid URL: ${messageOf(error)}`);
  }
  if (
    !["http:", "https:", "ws:", "wss:", "ftp:"].includes(pageUrl.protocol) ||
    pageUrl.hostname === ""
  ) {
    throw pageError(`the page address \`${domainFull}\` is not a usable URL`);
  }
  const origin = pageUrl.origin;

  let payloadJson: string;
  try {
    payloadJson = compactJson(options);
  } catch (error) {
    if (!(error instanceof Json5Error)) throw error;
    throw pageError(`\`window._cf_chl_opt\` cannot be re-encoded: ${error.message}`);
  }
  return {
    payload: Buffer.from(payloadJson, "utf8").toString("base64"),
    url: scriptUrl,
    cH: requiredOption(members, "cH"),
    cUPMDTk: requiredOption(members, "cUPMDTk"),
    concat_historyReplaceState: origin + historyPath,
  };
}

/** The value of an option the page must carry as a non-empty string. */
function requiredOption(options: ReadonlyMap<string, JsonValue>, key: string): string {
  const value = options.get(key);
  if (value?.kind !== "string" || value.value === "") {
    throw pageError(`option \`${key}\` is missing or is not a non-empty string`);
  }
  return value.value;
}

/**
 * Reads the page's parameters and loads its script (`scrawl_jsd_page`).
 *
 * The parameters are read by fixed markers rather than a parser, as the
 * reference flow does, so the same pages pass and fail. `main.js` answers with
 * a redirect to the script itself, which is followed when it stays on the
 * page's site. `domain` is the page's `scheme://netloc`.
 *
 * @throws CloudflareError naming what the page lacks.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: it follows the reference flow's scrawl_jsd_page statement for statement
async function scrawlJsdPage(
  session: BrowserSession,
  pageHtml: string,
  domain: string,
  isPrecursor: boolean,
): Promise<CloudflareJsdPage> {
  const paramsStart = pageHtml.indexOf("window.__CF$cv$params={");
  const paramsSource =
    paramsStart < 0 ? "" : pageHtml.slice(paramsStart + "window.__CF$cv$params={".length);
  const objectClose = paramsSource.indexOf("}");
  if (paramsStart < 0 || objectClose < 0) {
    throw pageError("JSD page: the `__CF$cv$params` assignment is missing");
  }
  const paramsObject = paramsSource.slice(0, objectClose);
  const rQuote = paramsObject.startsWith("r:'") ? paramsObject.indexOf("'", 3) : -1;
  const paramsR = rQuote < 0 ? "" : paramsObject.slice(3, rQuote);
  if (paramsR === "") throw pageError("JSD page: `r` is missing or empty");
  let paramsT = "";
  const tStart = paramsObject.indexOf(",t:");
  if (tStart >= 0) {
    const tQuote = paramsObject.startsWith("'", tStart + 3)
      ? paramsObject.indexOf("'", tStart + 4)
      : -1;
    if (tQuote < 0) throw pageError("JSD page: `t` must be a quoted string");
    paramsT = paramsObject.slice(tStart + 4, tQuote);
  }
  const paramsApi = paramsObject.includes(",api:");

  const scriptKind = isPrecursor ? "precursor" : "jsd";
  const mainJsUrl = `${domain}/cdn-cgi/challenge-platform/scripts/${scriptKind}/main.js?${new URLSearchParams({ ray: paramsR })}`;
  const identity = session.identity;
  const headers = {
    "sec-ch-ua-platform": '"Windows"',
    "user-agent": identity.userAgent,
    "sec-ch-ua": identity.secChUa,
    "sec-ch-ua-mobile": "?0",
    accept: "*/*",
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "no-cors",
    "sec-fetch-dest": "script",
    "accept-encoding": "gzip, deflate, br, zstd",
    "accept-language": identity.acceptLanguage,
  };

  // Loads one of the two scripts with `headers`. A status of 0 means the proxy
  // failed, which ends the run.
  const getScriptResponse = async (requestUrl: string): Promise<Reply> => {
    const scriptResponse = await session.get(requestUrl, headers);
    if (scriptResponse.status === 0) {
      session.client.logger?.debug?.(
        { url: requestUrl, body: scriptResponse.text() },
        "the proxy failed",
      );
      throw proxyError("GET", requestUrl);
    }
    return scriptResponse;
  };

  const response = await getScriptResponse(mainJsUrl);
  if (response.status !== 302) {
    throw new CloudflareError(
      `the ${scriptKind} script answered ${response.status} instead of a redirect`,
    );
  }

  const location = response.header("location");
  if (location === undefined || location === "") {
    throw new CloudflareError(`the ${scriptKind} script redirect has no location`);
  }
  let redirectUrl: URL;
  try {
    redirectUrl = new URL(location, mainJsUrl);
  } catch (error) {
    throw new CloudflareError(
      `the ${scriptKind} script redirect \`${location}\` is not a valid URL: ${messageOf(error)}`,
    );
  }
  // Follow only a redirect that stays on the page's site: one anywhere else
  // could aim the session at any host, internal ones included, and hand what
  // answers to step 11. The session gets the address as this parser writes
  // it, so it goes where the origin says.
  if (redirectUrl.origin !== new URL(mainJsUrl).origin) {
    throw new CloudflareError(`the ${scriptKind} script redirects off the site's origin`);
  }
  const redirectedResponse = await getScriptResponse(redirectUrl.href);
  return {
    params_r: paramsR,
    params_t: paramsT,
    params_api: paramsApi,
    script_text: Buffer.from(redirectedResponse.text(), "utf8").toString("base64"),
  };
}

/**
 * The per-load segment of a Turnstile page address (`GenTurnstileRandomValue`):
 * five characters drawn from `[a-z0-9]`.
 */
function genTurnstileRandomValue(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let value = "";
  for (let index = 0; index < 5; index++) value += alphabet[randomInt(alphabet.length)];
  return value;
}

/** Python's `random.randint(low, high)`: an integer from `low` to `high`, both included. */
function randint(low: number, high: number): number {
  return randomInt(low, high + 1);
}

/**
 * Gives an address `/` as its path when it has none (`fix_url_path`).
 *
 * `https://example.com` becomes `https://example.com/`, and
 * `https://example.com?a=1` becomes `https://example.com/?a=1`.
 */
function fixUrlPath(url: string): string {
  const protocolEnd = url.indexOf("://");
  if (protocolEnd < 0) return url;
  const authorityStart = protocolEnd + 3;
  const authorityEnd = authorityEndOf(url, authorityStart);
  if (authorityEnd > authorityStart && url[authorityEnd] !== "/") {
    return `${url.slice(0, authorityEnd)}/${url.slice(authorityEnd)}`;
  }
  return url;
}

/** Where the authority that starts at `start` ends: the first "/", "?" or "#", or the end. */
function authorityEndOf(url: string, start: number): number {
  let end = url.length;
  for (const separator of ["/", "?", "#"]) {
    const position = url.indexOf(separator, start);
    if (position >= 0 && position < end) end = position;
  }
  return end;
}

/**
 * The `scheme://netloc` of an address, as the reference flow's `urlsplit`
 * splits a usual one: the scheme lowercased, the authority as written.
 */
function domainOf(url: string): string {
  const protocolEnd = url.indexOf("://");
  if (protocolEnd < 0) return "://";
  const authorityStart = protocolEnd + 3;
  const authority = url.slice(authorityStart, authorityEndOf(url, authorityStart));
  return `${url.slice(0, protocolEnd).toLowerCase()}://${authority}`;
}

/**
 * Clears the Cloudflare challenge on a page you fetched, through your session.
 *
 * Prepare the session and the page first:
 *
 * 1. {@link cloudflareBrowser} names the browser to present.
 * 2. Build `session` from your own lkrequest-js client, with the TLS
 *    fingerprint of that browser's Chrome version, through your proxy and
 *    with `redirect: "manual"`: the flows read some redirects themselves.
 * 3. Fetch the page through `session`, sending that browser's headers.
 *
 * A page without a challenge resolves to `undefined` at once. A challenge page
 * runs steps 2 to 9, fetching and posting what each step names, then submits
 * the final form back to the page; when the page answers that with a precursor
 * challenge, the steps run once more on it. A JSD or precursor challenge loads
 * its script, runs step 11 and posts what it returns. Every request goes
 * through `session`, which stays open, so the cookies Cloudflare issues land
 * in it: keep using it for the site.
 *
 * Every step is a `CloudFlareTaskProxyless` task on the synchronous endpoint,
 * so a run costs 7 or 8 tasks for a challenge page (step 7 runs only when
 * Cloudflare asks for a click), 4 when the page embeds no Turnstile, twice
 * that for a precursor challenge, or 1 for a JSD challenge. Step 2 or 11
 * answering `Cloudflare_UA_NOT_SUPPORTED` means the service has retired the
 * browser: step 1 is asked for a new one at once, the error is thrown, and
 * {@link cloudflareBrowser} returns the new browser. Build a session for it,
 * fetch the page again and call this again.
 *
 * ```ts
 * import { cloudflareBrowser, solveCloudflareChallenge } from "ezcapsolver-js/ext";
 *
 * const browser = await cloudflareBrowser(client);
 * // ... fetch the page through session with browser's headers ...
 * const clearance = await solveCloudflareChallenge(client, session, websiteURL, html);
 * ```
 *
 * @throws CloudflareError when the run cannot go on: an unusable `websiteURL`,
 *   a page or a step answer missing what the next step needs, a page or script
 *   redirect pointing off the site, or a submission Cloudflare did not accept.
 * @throws CloudflareBrowserRequestError when a request through `session`
 *   fails.
 * @throws Any error of the API calls, as from
 *   {@link EzCapSolverClient.syncSolveCloudFlareTaskProxyless}: a retired
 *   browser comes back as an `ApiError` with the code
 *   `Cloudflare_UA_NOT_SUPPORTED`. Aborting `options.signal` ends the run.
 */
export async function solveCloudflareChallenge(
  client: EzCapSolverClient,
  session: Session,
  websiteURL: string,
  html: string,
  options: CallOptions = {},
): Promise<CloudflareClearance | undefined> {
  requireSession(session);
  const domainFull = fixUrlPath(websiteURL);
  const domain = domainOf(domainFull);

  if (!html.includes("cf_chl_rt_tk") && !html.includes("__CF$cv$params=")) {
    client.logger?.info?.({}, "cloudflare did not challenge the page");
    return undefined;
  }
  const kept = await keptBrowser(client, options.signal);
  const browser = new BrowserSession(client, session, kept, options.signal);
  const clearance = html.includes("cf_chl_rt_tk")
    ? await solveNormalChallenge(client, browser, html, domainFull, domain)
    : await solveJsd(client, browser, html, domainFull, domain);
  client.logger?.info?.(
    { cookies: Object.keys(clearance.cookies).length },
    "cloudflare challenge passed",
  );
  return clearance;
}

/**
 * Clears a JSD or precursor page (`solve_jsd`).
 *
 * In order:
 *
 * 1. Read `window.__CF$cv$params` from the page and load its script
 *    (`scrawl_jsd_page`).
 * 2. Step 11 reads the script and returns the submission and where to post it.
 * 3. Post the submission. A 200 means the session now holds the clearance
 *    cookies.
 *
 * When step 11 refuses the browser, step 1 is asked for a new one before the
 * error is thrown, as the reference flow does.
 */
async function solveJsd(
  client: EzCapSolverClient,
  session: BrowserSession,
  page: string,
  domainFull: string,
  domain: string,
): Promise<CloudflareClearance> {
  const isPrecursor = page.includes("/scripts/precursor");
  const jsdPage = await scrawlJsdPage(session, page, domain, isPrecursor);

  let jsdSolution: CloudflareSolution;
  try {
    jsdSolution = await postToEz(
      client,
      {
        step: 11,
        sec_ch_ua_full_version: session.identity.secChUaFullVersion,
        jsd_page: jsdPage,
        websiteURL: domainFull,
        is_precursor: isPrecursor,
      },
      session.signal,
    );
  } catch (error) {
    if (hasErrorCode(error, "Cloudflare_UA_NOT_SUPPORTED")) {
      await renewBrowser(client, session.kept, session.signal);
    }
    throw error;
  }

  const jsdPayload: JsdPayloadResponse = {
    finallyUrl: requiredText(jsdSolution.finally_url, 11, "finally_url"),
    encodePayload: requiredText(jsdSolution.encodePayload, 11, "encodePayload"),
  };
  const identity = session.identity;
  const headers = {
    "sec-ch-ua-platform": '"Windows"',
    "user-agent": identity.userAgent,
    "sec-ch-ua": identity.secChUa,
    "content-type": "text/plain;charset=UTF-8",
    "sec-ch-ua-mobile": "?0",
    accept: "*/*",
    origin: domain,
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty",
    "accept-encoding": "gzip, deflate, br, zstd",
    "accept-language": identity.acceptLanguage,
    priority: "u=1, i",
  };
  const response = await session.post(
    jsdPayload.finallyUrl,
    headers,
    Buffer.from(jsdPayload.encodePayload, "utf8"),
  );
  if (response.status !== 200) {
    const kind = isPrecursor ? "precursor" : "jsd";
    throw new CloudflareError(`the ${kind} submission was rejected with status ${response.status}`);
  }

  return { cookies: session.cookies(domainFull), body: "", browser: session.identity };
}

/** Loads the challenge script and returns it as base64 (`get_5s_script`). */
async function get5sScript(
  session: BrowserSession,
  scriptUrl: string,
  referer: string,
): Promise<string> {
  const identity = session.identity;
  const headers = {
    "sec-ch-ua-full-version-list": identity.secChUaFullVersionList,
    "sec-ch-ua-platform": '"Windows"',
    "sec-ch-ua": identity.secChUa,
    "sec-ch-ua-bitness": '"64"',
    "sec-ch-ua-model": '""',
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-arch": '"x86"',
    "sec-ch-ua-full-version": identity.secChUaFullVersion,
    "user-agent": identity.userAgent,
    "sec-ch-ua-platform-version": identity.secChUaPlatformVersion,
    accept: "*/*",
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "no-cors",
    "sec-fetch-dest": "script",
    referer: referer,
    "accept-encoding": "gzip, deflate, br, zstd",
    "accept-language": identity.acceptLanguage,
  };

  const firstScriptResponse = await session.get(scriptUrl, headers);
  return Buffer.from(firstScriptResponse.text(), "utf8").toString("base64");
}

/**
 * The bytes a payload's base64 stands for, read as Python's
 * `base64.b64decode(..., validate=True)` reads it: the standard alphabet, exact
 * padding, nothing else in it. Like Python, it does not check the unused bits
 * of the last character. `undefined` when the text is not that.
 */
function b64decodeValidate(text: string): Uint8Array | undefined {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) {
    return undefined;
  }
  return Buffer.from(text, "base64");
}

/** Posts step 2's payload and returns the reply (`get_5s_first_flow`). */
async function get5sFirstFlow(
  session: BrowserSession,
  firstFlowUrl: string,
  encodePayload: string,
  cH: string,
  domain: string,
  domainFull: string,
): Promise<string> {
  // The service returns standard base64; the post carries the bytes it stands
  // for, and content-length counts those bytes.
  const firstFlowRequestBody = b64decodeValidate(encodePayload);
  if (firstFlowRequestBody === undefined) {
    throw new CloudflareError("the first flow payload is not base64");
  }
  const identity = session.identity;
  const headers = {
    "content-length": String(firstFlowRequestBody.length),
    "sec-ch-ua-full-version-list": identity.secChUaFullVersionList,
    "sec-ch-ua-platform": '"Windows"',
    "sec-ch-ua": identity.secChUa,
    "sec-ch-ua-bitness": '"64"',
    "cf-chl-ra": "0",
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-model": '""',
    "sec-ch-ua-arch": '"x86"',
    "sec-ch-ua-full-version": identity.secChUaFullVersion,
    "user-agent": identity.userAgent,
    "content-type": "application/octet-stream",
    "cf-chl": cH,
    "sec-ch-ua-platform-version": identity.secChUaPlatformVersion,
    accept: "*/*",
    origin: domain,
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty",
    referer: domainFull,
    "accept-encoding": "gzip, deflate, br, zstd",
    "accept-language": identity.acceptLanguage,
    // Where the jar's cookies go: lkrequest-js merges them into this explicit,
    // empty Cookie header.
    cookie: "",
    priority: "u=1, i",
  };

  const firstFlowResponse = await session.post(firstFlowUrl, headers, firstFlowRequestBody);
  return firstFlowResponse.text();
}

/** Loads a Turnstile page and returns it as base64 (`get_turnstile_page`). */
async function getTurnstilePage(
  session: BrowserSession,
  turnPageUrl: string,
  referer: string,
): Promise<string> {
  const identity = session.identity;
  const headers = {
    "sec-ch-ua": identity.secChUa,
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"Windows"',
    "upgrade-insecure-requests": "1",
    "user-agent": identity.userAgent,
    accept:
      "text/html,application/xhtml+xml,application/xml;q=0.9,image/jxl,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
    "sec-fetch-site": "cross-site",
    "sec-fetch-mode": "navigate",
    "sec-fetch-user": "?1",
    "sec-fetch-dest": "iframe",
    "sec-fetch-storage-access": "active",
    referer: referer,
    "accept-encoding": "gzip, deflate, br, zstd",
    "accept-language": identity.acceptLanguage,
    priority: "u=0, i",
  };

  const turnstilePageResponse = await session.get(turnPageUrl, headers);
  return Buffer.from(turnstilePageResponse.text(), "utf8").toString("base64");
}

/** Posts step 4's payload and returns the reply (`get_turnstile_first_flow`). */
async function getTurnstileFirstFlow(
  session: BrowserSession,
  secondFlowUrl: string,
  encodePayload: string,
  turnstileCh: string,
  refer: string,
): Promise<string> {
  // It goes out as the bytes its base64 stands for, as the 5-second first one
  // does.
  const turnstileFlowRequestBody = b64decodeValidate(encodePayload);
  if (turnstileFlowRequestBody === undefined) {
    throw new CloudflareError("the Turnstile first flow payload is not base64");
  }
  const identity = session.identity;
  const headers = {
    "content-length": String(turnstileFlowRequestBody.length),
    "sec-ch-ua-platform": '"Windows"',
    "user-agent": identity.userAgent,
    "sec-ch-ua": identity.secChUa,
    "content-type": "application/octet-stream",
    "cf-chl": turnstileCh,
    "cf-chl-ra": "0",
    "sec-ch-ua-mobile": "?0",
    accept: "*/*",
    origin: "https://challenges.cloudflare.com",
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty",
    "sec-fetch-storage-access": "active",
    referer: refer,
    "accept-encoding": "gzip, deflate, br, zstd",
    "accept-language": identity.acceptLanguage,
    cookie: "",
    priority: "u=1, i",
  };

  const turnstileFlowResponse = await session.post(
    secondFlowUrl,
    headers,
    turnstileFlowRequestBody,
  );
  return turnstileFlowResponse.text();
}

/**
 * Probes `statusUrl` and returns its `cf-chl-request-receipt` header
 * (`get_status`).
 *
 * The header is empty when absent. A failed request, or a status of 0 (the
 * proxy failed), is sent once more; a second one ends the run, and so does a
 * cancelled run.
 */
async function getStatus(session: BrowserSession, statusUrl: string): Promise<string> {
  const identity = session.identity;
  const headers = {
    "cache-control": "max-age=0",
    "user-agent": identity.userAgent,
    accept: "*/*",
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty",
    "accept-encoding": "gzip, deflate, br, zstd",
    "accept-language": identity.acceptLanguage,
    priority: "u=1, i",
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    let statusResponse: Reply;
    try {
      statusResponse = await session.get(statusUrl, headers);
    } catch (error) {
      if (attempt === 0 && !session.signal?.aborted) {
        session.client.logger?.debug?.(
          { error: messageOf(error) },
          "retrying a failed cloudflare probe",
        );
        continue;
      }
      throw error;
    }
    if (statusResponse.status === 0) {
      session.client.logger?.debug?.(
        { body: statusResponse.text() },
        "the status probe answered status 0",
      );
      continue;
    }
    return statusResponse.header("cf-chl-request-receipt") ?? "";
  }
  // Both attempts answered status 0.
  throw proxyError("GET", statusUrl);
}

/**
 * Fetches the probe image, and reads its `Server-Timing` `desc` (`get_png`).
 *
 * A failed request is sent once more, unless the run was cancelled; a status
 * of 0 is not checked. An empty body, or one that is not a PNG, ends the run.
 */
async function getPng(
  session: BrowserSession,
  pngUrl: string,
  referer: string,
): Promise<PngResponse> {
  const identity = session.identity;
  const headers = {
    "sec-ch-ua-platform": '"Windows"',
    "user-agent": identity.userAgent,
    "sec-ch-ua": identity.secChUa,
    "sec-ch-ua-mobile": "?0",
    accept: "image/jxl,image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "no-cors",
    "sec-fetch-dest": "image",
    "sec-fetch-storage-access": "active",
    referer: referer,
    "accept-encoding": "gzip, deflate, br, zstd",
    "accept-language": identity.acceptLanguage,
    priority: "i",
  };

  let pngResponse: Reply;
  try {
    pngResponse = await session.get(pngUrl, headers);
  } catch (error) {
    if (session.signal?.aborted) throw error;
    session.client.logger?.debug?.(
      { error: messageOf(error) },
      "retrying a failed cloudflare probe",
    );
    pngResponse = await session.get(pngUrl, headers);
  }

  const pngBytes = pngResponse.body;
  if (pngBytes.length === 0) throw new CloudflareError("the probe image is empty");
  const contentType = (pngResponse.header("content-type") ?? "").split(";", 1)[0] ?? "";
  const pngContentType = contentType.trim().toLowerCase();
  if (pngContentType !== "image/png") {
    throw new CloudflareError(`the probe image is \`${pngContentType}\`, not a PNG`);
  }

  const serverTiming = pngResponse.header("server-timing") ?? "";
  const serverTimingDesc = SERVER_TIMING_DESC.exec(serverTiming)?.[1] ?? "";
  return { pngBase64: Buffer.from(pngBytes).toString("base64"), serverTimingDesc };
}

// get_iframe_token is not ported: the reference flow never calls it.

/**
 * Probes `tokenUrl` and returns its `cf-chl-peek` header (`get_ok_token`).
 *
 * A failed request or a missing header gives an empty string, and the flow
 * goes on without it. A cancelled run ends here rather than going on as if the
 * probe had failed.
 */
async function getOkToken(session: BrowserSession, tokenUrl: string): Promise<string> {
  const identity = session.identity;
  const headers = {
    pragma: "no-cache",
    "cache-control": "no-cache",
    "sec-ch-ua-platform": '"Windows"',
    "user-agent": identity.userAgent,
    "sec-ch-ua": identity.secChUa,
    "sec-ch-ua-mobile": "?0",
    accept: "*/*",
    origin: "https://challenges.cloudflare.com",
    "sec-fetch-site": "same-site",
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty",
    "accept-encoding": "gzip, deflate, br, zstd",
    "accept-language": identity.acceptLanguage,
    priority: "u=1, i",
  };
  let tokenResponse: Reply;
  try {
    tokenResponse = await session.get(tokenUrl, headers);
  } catch (error) {
    if (session.signal?.aborted) throw error;
    session.client.logger?.debug?.(
      { error: messageOf(error) },
      "the token probe failed, going on without its token",
    );
    return "";
  }

  const peekToken = tokenResponse.header("cf-chl-peek");
  if (peekToken === undefined) {
    session.client.logger?.debug?.(
      { status: tokenResponse.status },
      "the token probe has no cf-chl-peek header",
    );
    return "";
  }
  return peekToken.trim();
}

/**
 * Posts step 6's payload and returns the reply (`post_big_array_payload`).
 *
 * Unlike the other Turnstile posts, this one carries no Cookie header, as in
 * the reference flow.
 */
async function postBigArrayPayload(
  session: BrowserSession,
  bigArrayUrl: string,
  encodePayload: string,
  turnstileCh: string,
  referer: string,
): Promise<string> {
  // Base64 is only how the service hands it over; the post carries the bytes.
  const bigArrayRequestBody = b64decodeValidate(encodePayload);
  if (bigArrayRequestBody === undefined) {
    throw new CloudflareError("the big-array payload is not base64");
  }
  const identity = session.identity;
  const headers = {
    "content-length": String(bigArrayRequestBody.length),
    "sec-ch-ua-platform": '"Windows"',
    "user-agent": identity.userAgent,
    "sec-ch-ua": identity.secChUa,
    "content-type": "application/octet-stream",
    "cf-chl": turnstileCh,
    "cf-chl-ra": "0",
    "sec-ch-ua-mobile": "?0",
    accept: "*/*",
    origin: "https://challenges.cloudflare.com",
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty",
    "sec-fetch-storage-access": "active",
    referer: referer,
    "accept-encoding": "gzip, deflate, br, zstd",
    "accept-language": identity.acceptLanguage,
    priority: "u=1, i",
  };

  const bigArrayResponse = await session.post(bigArrayUrl, headers, bigArrayRequestBody);
  return bigArrayResponse.text();
}

/** Posts step 7's payload and returns the reply (`post_click_array_payload`). */
async function postClickArrayPayload(
  session: BrowserSession,
  clickArrayUrl: string,
  clickEncodePayload: string,
  turnstileCh: string,
  referer: string,
): Promise<string> {
  // Step 7 has already encoded it; the post carries the bytes, not the base64
  // text.
  const clickArrayRequestBody = b64decodeValidate(clickEncodePayload);
  if (clickArrayRequestBody === undefined) {
    throw new CloudflareError("the click payload is not base64");
  }
  const identity = session.identity;
  const headers = {
    "content-length": String(clickArrayRequestBody.length),
    "sec-ch-ua-platform": '"Windows"',
    "user-agent": identity.userAgent,
    "sec-ch-ua": identity.secChUa,
    "content-type": "application/octet-stream",
    "cf-chl": turnstileCh,
    "cf-chl-ra": "0",
    "sec-ch-ua-mobile": "?0",
    accept: "*/*",
    origin: "https://challenges.cloudflare.com",
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty",
    "sec-fetch-storage-access": "active",
    referer: referer,
    "accept-encoding": "gzip, deflate, br, zstd",
    "accept-language": identity.acceptLanguage,
    cookie: "",
    priority: "u=1, i",
  };

  const clickArrayResponse = await session.post(clickArrayUrl, headers, clickArrayRequestBody);
  return clickArrayResponse.text();
}

/** Posts step 8's payload and returns the reply (`post_small_array_payload`). */
async function postSmallArrayPayload(
  session: BrowserSession,
  firstFlowUrl: string,
  smallEncodePayload: string,
  cH: string,
  domain: string,
  domainFull: string,
): Promise<string> {
  // Step 8 has put the final token in and encoded it; the post carries the
  // bytes.
  const smallArrayRequestBody = b64decodeValidate(smallEncodePayload);
  if (smallArrayRequestBody === undefined) {
    throw new CloudflareError("the small-array payload is not base64");
  }
  const identity = session.identity;
  const headers = {
    "content-length": String(smallArrayRequestBody.length),
    "sec-ch-ua-full-version-list": identity.secChUaFullVersionList,
    "sec-ch-ua-platform": '"Windows"',
    "sec-ch-ua": identity.secChUa,
    "sec-ch-ua-bitness": '"64"',
    "cf-chl-ra": "0",
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-model": '""',
    "sec-ch-ua-arch": '"x86"',
    "sec-ch-ua-full-version": identity.secChUaFullVersion,
    "user-agent": identity.userAgent,
    "content-type": "application/octet-stream",
    "cf-chl": cH,
    "sec-ch-ua-platform-version": identity.secChUaPlatformVersion,
    accept: "*/*",
    origin: domain,
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty",
    referer: domainFull,
    "accept-encoding": "gzip, deflate, br, zstd",
    "accept-language": identity.acceptLanguage,
    cookie: "",
    priority: "u=1, i",
  };

  const smallArrayResponse = await session.post(firstFlowUrl, headers, smallArrayRequestBody);
  return smallArrayResponse.text();
}

/**
 * What the final form brought back (`send_hash`): the session's cookies for
 * the page, or `undefined` when the page answered with a precursor challenge,
 * and the response body.
 */
type HashResult = readonly [cookie: Record<string, string> | undefined, responseBody: string];

/**
 * The referer of the final form: the page address as
 * `urlsplit(domain_full)._replace(path=path or "/", fragment="").geturl()`
 * writes a usual one, the scheme lowercased, the fragment and an empty query
 * dropped.
 */
function refererOf(domainFull: string): string {
  const fragmentStart = domainFull.indexOf("#");
  let referer = fragmentStart < 0 ? domainFull : domainFull.slice(0, fragmentStart);
  if (referer.indexOf("?") === referer.length - 1) referer = referer.slice(0, -1);
  const protocolEnd = referer.indexOf("://");
  if (protocolEnd < 0) return referer;
  return referer.slice(0, protocolEnd).toLowerCase() + referer.slice(protocolEnd);
}

/**
 * Posts the final form back to the page (`send_hash`).
 *
 * The form goes as a document navigation, with the challenge token of
 * `cUPMDTk` in its referer. Returns the session's cookies for the page and the
 * response body: for a redirect, its headers as a JSON object; for a body that
 * is still zstd, the text it decompresses to. When the page answers with a
 * precursor challenge, the cookies are `undefined` and the body is that
 * challenge page, for one more round.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: it follows the reference flow's send_hash statement for statement
async function sendHash(
  session: BrowserSession,
  domainFull: string,
  sendData: string,
  domain: string,
  cUPMDTk: string,
): Promise<HashResult> {
  const challengeToken = CHALLENGE_TOKEN.exec(cUPMDTk)?.[0];
  if (challengeToken === undefined) throw pageError("`cUPMDTk` holds no challenge token");
  if (challengeToken === "__cf_chl_tk=") {
    throw pageError("the challenge token in `cUPMDTk` is empty");
  }

  let referer = refererOf(domainFull);
  // Joined with "&" once the address holds a "=", and with "?" otherwise.
  referer += (referer.includes("=") ? "&" : "?") + challengeToken;

  const identity = session.identity;
  const hashRequestBody = Buffer.from(sendData, "utf8");
  const headers = {
    "content-length": String(hashRequestBody.length),
    "cache-control": "max-age=0",
    "sec-ch-ua": identity.secChUa,
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-full-version": identity.secChUaFullVersion,
    "sec-ch-ua-arch": '"x86"',
    "sec-ch-ua-platform": '"Windows"',
    "sec-ch-ua-platform-version": identity.secChUaPlatformVersion,
    "sec-ch-ua-model": '""',
    "sec-ch-ua-bitness": '"64"',
    "sec-ch-ua-full-version-list": identity.secChUaFullVersionList,
    origin: domain,
    "content-type": "application/x-www-form-urlencoded",
    "upgrade-insecure-requests": "1",
    "user-agent": identity.userAgent,
    accept:
      "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "navigate",
    "sec-fetch-user": "?1",
    "sec-fetch-dest": "document",
    referer: referer,
    "accept-encoding": "gzip, deflate, br, zstd",
    "accept-language": identity.acceptLanguage,
    cookie: "",
    priority: "u=0, i",
  };

  const hashResponse = await session.post(domainFull, headers, hashRequestBody);

  if (hashResponse.status === 403) {
    const hashResponseText = hashResponse.text();
    // The challenge page came back: the form was not accepted.
    if (hashResponseText.includes("Just a moment...")) {
      if (hashResponseText.includes("precursor_interstitial")) {
        return [undefined, hashResponseText];
      }
      throw new CloudflareError(
        "the 5-second challenge was not cleared: the submission came back as the challenge page",
      );
    }
  }

  let responseBody: string;
  if (hashResponse.status === 302) {
    responseBody = headersJson(hashResponse);
  } else {
    // lkrequest-js has already decompressed a body that Content-Encoding
    // declares, so this only decodes one the server compressed with zstd
    // without saying so. Any other body is not zstd, and is read as text.
    const decodedHashBody = readZstdFrames(hashResponse.body);
    if (decodedHashBody === undefined || decodedHashBody.length === 0) {
      responseBody = hashResponse.text();
    } else {
      try {
        responseBody = new TextDecoder("utf-8", { fatal: true }).decode(decodedHashBody);
      } catch (error) {
        throw new CloudflareError(
          `the response to the final form is zstd, but not UTF-8: ${messageOf(error)}`,
        );
      }
    }
  }

  return [session.cookies(domainFull), responseBody];
}

/**
 * The response headers as the reference flow writes them:
 * `json.dumps(response.headers.to_dict(), ensure_ascii=False, separators=(",", ":"))`.
 *
 * lkrequest's `to_dict()` names each header once, in lowercase and in the
 * order it first appears, with its last value; a value that is not visible
 * ASCII reads as an empty string. The object is written by hand, so a name
 * that looks like a number keeps its place too.
 */
function headersJson(reply: Reply): string {
  const headers = new Map<string, string>();
  for (const [name, value] of reply.headerList) headers.set(name, asciiValue(value));
  const members = [...headers].map(
    ([name, value]) => `${JSON.stringify(name)}:${JSON.stringify(value)}`,
  );
  return `{${members.join(",")}}`;
}

/**
 * The body decompressed as the reference flow's
 * `zstandard.ZstdDecompressor().stream_reader(body, read_across_frames=True).read()`
 * does it, or `undefined` when it is not zstd.
 *
 * Frames are decoded one after another, and a body that ends inside a frame
 * gives the blocks decoded up to there. Unlike python-zstandard, fzstd gives
 * none of an uncompressed block that the end cuts short.
 */
function readZstdFrames(body: Uint8Array): Uint8Array | undefined {
  const chunks: Uint8Array[] = [];
  try {
    new Decompress((chunk) => {
      chunks.push(chunk);
    }).push(body, true);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code !== ZstdErrorCode.UnexpectedEOF) return undefined;
  }
  return Buffer.concat(chunks);
}

/**
 * Clears a challenge page (`solve_normal_challenge`).
 *
 * A round, in order:
 *
 * 1. Read `window._cf_chl_opt` and the addresses the page holds
 *    (`scrape_5s_first_page`).
 * 2. Load the challenge script; step 2 reads it (`get_5s_script`).
 * 3. Post step 2's payload; step 3 reads the reply (`get_5s_first_flow`). When
 *    step 3 names no Turnstile page, step 8 runs on its own. When it names
 *    one, steps 4 to 8 work through it as for a standalone Turnstile, with
 *    waits before steps 7 and 8 that count from the start of the round.
 * 4. Post step 8's payload; step 9 reads the reply and builds the final form
 *    (`post_small_array_payload`).
 * 5. Post the form back to the page (`send_hash`). The session then holds the
 *    clearance cookies, unless the page answers with a precursor challenge:
 *    then a second round runs on that page, and a second precursor challenge
 *    ends the run.
 *
 * When step 2 refuses the browser, step 1 is asked for a new one before the
 * error is thrown, as the reference flow does.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: it follows the reference flow's solve_normal_challenge statement for statement
async function solveNormalChallenge(
  client: EzCapSolverClient,
  session: BrowserSession,
  page: string,
  domainFull: string,
  domain: string,
): Promise<CloudflareClearance> {
  const signal = session.signal;
  let currentPage = page;
  for (let challengeRound = 0; challengeRound < 2; challengeRound++) {
    const totalStarted = performance.now();
    const mainBody = scrape5sFirstPage(currentPage, domainFull);
    const scriptUrl = `${domain}${mainBody.url}`;

    const firstScriptText = await get5sScript(
      session,
      scriptUrl,
      mainBody.concat_historyReplaceState,
    );
    let script5sSolution: CloudflareSolution;
    try {
      script5sSolution = await postToEz(
        client,
        {
          step: 2,
          sec_ch_ua_full_version: session.identity.secChUaFullVersion,
          websiteURL: domainFull,
          first_script_text: firstScriptText,
          main_body: mainBody,
        },
        signal,
      );
    } catch (error) {
      if (hasErrorCode(error, "Cloudflare_UA_NOT_SUPPORTED")) {
        await renewBrowser(client, session.kept, signal);
      }
      throw error;
    }

    const script5s: FirstScriptResponse = {
      payload: requiredJson(script5sSolution.payload, 2, "payload"),
      firstFlowUrl: requiredText(script5sSolution.first_flow_url, 2, "first_flow_url"),
      encodePayload: requiredText(script5sSolution.encodePayload, 2, "encodePayload"),
    };

    const firstFlow5s = await get5sFirstFlow(
      session,
      script5s.firstFlowUrl,
      script5s.encodePayload,
      mainBody.cH,
      domain,
      domainFull,
    );

    const firstFlowSolution = await postToEz(
      client,
      {
        step: 3,
        first_flow_5s: firstFlow5s,
        websiteURL: domainFull,
        script_5s_payload: script5s.payload,
        script_5s_first_flow_url: script5s.firstFlowUrl,
        main_body: mainBody,
      },
      signal,
    );

    const firstFlowData5s: FirstFlowResponse = {
      payload: requiredJson(firstFlowSolution.payload, 3, "payload"),
      turnPageUrl: requiredText(firstFlowSolution.turnPageUrl, 3, "turnPageUrl"),
    };

    let smallEncodePayload: string;
    if (firstFlowData5s.turnPageUrl === "") {
      // The page embeds no Turnstile: step 8 runs on what steps 2 and 3
      // returned.
      const smallEncodePayloadSolution = await postToEz(
        client,
        {
          step: 8,
          first_flow_data_5s_payload: firstFlowData5s.payload,
          script_5s_payload: script5s.payload,
        },
        signal,
      );
      smallEncodePayload = requiredText(
        smallEncodePayloadSolution.encodePayload,
        8,
        "encodePayload",
      );
    } else {
      const turnstilePage = await getTurnstilePage(
        session,
        firstFlowData5s.turnPageUrl,
        domainFull,
      );

      const turnstileScriptSolution = await postToEz(
        client,
        {
          step: 4,
          turnstile_page: turnstilePage,
          websiteURL: domainFull,
          first_flow_data_5s_payload: firstFlowData5s.payload,
          first_flow_data_5s_turnPageUrl: firstFlowData5s.turnPageUrl,
          main_body: mainBody,
        },
        signal,
      );

      const turnstileScript: CloudflareTurnstileScript = {
        payload: requiredJson(turnstileScriptSolution.payload, 4, "payload"),
        second_flow_url: requiredText(
          turnstileScriptSolution.second_flow_url,
          4,
          "second_flow_url",
        ),
        TurnstilecH: requiredText(turnstileScriptSolution.TurnstilecH, 4, "TurnstilecH"),
        encodePayload: requiredText(turnstileScriptSolution.encodePayload, 4, "encodePayload"),
      };

      const turnstileFirstFlow = await getTurnstileFirstFlow(
        session,
        turnstileScript.second_flow_url,
        turnstileScript.encodePayload,
        turnstileScript.TurnstilecH,
        firstFlowData5s.turnPageUrl,
      );

      const turnstileFirstFlowSolution = await postToEz(
        client,
        {
          step: 5,
          websiteURL: domainFull,
          turnstile_first_flow: turnstileFirstFlow,
          first_flow_data_5s_turnPageUrl: firstFlowData5s.turnPageUrl,
          turnstile_script: turnstileScript,
        },
        signal,
      );

      const turnstileFirstFlowData: TurnstileFirstFlowResponse = {
        payload: requiredJson(turnstileFirstFlowSolution.payload, 5, "payload"),
        tokenUrl: requiredText(turnstileFirstFlowSolution.token_url, 5, "token_url"),
        statusUrl: requiredText(turnstileFirstFlowSolution.status_url, 5, "status_url"),
        pngUrl: requiredText(turnstileFirstFlowSolution.png_url, 5, "png_url"),
      };

      const status = await getStatus(session, turnstileFirstFlowData.statusUrl);
      const pngResponse = await getPng(
        session,
        turnstileFirstFlowData.pngUrl,
        firstFlowData5s.turnPageUrl,
      );

      const okToken = await getOkToken(session, turnstileFirstFlowData.tokenUrl);

      const bigArrayPayloadSolution = await postToEz(
        client,
        {
          step: 6,
          turnstile_first_flow_data_payload: turnstileFirstFlowData.payload,
          png_base64: pngResponse.pngBase64,
          server_timing_desc: pngResponse.serverTimingDesc,
          ok_token: okToken,
          status,
          turnstile_script_payload: turnstileScript.payload,
        },
        signal,
      );

      const bigArrayPayload: BigArrayPayloadResponse = {
        payload: requiredJson(bigArrayPayloadSolution.payload, 6, "payload"),
        encodePayload: requiredText(bigArrayPayloadSolution.encodePayload, 6, "encodePayload"),
      };

      let bigArrayResponse = await postBigArrayPayload(
        session,
        turnstileScript.second_flow_url,
        bigArrayPayload.encodePayload,
        turnstileScript.TurnstilecH,
        firstFlowData5s.turnPageUrl,
      );

      // A reply of at least 12000 characters asks for a click (step 7).
      const isClick = codePointCount(bigArrayResponse) >= 12000;
      if (isClick) {
        client.logger?.debug?.({}, "the big-array reply asks for a click");
        await sleep(randint(900, 1000), signal, "wait before the cloudflare click step");
        const clickEncodePayloadSolution = await postToEz(
          client,
          {
            step: 7,
            big_array_response: bigArrayResponse,
            big_array_payload: bigArrayPayload.payload,
            first_flow_data_5s_turnPageUrl: firstFlowData5s.turnPageUrl,
            turnstile_script: turnstileScript,
          },
          signal,
        );

        const clickEncodePayload = requiredText(
          clickEncodePayloadSolution.encodePayload,
          7,
          "encodePayload",
        );

        const clickArrayResponse = await postClickArrayPayload(
          session,
          turnstileScript.second_flow_url,
          clickEncodePayload,
          turnstileScript.TurnstilecH,
          firstFlowData5s.turnPageUrl,
        );

        // The reply to the click payload stands in for the big-array one at
        // step 8.
        bigArrayResponse = clickArrayResponse;
        // Step 8 waits for 4 seconds from the start of the round to have
        // passed.
        const elapsedMs = performance.now() - totalStarted;
        if (elapsedMs < 4000) {
          await sleep(4000 - elapsedMs, signal, "wait before cloudflare step 8");
        }
      } else {
        // Step 8 waits for 3 seconds from the start of the round to have
        // passed, and 30 to 50 milliseconds more.
        const elapsedMs = performance.now() - totalStarted;
        if (elapsedMs < 3000) {
          await sleep(3000 - elapsedMs, signal, "wait before cloudflare step 8");
        }
        await sleep(randint(30, 50), signal, "wait before cloudflare step 8");
      }

      const smallEncodePayloadSolution = await postToEz(
        client,
        {
          step: 8,
          small_flow: bigArrayResponse,
          first_flow_data_5s_payload: firstFlowData5s.payload,
          script_5s_payload: script5s.payload,
          turnstile_script_payload: turnstileScript.payload,
          big_array_payload: bigArrayPayload.payload,
          is_click: isClick,
        },
        signal,
      );

      smallEncodePayload = requiredText(
        smallEncodePayloadSolution.encodePayload,
        8,
        "encodePayload",
      );
    }

    const smallArrayResponse = await postSmallArrayPayload(
      session,
      script5s.firstFlowUrl,
      smallEncodePayload,
      mainBody.cH,
      domain,
      domainFull,
    );

    const sendDataSolution = await postToEz(
      client,
      {
        step: 9,
        small_array_response: smallArrayResponse,
        script_5s_payload: script5s.payload,
        main_body: mainBody,
      },
      signal,
    );

    const sendData = requiredText(sendDataSolution.encodePayload, 9, "encodePayload");

    const [cookie, responseBody] = await sendHash(
      session,
      domainFull,
      sendData,
      domain,
      mainBody.cUPMDTk,
    );

    if (cookie !== undefined) {
      return { cookies: cookie, body: responseBody, browser: session.identity };
    }
    if (responseBody !== "") {
      if (challengeRound === 0) {
        client.logger?.info?.(
          {},
          "the challenge page came back as a precursor challenge; solving it too",
        );
        currentPage = responseBody;
        continue;
      }
      throw new CloudflareError(
        "the 5-second challenge was not cleared: the precursor challenge came back again",
      );
    }
    throw new CloudflareError("the 5-second challenge was not cleared");
  }
  throw new CloudflareError(
    "the 5-second challenge was not cleared: the precursor challenge came back again",
  );
}

/**
 * Gets the token of a standalone Cloudflare Turnstile widget, through your
 * session.
 *
 * Build `session` as for {@link solveCloudflareChallenge}. Step 10 names the
 * Turnstile version the widget's page address is built from, and steps 4 to 8
 * work through the widget, loading and posting what each one names through
 * `session`. Step 8 returns the token. Leave `options.action` or
 * `options.cdata` out when the widget sets none.
 *
 * Every step is a `CloudFlareTaskProxyless` task on the synchronous endpoint,
 * so a run costs 4 tasks, or 5 when Cloudflare asks for a click. Steps 1 and
 * 10 are asked once per client and their answers kept for later runs. Step 4
 * answering `Cloudflare_TURNSTILE_VERSION_NOT_SUPPORTED` means the service has
 * retired that version: step 10 is asked for a new one at once and the error
 * is thrown; the next run loads the widget at the new version. Any other error,
 * `Cloudflare_UA_NOT_SUPPORTED` included, is thrown as it is.
 *
 * Submit the token with the headers of {@link CloudflareTurnstileToken.browser}.
 *
 * ```ts
 * import { solveCloudflareTurnstileChallenge } from "ezcapsolver-js/ext";
 *
 * const { token } = await solveCloudflareTurnstileChallenge(
 *   client, session, "https://example.com/login", "0x4AAAAAAA...", { action: "login" },
 * );
 * ```
 *
 * @throws CloudflareError when the run cannot go on: a step answer missing what
 *   the next step needs.
 * @throws CloudflareBrowserRequestError when a request through `session`
 *   fails.
 * @throws Any error of the API calls, as from
 *   {@link EzCapSolverClient.syncSolveCloudFlareTaskProxyless}. Aborting
 *   `options.signal` ends the run.
 */
export async function solveCloudflareTurnstileChallenge(
  client: EzCapSolverClient,
  session: Session,
  websiteURL: string,
  websiteKey: string,
  options: CloudflareTurnstileOptions = {},
): Promise<CloudflareTurnstileToken> {
  requireSession(session);
  const kept = await keptBrowser(client, options.signal);
  const browser = new BrowserSession(client, session, kept, options.signal);
  const version = await keptTurnstileVersion(client, options.signal);
  const token = await solveTurnstileChallenge(
    client,
    browser,
    websiteURL,
    websiteKey,
    options.action ?? "",
    options.cdata ?? "",
    version,
  );
  client.logger?.info?.({}, "cloudflare turnstile token issued");
  return { token, browser: kept.value };
}

/**
 * Works through a standalone widget at `nowVersion` and returns its token
 * (`solve_turnstile_challenge`).
 *
 * In order:
 *
 * 1. Load the Turnstile page; step 4 reads it (`get_turnstile_page`).
 * 2. Post step 4's payload; step 5 reads the reply and names three probe
 *    addresses (`get_turnstile_first_flow`).
 * 3. Probe the three addresses; step 6 builds the big-array payload from what
 *    they return (`get_status`, `get_png`, `get_ok_token`).
 * 4. Post the big-array payload (`post_big_array_payload`). A reply of at least
 *    12000 characters asks for a click: a second later, step 7 builds the click
 *    payload, and the reply to posting it replaces the first one
 *    (`post_click_array_payload`).
 * 5. Step 8 reads the reply and returns the token.
 *
 * When step 4 refuses the Turnstile version, step 10 is asked for a new one
 * before the error is thrown, as the reference flow does.
 */
async function solveTurnstileChallenge(
  client: EzCapSolverClient,
  session: BrowserSession,
  websiteURL: string,
  websiteKey: string,
  action: string,
  cdata: string,
  nowVersion: KeptAnswer<string>,
): Promise<string> {
  const signal = session.signal;
  const domainFull = fixUrlPath(websiteURL);
  const turnstileRandomValue = genTurnstileRandomValue();
  const turnstileUrl = `https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/${nowVersion.value}/turnstile/f/av0/rch/${turnstileRandomValue}/${websiteKey}/light/fbE/new/normal?lang=auto`;

  const turnstilePage = await getTurnstilePage(session, turnstileUrl, domainFull);

  let turnstileScriptSolution: CloudflareSolution;
  try {
    turnstileScriptSolution = await postToEz(
      client,
      {
        step: 4,
        turnstile_page: turnstilePage,
        websiteURL: domainFull,
        first_flow_data_5s_turnPageUrl: turnstileUrl,
        action,
        cdata,
      },
      signal,
    );
  } catch (error) {
    if (hasErrorCode(error, "Cloudflare_TURNSTILE_VERSION_NOT_SUPPORTED")) {
      await renewTurnstileVersion(client, nowVersion, signal);
    }
    throw error;
  }

  const turnstileScript: CloudflareTurnstileScript = {
    payload: requiredJson(turnstileScriptSolution.payload, 4, "payload"),
    second_flow_url: requiredText(turnstileScriptSolution.second_flow_url, 4, "second_flow_url"),
    TurnstilecH: requiredText(turnstileScriptSolution.TurnstilecH, 4, "TurnstilecH"),
    encodePayload: requiredText(turnstileScriptSolution.encodePayload, 4, "encodePayload"),
  };

  const turnstileFirstFlow = await getTurnstileFirstFlow(
    session,
    turnstileScript.second_flow_url,
    turnstileScript.encodePayload,
    turnstileScript.TurnstilecH,
    turnstileUrl,
  );

  const turnstileFirstFlowSolution = await postToEz(
    client,
    {
      step: 5,
      websiteURL: domainFull,
      turnstile_first_flow: turnstileFirstFlow,
      first_flow_data_5s_turnPageUrl: turnstileUrl,
      turnstile_script: turnstileScript,
    },
    signal,
  );

  const turnstileFirstFlowData: TurnstileFirstFlowResponse = {
    payload: requiredJson(turnstileFirstFlowSolution.payload, 5, "payload"),
    tokenUrl: requiredText(turnstileFirstFlowSolution.token_url, 5, "token_url"),
    statusUrl: requiredText(turnstileFirstFlowSolution.status_url, 5, "status_url"),
    pngUrl: requiredText(turnstileFirstFlowSolution.png_url, 5, "png_url"),
  };

  const status = await getStatus(session, turnstileFirstFlowData.statusUrl);
  const pngResponse = await getPng(session, turnstileFirstFlowData.pngUrl, turnstileUrl);

  const okToken = await getOkToken(session, turnstileFirstFlowData.tokenUrl);

  const bigArrayPayloadSolution = await postToEz(
    client,
    {
      step: 6,
      turnstile_first_flow_data_payload: turnstileFirstFlowData.payload,
      png_base64: pngResponse.pngBase64,
      server_timing_desc: pngResponse.serverTimingDesc,
      ok_token: okToken,
      status,
      turnstile_script_payload: turnstileScript.payload,
    },
    signal,
  );

  const bigArrayPayload: BigArrayPayloadResponse = {
    payload: requiredJson(bigArrayPayloadSolution.payload, 6, "payload"),
    encodePayload: requiredText(bigArrayPayloadSolution.encodePayload, 6, "encodePayload"),
  };

  let bigArrayResponse = await postBigArrayPayload(
    session,
    turnstileScript.second_flow_url,
    bigArrayPayload.encodePayload,
    turnstileScript.TurnstilecH,
    turnstileUrl,
  );

  // A reply of at least 12000 characters asks for a click (step 7).
  const isClick = codePointCount(bigArrayResponse) >= 12000;
  if (isClick) {
    client.logger?.debug?.({}, "the big-array reply asks for a click");
    await sleep(1000, signal, "wait before the cloudflare click step");
    const clickEncodePayloadSolution = await postToEz(
      client,
      {
        step: 7,
        big_array_response: bigArrayResponse,
        big_array_payload: bigArrayPayload.payload,
        first_flow_data_5s_turnPageUrl: turnstileUrl,
        turnstile_script: turnstileScript,
      },
      signal,
    );

    const clickEncodePayload = requiredText(
      clickEncodePayloadSolution.encodePayload,
      7,
      "encodePayload",
    );

    const clickArrayResponse = await postClickArrayPayload(
      session,
      turnstileScript.second_flow_url,
      clickEncodePayload,
      turnstileScript.TurnstilecH,
      turnstileUrl,
    );

    // The reply to the click payload stands in for the big-array one at step 8.
    bigArrayResponse = clickArrayResponse;
  }

  const tokenSolution = await postToEz(
    client,
    {
      step: 8,
      small_flow: bigArrayResponse,
      turnstile_script_payload: turnstileScript.payload,
      big_array_payload: bigArrayPayload.payload,
      is_click: isClick,
    },
    signal,
  );

  return requiredText(tokenSolution.encodePayload, 8, "encodePayload");
}

/** Fails a call without a session. */
function requireSession(session: Session): void {
  if (session === undefined || session === null) {
    throw new CloudflareError("a session is required");
  }
}

/** How many characters, rather than UTF-16 units, `text` holds, as Python's `len()` counts them. */
function codePointCount(text: string): number {
  let count = 0;
  for (const _character of text) count++;
  return count;
}

/** The message of a caught value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
