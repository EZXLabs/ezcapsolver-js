/**
 * The headers of every browser-side request.
 *
 * Cloudflare compares what each request claims against how it is sent, so
 * every header set here is the reference flow's dict for that request, in its
 * order, and the session sends each one in exactly that order.
 *
 * @module
 */

import { CHALLENGES_ORIGIN } from "./address.js";
import type { CloudflareBrowser } from "./types.js";

/** `Accept-Encoding` Chrome sends. */
const ACCEPT_ENCODING = "gzip, deflate, br, zstd";
/** `Accept` of the final challenge submission, a document navigation. */
const DOCUMENT_ACCEPT =
  "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp," +
  "image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7";
/** `Accept` of loading a Turnstile frame. */
const FRAME_ACCEPT =
  "text/html,application/xhtml+xml,application/xml;q=0.9,image/jxl,image/avif," +
  "image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7";
/** `Accept` of the probe image. */
const IMAGE_ACCEPT = "image/jxl,image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8";
/** Content type of every challenge payload post. */
const FLOW_CONTENT_TYPE = "text/plain;charset=UTF-8";
/** Content type of the final challenge submission. */
const FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";
/** `Sec-CH-UA-Platform` the reference flow fixes. */
const PLATFORM = '"Windows"';
/** `Sec-CH-UA-Bitness` the reference flow fixes. */
const BITNESS = '"64"';
/** `Sec-CH-UA-Arch` the reference flow fixes. */
const ARCH = '"x86"';
/** `Sec-CH-UA-Model` the reference flow fixes. */
const MODEL = '""';
/** `Sec-CH-UA-Mobile` the reference flow fixes. */
const MOBILE = "?0";

/** Request headers, in the order they are sent. */
export type HeaderList = Array<[name: string, value: string]>;

/** `Content-Length` of a text body: its size in UTF-8 bytes. */
function contentLength(body: string): string {
  return String(Buffer.byteLength(body, "utf8"));
}

/** The header sets of one browser, each named after the reference flow function it copies. */
export class HeaderSets {
  readonly #browser: CloudflareBrowser;

  constructor(browser: CloudflareBrowser) {
    this.#browser = browser;
  }

  /** Loading the challenge script (`get_5s_script`). */
  challengeScript(referer: string): HeaderList {
    const browser = this.#browser;
    return [
      ["sec-ch-ua-full-version-list", browser.secChUaFullVersionList],
      ["sec-ch-ua-platform", PLATFORM],
      ["sec-ch-ua", browser.secChUa],
      ["sec-ch-ua-bitness", BITNESS],
      ["sec-ch-ua-model", MODEL],
      ["sec-ch-ua-mobile", MOBILE],
      ["sec-ch-ua-arch", ARCH],
      ["sec-ch-ua-full-version", browser.secChUaFullVersion],
      ["user-agent", browser.userAgent],
      ["sec-ch-ua-platform-version", browser.secChUaPlatformVersion],
      ["accept", "*/*"],
      ["sec-fetch-site", "same-origin"],
      ["sec-fetch-mode", "no-cors"],
      ["sec-fetch-dest", "script"],
      ["referer", referer],
      ["accept-encoding", ACCEPT_ENCODING],
      ["accept-language", browser.acceptLanguage],
    ];
  }

  /**
   * Posting a payload to the challenge `first_flow_url` (`get_5s_first_flow`,
   * `post_small_array_payload`).
   */
  challengeFlow(body: string, cH: string, origin: string, referer: string): HeaderList {
    const browser = this.#browser;
    return [
      ["content-length", contentLength(body)],
      ["sec-ch-ua-full-version-list", browser.secChUaFullVersionList],
      ["sec-ch-ua-platform", PLATFORM],
      ["sec-ch-ua", browser.secChUa],
      ["sec-ch-ua-bitness", BITNESS],
      ["cf-chl-ra", "0"],
      ["sec-ch-ua-mobile", MOBILE],
      ["sec-ch-ua-model", MODEL],
      ["sec-ch-ua-arch", ARCH],
      ["sec-ch-ua-full-version", browser.secChUaFullVersion],
      ["user-agent", browser.userAgent],
      ["content-type", FLOW_CONTENT_TYPE],
      ["cf-chl", cH],
      ["sec-ch-ua-platform-version", browser.secChUaPlatformVersion],
      ["accept", "*/*"],
      ["origin", origin],
      ["sec-fetch-site", "same-origin"],
      ["sec-fetch-mode", "cors"],
      ["sec-fetch-dest", "empty"],
      ["referer", referer],
      ["accept-encoding", ACCEPT_ENCODING],
      ["accept-language", browser.acceptLanguage],
      // Where the jar's cookies go: lkrequest merges them into this explicit,
      // empty Cookie header.
      ["cookie", ""],
      ["priority", "u=1, i"],
    ];
  }

  /** Loading a Turnstile frame (`get_turnstile_page`). */
  turnstilePage(referer: string): HeaderList {
    const browser = this.#browser;
    return [
      ["sec-ch-ua", browser.secChUa],
      ["sec-ch-ua-mobile", MOBILE],
      ["sec-ch-ua-platform", PLATFORM],
      ["upgrade-insecure-requests", "1"],
      ["user-agent", browser.userAgent],
      ["accept", FRAME_ACCEPT],
      ["sec-fetch-site", "cross-site"],
      ["sec-fetch-mode", "navigate"],
      ["sec-fetch-user", "?1"],
      ["sec-fetch-dest", "iframe"],
      ["sec-fetch-storage-access", "active"],
      ["referer", referer],
      ["accept-encoding", ACCEPT_ENCODING],
      ["accept-language", browser.acceptLanguage],
      ["priority", "u=0, i"],
    ];
  }

  /**
   * Posting a payload to the Turnstile `second_flow_url`.
   *
   * `cookieSlot` adds the empty Cookie header the reference flow sends on the
   * first flow and click posts (`get_turnstile_first_flow`,
   * `post_click_array_payload`) but not on the big-array one
   * (`post_big_array_payload`).
   */
  turnstileFlow(
    body: string,
    turnstileCH: string,
    referer: string,
    cookieSlot: boolean,
  ): HeaderList {
    const browser = this.#browser;
    return [
      ["content-length", contentLength(body)],
      ["sec-ch-ua-platform", PLATFORM],
      ["user-agent", browser.userAgent],
      ["sec-ch-ua", browser.secChUa],
      ["content-type", FLOW_CONTENT_TYPE],
      ["cf-chl", turnstileCH],
      ["cf-chl-ra", "0"],
      ["sec-ch-ua-mobile", MOBILE],
      ["accept", "*/*"],
      ["origin", CHALLENGES_ORIGIN],
      ["sec-fetch-site", "same-origin"],
      ["sec-fetch-mode", "cors"],
      ["sec-fetch-dest", "empty"],
      ["sec-fetch-storage-access", "active"],
      ["referer", referer],
      ["accept-encoding", ACCEPT_ENCODING],
      ["accept-language", browser.acceptLanguage],
      ...(cookieSlot ? [["cookie", ""] as [string, string]] : []),
      ["priority", "u=1, i"],
    ];
  }

  /** Probing `status_url` (`get_status`). */
  statusProbe(): HeaderList {
    const browser = this.#browser;
    return [
      ["cache-control", "max-age=0"],
      ["user-agent", browser.userAgent],
      ["accept", "*/*"],
      ["sec-fetch-site", "same-origin"],
      ["sec-fetch-mode", "cors"],
      ["sec-fetch-dest", "empty"],
      ["accept-encoding", ACCEPT_ENCODING],
      ["accept-language", browser.acceptLanguage],
      ["priority", "u=1, i"],
    ];
  }

  /** Fetching the probe image at `png_url` (`get_png`). */
  imageProbe(referer: string): HeaderList {
    const browser = this.#browser;
    return [
      ["sec-ch-ua-platform", PLATFORM],
      ["user-agent", browser.userAgent],
      ["sec-ch-ua", browser.secChUa],
      ["sec-ch-ua-mobile", MOBILE],
      ["accept", IMAGE_ACCEPT],
      ["sec-fetch-site", "same-origin"],
      ["sec-fetch-mode", "no-cors"],
      ["sec-fetch-dest", "image"],
      ["sec-fetch-storage-access", "active"],
      ["referer", referer],
      ["accept-encoding", ACCEPT_ENCODING],
      ["accept-language", browser.acceptLanguage],
      ["priority", "i"],
    ];
  }

  /** Probing `token_url` for its `cf-chl-peek` header (`get_ok_token`). */
  tokenProbe(): HeaderList {
    const browser = this.#browser;
    return [
      ["pragma", "no-cache"],
      ["cache-control", "no-cache"],
      ["sec-ch-ua-platform", PLATFORM],
      ["user-agent", browser.userAgent],
      ["sec-ch-ua", browser.secChUa],
      ["sec-ch-ua-mobile", MOBILE],
      ["accept", "*/*"],
      ["origin", CHALLENGES_ORIGIN],
      ["sec-fetch-site", "same-site"],
      ["sec-fetch-mode", "cors"],
      ["sec-fetch-dest", "empty"],
      ["accept-encoding", ACCEPT_ENCODING],
      ["accept-language", browser.acceptLanguage],
      ["priority", "u=1, i"],
    ];
  }

  /** The final challenge submission, a form posted back to the page (`send_hash`). */
  challengeSubmit(body: string, origin: string, referer: string): HeaderList {
    const browser = this.#browser;
    return [
      ["content-length", contentLength(body)],
      ["cache-control", "max-age=0"],
      ["sec-ch-ua", browser.secChUa],
      ["sec-ch-ua-mobile", MOBILE],
      ["sec-ch-ua-full-version", browser.secChUaFullVersion],
      ["sec-ch-ua-arch", ARCH],
      ["sec-ch-ua-platform", PLATFORM],
      ["sec-ch-ua-platform-version", browser.secChUaPlatformVersion],
      ["sec-ch-ua-model", MODEL],
      ["sec-ch-ua-bitness", BITNESS],
      ["sec-ch-ua-full-version-list", browser.secChUaFullVersionList],
      ["origin", origin],
      ["content-type", FORM_CONTENT_TYPE],
      ["upgrade-insecure-requests", "1"],
      ["user-agent", browser.userAgent],
      ["accept", DOCUMENT_ACCEPT],
      ["sec-fetch-site", "same-origin"],
      ["sec-fetch-mode", "navigate"],
      ["sec-fetch-user", "?1"],
      ["sec-fetch-dest", "document"],
      ["referer", referer],
      ["accept-encoding", ACCEPT_ENCODING],
      ["accept-language", browser.acceptLanguage],
      ["cookie", ""],
      ["priority", "u=0, i"],
    ];
  }

  /** Loading the JSD or precursor script (`scrawl_jsd_page`). */
  jsdScript(): HeaderList {
    const browser = this.#browser;
    return [
      ["sec-ch-ua-platform", PLATFORM],
      ["user-agent", browser.userAgent],
      ["sec-ch-ua", browser.secChUa],
      ["sec-ch-ua-mobile", MOBILE],
      ["accept", "*/*"],
      ["sec-fetch-site", "same-origin"],
      ["sec-fetch-mode", "no-cors"],
      ["sec-fetch-dest", "script"],
      ["accept-encoding", ACCEPT_ENCODING],
      ["accept-language", browser.acceptLanguage],
    ];
  }

  /** Posting the JSD submission to `finally_url` (`solve_jsd`). */
  jsdSubmit(origin: string): HeaderList {
    const browser = this.#browser;
    return [
      ["sec-ch-ua-platform", PLATFORM],
      ["user-agent", browser.userAgent],
      ["sec-ch-ua", browser.secChUa],
      ["content-type", FLOW_CONTENT_TYPE],
      ["sec-ch-ua-mobile", MOBILE],
      ["accept", "*/*"],
      ["origin", origin],
      ["sec-fetch-site", "same-origin"],
      ["sec-fetch-mode", "cors"],
      ["sec-fetch-dest", "empty"],
      ["accept-encoding", ACCEPT_ENCODING],
      ["accept-language", browser.acceptLanguage],
      ["priority", "u=1, i"],
    ];
  }
}
