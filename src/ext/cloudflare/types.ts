/**
 * What the Cloudflare workflows take and return.
 *
 * @module
 */

import type { CallOptions } from "../../client.js";

/**
 * A browser identity the service supports, as step 1 returns it.
 *
 * The workflows send these headers on every request through your session,
 * whose TLS fingerprint should be that of the same Chrome version. Send them
 * when you fetch the page too.
 */
export interface CloudflareBrowser {
  /** The `User-Agent` header. */
  readonly userAgent: string;
  /** The `Sec-CH-UA` header. */
  readonly secChUa: string;
  /** The `Sec-CH-UA-Full-Version` header. */
  readonly secChUaFullVersion: string;
  /** The `Sec-CH-UA-Full-Version-List` header. */
  readonly secChUaFullVersionList: string;
  /** The `Accept-Language` header. */
  readonly acceptLanguage: string;
  /** The `Sec-CH-UA-Platform-Version` header. */
  readonly secChUaPlatformVersion: string;
}

/** What clearing a Cloudflare challenge leaves behind. */
export interface CloudflareClearance {
  /**
   * Cookies the session holds for the page, `cf_clearance` among them; the
   * session keeps them too. When a name appears more than once, the first one
   * is kept.
   */
  cookies: Record<string, string>;
  /**
   * Body of the response to the final submission of a challenge page; when that
   * submission answered with a redirect, the response headers as a JSON object
   * instead, `location` among them. Empty for a JSD challenge.
   */
  body: string;
  /**
   * The browser the run presented itself as. The cookies are tied to it: send
   * these headers, with a matching TLS fingerprint and from the same IP, on
   * every request that carries them.
   */
  browser: CloudflareBrowser;
}

/** A Turnstile token, and the browser it was produced for. */
export interface CloudflareTurnstileToken {
  /** The value to submit with the protected form. */
  token: string;
  /**
   * The browser the run presented itself as; submit the token with these
   * headers.
   */
  browser: CloudflareBrowser;
}

/** The widget's own settings, and the options of the call. */
export interface CloudflareTurnstileOptions extends CallOptions {
  /** The widget's `action`. Defaults to an empty string, for a widget that sets none. */
  action?: string | undefined;
  /** The widget's `cdata`. Defaults to an empty string, for a widget that sets none. */
  cdata?: string | undefined;
}
