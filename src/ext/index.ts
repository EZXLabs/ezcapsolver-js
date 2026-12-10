/**
 * Workflows that run the whole flow around a task type in one call: fetching
 * the protected pages, chaining the steps of the task, and submitting the
 * answer.
 *
 * Each workflow is a function named `solve<X>Challenge` that takes the
 * `EzCapSolverClient` its API calls go through:
 *
 * ```ts
 * import { EzCapSolverClient } from "ezcapsolver-js";
 * import { solveDataDomeChallenge } from "ezcapsolver-js/ext";
 *
 * const client = new EzCapSolverClient({ clientKey: "YOUR_API_KEY" });
 * const cookie = await solveDataDomeChallenge(client, {
 *   targetUrl: "https://example.com/signup",
 *   userAgent,
 *   proxy: "http://user:pass@host:port",
 * });
 * ```
 *
 * - DataDome: {@link solveDataDomeChallenge} fetches the page itself, through
 *   a session it opens for the run.
 * - Cloudflare: {@link solveCloudflareChallenge} clears the challenge on a
 *   page you fetched, and {@link solveCloudflareTurnstileChallenge} gets the
 *   token of a standalone Turnstile widget. Both run through your own
 *   lkrequest-js session, so the cookies Cloudflare issues stay in it, and
 *   {@link cloudflareBrowser} names the browser to build it for. The client
 *   keeps what steps 1 and 10 name, for every run made with it.
 *
 * The browser side of a workflow runs on `lkrequest-js`, a Node.js HTTP client
 * with browser TLS fingerprints. It is an optional peer dependency, so install
 * it alongside this package to use a workflow: `npm install lkrequest-js`.
 * The main `ezcapsolver-js` entry does not load it.
 *
 * @module
 */

export type {
  CloudflareBrowser,
  CloudflareClearance,
  CloudflareTurnstileOptions,
  CloudflareTurnstileToken,
} from "./cloudflare/types.js";
export {
  cloudflareBrowser,
  solveCloudflareChallenge,
  solveCloudflareTurnstileChallenge,
} from "./cloudflare/workflow.js";
export type { DataDomeChallenge, DataDomeCookie } from "./datadome/types.js";
export { solveDataDomeChallenge } from "./datadome/workflow.js";
export {
  BrowserRequestError,
  CloudflareBrowserRequestError,
  CloudflareError,
  DataDomeError,
  isBrowserRequestError,
  isCloudflareBrowserRequestError,
  isCloudflareError,
  isDataDomeError,
} from "./errors.js";
