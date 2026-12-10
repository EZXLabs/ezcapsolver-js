/**
 * Addresses a Cloudflare run requests or reports.
 *
 * Parsing goes through the WHATWG URL rules browsers use, so the page address
 * and its origin read exactly as Cloudflare's own script sees them. For an
 * ordinary http(s) address this matches the reference flow's hand-written
 * rules; the one visible difference is that a host is lowercased.
 *
 * @module
 */

import { randomInt } from "node:crypto";

import { CloudflareError } from "../errors.js";

/** Origin standalone Turnstile pages are served from. */
export const CHALLENGES_ORIGIN = "https://challenges.cloudflare.com";

/** Characters the random segment of a Turnstile page address is drawn from. */
const SEGMENT_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
/** Length of the random segment of a Turnstile page address. */
const SEGMENT_LENGTH = 5;

/** A page address on the protected site, normalized the way a browser would. */
export class SiteAddress {
  readonly #url: URL;

  private constructor(url: URL) {
    this.#url = url;
  }

  /**
   * Parses an http or https address, naming `field` in the error.
   *
   * @throws CloudflareError when it is not one.
   */
  static parse(raw: string, field: string): SiteAddress {
    const invalid = (reason: string) =>
      new CloudflareError(`${field} \`${raw}\` is not a valid http(s) URL: ${reason}`);
    let url: URL;
    try {
      url = new URL(raw);
    } catch (error) {
      throw invalid(error instanceof Error ? error.message : String(error));
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw invalid(`unsupported scheme \`${url.protocol.slice(0, -1)}\``);
    }
    return new SiteAddress(url);
  }

  /** The address as sent in `websiteURL`, with `/` as its path when it had none. */
  websiteUrl(): string {
    return this.#url.href;
  }

  /** `scheme://host[:port]`, with the host in ASCII and a default port left out. */
  origin(): string {
    return this.#url.origin;
  }

  /**
   * The referer of the final challenge submission: the page address without
   * its fragment, with the challenge token appended as a query parameter.
   *
   * Like the reference flow, it joins with `&` whenever the address already
   * holds a `=`, and with `?` otherwise.
   */
  submitReferer(challengeToken: string): string {
    const page = new URL(this.#url.href);
    page.hash = "";
    const referer = page.href;
    return `${referer}${referer.includes("=") ? "&" : "?"}${challengeToken}`;
  }
}

/** The address of a standalone Turnstile page for one widget. */
export function turnstilePageUrl(
  base: string,
  nowVersion: string,
  random: string,
  siteKey: string,
): string {
  return `${base}/cdn-cgi/challenge-platform/h/${nowVersion}/turnstile/f/av0/rch/${random}/${siteKey}/light/fbE/new/normal?lang=auto`;
}

/**
 * Five random characters from `[a-z0-9]`, the per-load segment of a Turnstile
 * page address.
 */
export function randomSegment(): string {
  let segment = "";
  for (let index = 0; index < SEGMENT_LENGTH; index++) {
    segment += SEGMENT_ALPHABET[randomInt(SEGMENT_ALPHABET.length)];
  }
  return segment;
}
