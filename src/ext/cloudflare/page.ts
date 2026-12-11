/**
 * Telling the Cloudflare challenges apart, and reading what each one needs.
 *
 * Every rule here follows the reference flow (`CloudFlare.py`), whose function
 * names the comments cite.
 *
 * @module
 */

import type { CloudflareMainBody } from "../../tasks.js";
import { CloudflareError } from "../errors.js";
import { compactJson, decodeString, Json5Error, type JsonValue, parseJson5 } from "./json5.js";
import { continuesExpression, JS_STRING, objectEnd, pattern, SPACE_CHARS } from "./literal.js";

/** Text only a challenge page carries. */
const CHALLENGE_MARKER = "cf_chl_rt_tk";
/** Text only a JSD or precursor page carries. */
const JSD_MARKER = "__CF$cv$params=";
/** What tells a precursor page from a JSD one. */
const PRECURSOR_MARKER = "/scripts/precursor";
/** Where the JSD parameters object starts. */
const JSD_PARAMS_START = "window.__CF$cv$params={";
/** A challenge token pair without a value. */
const EMPTY_CHALLENGE_TOKEN = "__cf_chl_tk=";

/** Options a challenge page must carry, each as a non-empty string. */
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
  "mdrd",
] as const;

/** The assignment of the challenge page's options object. */
const OPTIONS_START = pattern(String.raw`window\s*\.\s*_cf_chl_opt\s*=\s*`);
/** The challenge script address the page loads, as `.src = '…'`. */
const SCRIPT_URL = pattern(String.raw`\.\s*src\s*=\s*(${JS_STRING})`, "g");
/** The path the page rewrites its address to while the challenge runs. */
const HISTORY_PATH = pattern(
  String.raw`\bhistory\s*\.\s*replaceState\s*\(\s*null\s*,\s*null\s*,\s*(${JS_STRING})`,
  "g",
);
/** The challenge token inside `cUPMDTk`. */
const CHALLENGE_TOKEN = new RegExp(`__cf_chl_tk=[^${SPACE_CHARS}&]*`);

/** Which Cloudflare challenge a page carries: none this workflow handles, a challenge page, or a JSD page and its precursor variant. */
export type PageKind = "plain" | "challenge" | "jsd" | "precursor";

/**
 * Tells which challenge a page carries, checking the challenge page marker
 * first as `solve_cloudflare_challenge` does.
 */
export function classify(page: string): PageKind {
  if (page.includes(CHALLENGE_MARKER)) return "challenge";
  if (!page.includes(JSD_MARKER)) return "plain";
  return page.includes(PRECURSOR_MARKER) ? "precursor" : "jsd";
}

/**
 * Reads a challenge page into the `main_body` the steps take, like
 * `scrape_5s_first_page`.
 *
 * `origin` is the page's `scheme://host[:port]`; the history path is appended
 * to it.
 *
 * @throws CloudflareError naming what the page lacks.
 */
export function parseChallengePage(page: string, origin: string): CloudflareMainBody {
  if (!page.includes(CHALLENGE_MARKER)) throw pageError("no 5-second challenge found");
  const start = OPTIONS_START.exec(page);
  if (start === null) throw pageError("`window._cf_chl_opt` not found");
  const rest = page.slice(start.index + start[0].length);
  const scriptEnd = rest.indexOf("</script>");
  const script = scriptEnd < 0 ? rest : rest.slice(0, scriptEnd);

  const end = objectEnd(script);
  if (end === undefined) throw pageError("`window._cf_chl_opt` is not a closed object");
  const options = readOptions(script.slice(0, end));
  if (continuesExpression(script.slice(end))) {
    throw pageError("`window._cf_chl_opt` is part of an expression, not a static object");
  }
  for (const key of REQUIRED_OPTIONS) requiredOption(options, key);

  const url = readAddress(SCRIPT_URL, script, end, "challenge script address");
  const history = readAddress(HISTORY_PATH, script, end, "history path");
  if (historyToken(history) === "") {
    throw pageError("the history path has no `cf_chl_rt_tk` token");
  }

  return {
    payload: Buffer.from(reEncode(options), "utf8").toString("base64"),
    url,
    cH: requiredOption(options, "cH"),
    cUPMDTk: requiredOption(options, "cUPMDTk"),
    concat_historyReplaceState: `${origin}${history}`,
  };
}

/** Reads the options object, which has to be a static JSON5 object. */
function readOptions(source: string): ReadonlyMap<string, JsonValue> {
  let options: JsonValue;
  try {
    options = parseJson5(source);
  } catch (error) {
    if (!(error instanceof Json5Error)) throw error;
    throw pageError(`\`window._cf_chl_opt\` is not a static object: ${error.message}`);
  }
  if (options.kind !== "object") {
    throw pageError("`window._cf_chl_opt` is not a static object: not an object");
  }
  return options.members;
}

/** Writes the options back as the compact JSON the service takes. */
function reEncode(options: ReadonlyMap<string, JsonValue>): string {
  try {
    return compactJson({ kind: "object", members: options });
  } catch (error) {
    if (!(error instanceof Json5Error)) throw error;
    throw pageError(`\`window._cf_chl_opt\` cannot be re-encoded: ${error.message}`);
  }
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
 * Decodes the first string literal `address` captures after the options
 * object, which ends at `from`.
 *
 * The search starts at `from` inside the whole script rather than in a slice,
 * so a word boundary there sees the text before it, as the reference flow's
 * `search(script, pos)` does. The literal must be a path on the page's own
 * origin; see {@link isSitePath}.
 */
function readAddress(address: RegExp, script: string, from: number, what: string): string {
  address.lastIndex = from;
  const literal = address.exec(script)?.[1];
  if (literal === undefined) throw pageError(`${what} not found`);
  let decoded: string;
  try {
    decoded = decodeString(literal);
  } catch (error) {
    if (!(error instanceof Json5Error)) throw error;
    throw new CloudflareError(error.message);
  }
  if (decoded === "") throw pageError(`${what} is empty`);
  if (!isSitePath(decoded)) throw pageError(`${what} is not a path on the site`);
  return decoded;
}

/**
 * Whether a page literal is a path on the page's own origin.
 *
 * Both literals are appended to the origin as text, so they must start with a
 * single `/`. Anything else moves the address off the site: `@host` turns the
 * origin into userinfo, `.suffix` or `suffix` extends its host, and `:port`
 * changes its port. A leading `//` or `/\` would name another host to any URL
 * resolver, such as a browser's.
 */
function isSitePath(address: string): boolean {
  return address.startsWith("/") && !address.startsWith("//") && !address.startsWith("/\\");
}

/** The `cf_chl_rt_tk` token of the history path, empty when it has none. */
function historyToken(history: string): string {
  const marker = history.indexOf(`${CHALLENGE_MARKER}=`);
  if (marker < 0) return "";
  const tail = history.slice(marker + CHALLENGE_MARKER.length + 1);
  return tail.split(/[&#]/, 1)[0] ?? "";
}

/** The parameters of a JSD or precursor page, from `window.__CF$cv$params`. */
export interface JsdParams {
  /** The `r` value, never empty. */
  r: string;
  /** The `t` value, empty when the page leaves it out. */
  t: string;
  /** Whether the object carries an `api` property. */
  api: boolean;
}

/**
 * Reads the JSD parameters exactly as `scrawl_jsd_page` does: by fixed markers
 * rather than a parser, so the same pages pass and fail.
 *
 * @throws CloudflareError naming what the page lacks.
 */
export function parseJsdParams(page: string): JsdParams {
  const start = page.indexOf(JSD_PARAMS_START);
  const source = start < 0 ? "" : page.slice(start + JSD_PARAMS_START.length);
  const close = source.indexOf("}");
  if (start < 0 || close < 0) {
    throw pageError("JSD page: the `__CF$cv$params` assignment is missing");
  }
  const object = source.slice(0, close);
  const r = object.startsWith("r:'") ? quotedFrom(object, 3) : undefined;
  if (r === undefined || r === "") throw pageError("JSD page: `r` is missing or empty");
  return { r, t: jsdT(object), api: object.includes(",api:") };
}

/** The `t` value of the JSD parameters object, empty when it has none. */
function jsdT(object: string): string {
  const start = object.indexOf(",t:");
  if (start < 0) return "";
  const t = object.startsWith("'", start + 3) ? quotedFrom(object, start + 4) : undefined;
  if (t === undefined) throw pageError("JSD page: `t` must be a quoted string");
  return t;
}

/** The text from `start` to the next `'`, or `undefined` when no quote closes it. */
function quotedFrom(text: string, start: number): string | undefined {
  const end = text.indexOf("'", start);
  return end < 0 ? undefined : text.slice(start, end);
}

/**
 * The `__cf_chl_tk=…` pair inside `cUPMDTk`, which the final challenge
 * submission carries in its referer, as `send_hash` reads it.
 *
 * @throws CloudflareError when it holds no token.
 */
export function challengeToken(cUPMDTk: string): string {
  const token = CHALLENGE_TOKEN.exec(cUPMDTk)?.[0];
  if (token === undefined) throw pageError("`cUPMDTk` holds no challenge token");
  if (token === EMPTY_CHALLENGE_TOKEN) throw pageError("the challenge token in `cUPMDTk` is empty");
  return token;
}

/** An error about a page the flow cannot read. */
function pageError(detail: string): CloudflareError {
  return new CloudflareError(`challenge page: ${detail}`);
}
