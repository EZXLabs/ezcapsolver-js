/**
 * The Cloudflare workflows.
 *
 * Every step is a `CloudFlareTaskProxyless` task on the synchronous endpoint;
 * between steps the caller's session fetches what the last one named. The
 * order and the parameters follow the reference flow (`CloudFlare.py`).
 *
 * @module
 */

import type { Session } from "lkrequest-js";

import type { CallOptions, EzCapSolverClient } from "../../client.js";
import { isApiError } from "../../errors.js";
import { type CloudflareSolution, turnstileScriptOf } from "../../solutions.js";
import type {
  CloudflareMainBody,
  CloudflareParams,
  CloudflareTurnstileScript,
  WithExtras,
} from "../../tasks.js";
import { sleep } from "../../transport.js";
import { CloudflareError } from "../errors.js";
import { randomSegment, SiteAddress, turnstilePageUrl } from "./address.js";
import { type KeptAnswer, stateOf } from "./cache.js";
import { type HeaderList, HeaderSets } from "./headers.js";
import { challengeToken, classify, parseChallengePage, parseJsdParams } from "./page.js";
import { cookies, get, post, type Reply } from "./session.js";
import type {
  CloudflareBrowser,
  CloudflareClearance,
  CloudflareTurnstileOptions,
  CloudflareTurnstileToken,
} from "./types.js";

/** Length, in characters, from which a big-array reply needs the click step. */
const CLICK_THRESHOLD = 12_000;
/** Pause before the click step, as the reference flow takes. */
const CLICK_DELAY_MS = 1_000;
/** Text of a challenge page, still there when a submission was not accepted. */
const STILL_CHALLENGED = "Just a moment...";
/** Error code of a step refusing the browser of step 1, which the service has retired. */
const UA_NOT_SUPPORTED = "Cloudflare_UA_NOT_SUPPORTED";
/** Error code of a step refusing the Turnstile version of step 10, which the service has retired. */
const TURNSTILE_VERSION_NOT_SUPPORTED = "Cloudflare_TURNSTILE_VERSION_NOT_SUPPORTED";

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
 * the final form back to the page; a JSD or precursor challenge loads its
 * script, runs step 11 and posts what it returns. Every request goes through
 * `session`, which stays open, so the cookies Cloudflare issues land in it:
 * keep using it for the site.
 *
 * Every step is a `CloudFlareTaskProxyless` task on the synchronous endpoint,
 * so a run costs 7 or 8 tasks for a challenge page (step 7 runs only when
 * Cloudflare asks for a click), or 1 for a JSD challenge. A step answering
 * `Cloudflare_UA_NOT_SUPPORTED` means the service has retired the browser: the
 * error is thrown, and the next {@link cloudflareBrowser} asks step 1 for a new
 * one. Build a session for it, fetch the page again and call this again.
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
  const site = SiteAddress.parse(websiteURL, "websiteURL");
  const kind = classify(html);
  if (kind === "plain") {
    client.logger?.info?.({}, "cloudflare did not challenge the page");
    return undefined;
  }
  const browser = await keptBrowser(client, options.signal);
  const run = new CloudflareRun(client, session, browser.value, site, options.signal);
  try {
    const clearance =
      kind === "challenge"
        ? await run.challengePage(html)
        : await run.jsd(html, kind === "precursor");
    client.logger?.info?.(
      { cookies: Object.keys(clearance.cookies).length },
      "cloudflare challenge passed",
    );
    return clearance;
  } catch (error) {
    forgetRetiredBrowser(client, browser, error);
    throw error;
  }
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
 * 10 are asked once per client and their answers kept for later runs. A step
 * answering `Cloudflare_TURNSTILE_VERSION_NOT_SUPPORTED` means the service has
 * retired that version: step 10 is asked again and steps 4 to 8 run once more
 * on the new one. When that one is refused too, the error is thrown and the
 * next run asks step 10 first. A step answering `Cloudflare_UA_NOT_SUPPORTED`
 * is thrown as it is with {@link solveCloudflareChallenge}, and the next
 * {@link cloudflareBrowser} asks step 1 for a new browser.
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
 * @throws CloudflareError when the run cannot go on: an unusable `websiteURL`,
 *   or a step answer missing what the next step needs.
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
  const site = SiteAddress.parse(websiteURL, "websiteURL");
  const browser = await keptBrowser(client, options.signal);
  const run = new CloudflareRun(client, session, browser.value, site, options.signal);
  try {
    const token = await run.turnstileToken({
      websiteKey,
      action: options.action ?? "",
      cdata: options.cdata ?? "",
    });
    client.logger?.info?.({}, "cloudflare turnstile token issued");
    return { token, browser: browser.value };
  } catch (error) {
    forgetRetiredBrowser(client, browser, error);
    throw error;
  }
}

/**
 * The browser to present: the one an earlier step 1 of this client named, or,
 * the first time, a new one.
 */
function keptBrowser(
  client: EzCapSolverClient,
  signal: AbortSignal | undefined,
): Promise<KeptAnswer<CloudflareBrowser>> {
  return stateOf(client).browser.get(
    () => fetchBrowser(client, signal),
    signal,
    "waiting for cloudflare step 1",
  );
}

/** Step 1: the browser identity the service supports. */
async function fetchBrowser(
  client: EzCapSolverClient,
  signal: AbortSignal | undefined,
): Promise<CloudflareBrowser> {
  const answer = await runStep(client, { step: 1 }, signal);
  const browser: CloudflareBrowser = Object.freeze({
    userAgent: requiredText(answer.user_agent, 1, "user_agent"),
    secChUa: requiredText(answer.sec_ch_ua, 1, "sec_ch_ua"),
    secChUaFullVersion: requiredText(answer.sec_ch_ua_full_version, 1, "sec_ch_ua_full_version"),
    secChUaFullVersionList: requiredText(
      answer.sec_ch_ua_full_version_list,
      1,
      "sec_ch_ua_full_version_list",
    ),
    acceptLanguage: requiredText(answer.accept_language, 1, "accept_language"),
    secChUaPlatformVersion: requiredText(
      answer.sec_ch_ua_platform_version,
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

/** Step 10: the Turnstile version the service supports. */
async function fetchTurnstileVersion(
  client: EzCapSolverClient,
  signal: AbortSignal | undefined,
): Promise<string> {
  const answer = await runStep(client, { step: 10 }, signal);
  const nowVersion = requiredText(answer.now_version, 10, "now_version");
  client.logger?.info?.(
    { nowVersion },
    "cloudflare step 10 named the Turnstile version; later runs reuse it",
  );
  return nowVersion;
}

/**
 * Runs one `CloudFlareTaskProxyless` step and returns its answer.
 *
 * A failure is logged with the step's number, which the error does not carry,
 * and thrown.
 */
async function runStep(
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
 * Drops `browser` when `error` reports the service retired it.
 *
 * The session belongs to the caller, so only the caller can start over with a
 * new browser; the next {@link cloudflareBrowser} asks step 1 for one.
 */
function forgetRetiredBrowser(
  client: EzCapSolverClient,
  browser: KeptAnswer<CloudflareBrowser>,
  error: unknown,
): void {
  if (!hasErrorCode(error, UA_NOT_SUPPORTED)) return;
  stateOf(client).browser.discard(browser);
  client.logger?.warn?.(
    { userAgent: browser.value.userAgent },
    "the service no longer supports the cloudflare browser; the next cloudflareBrowser() asks step 1 for a new one",
  );
}

/** A standalone Turnstile widget, as the caller names it. */
interface Widget {
  readonly websiteKey: string;
  readonly action: string;
  readonly cdata: string;
}

/**
 * One run of the Turnstile steps 4 to 8: the page to load, and the flow it
 * belongs to.
 */
type TurnstileRun =
  | {
      /** The Turnstile a challenge page embeds. */
      readonly kind: "challenge";
      readonly pageUrl: string;
      readonly mainBody: CloudflareMainBody;
      /** The payload of step 3. */
      readonly firstFlowPayload: unknown;
      /** The payload of step 2. */
      readonly scriptPayload: unknown;
    }
  | {
      /** A standalone widget. */
      readonly kind: "standalone";
      readonly pageUrl: string;
      readonly widget: Widget;
    };

/** What step 2 named: where the challenge flow posts, and its first payload. */
interface FirstScript {
  readonly payload: unknown;
  readonly firstFlowUrl: string;
  readonly encodePayload: string;
}

/** What step 3 named: the Turnstile page the challenge embeds. */
interface FirstFlow {
  readonly payload: unknown;
  readonly turnPageUrl: string;
}

/** What step 5 named, fetched: the input of step 6. */
interface Probed {
  readonly payload: unknown;
  readonly status: string;
  readonly png: string;
  readonly okToken: string;
}

/** One run: the client, the caller's session, the browser it presents and the page address. */
class CloudflareRun {
  readonly #headers: HeaderSets;

  constructor(
    private readonly client: EzCapSolverClient,
    private readonly session: Session,
    private readonly browser: CloudflareBrowser,
    private readonly site: SiteAddress,
    private readonly signal: AbortSignal | undefined,
  ) {
    this.#headers = new HeaderSets(browser);
  }

  /**
   * Clears a challenge page: steps 2 and 3, the Turnstile the page embeds,
   * then step 9 and the final submission (`solve_normal_challenge`).
   */
  async challengePage(page: string): Promise<CloudflareClearance> {
    const mainBody = parseChallengePage(page, this.site.origin());
    // Read up front: without it the final submission cannot be made, and
    // finding that out after step 9 would waste every step before it.
    const submitReferer = this.site.submitReferer(challengeToken(mainBody.cUPMDTk));
    const firstScript = await this.#firstScript(mainBody);
    const firstFlow = await this.#firstFlow(mainBody, firstScript);
    const smallArray = await this.#turnstileCore({
      kind: "challenge",
      pageUrl: firstFlow.turnPageUrl,
      mainBody,
      firstFlowPayload: firstFlow.payload,
      scriptPayload: firstScript.payload,
    });
    return this.#finalSubmit(mainBody, firstScript, smallArray, submitReferer);
  }

  /** Step 2: loads the challenge script the page names and has the service read it. */
  async #firstScript(mainBody: CloudflareMainBody): Promise<FirstScript> {
    const script = await this.#get(
      this.site.origin() + mainBody.url,
      this.#headers.challengeScript(mainBody.concat_historyReplaceState),
    );
    const answer = await this.#step({
      step: 2,
      sec_ch_ua_full_version: this.browser.secChUaFullVersion,
      websiteURL: this.site.websiteUrl(),
      first_script_text: encodeText(script.text()),
      main_body: mainBody,
    });
    return {
      payload: requiredJson(answer.payload, 2, "payload"),
      firstFlowUrl: requiredText(answer.first_flow_url, 2, "first_flow_url"),
      encodePayload: requiredText(answer.encodePayload, 2, "encodePayload"),
    };
  }

  /** Step 3: posts the step 2 payload and has the service read the reply. */
  async #firstFlow(mainBody: CloudflareMainBody, firstScript: FirstScript): Promise<FirstFlow> {
    const websiteUrl = this.site.websiteUrl();
    const body = firstScript.encodePayload;
    const reply = await this.#post(
      firstScript.firstFlowUrl,
      this.#headers.challengeFlow(body, mainBody.cH, this.site.origin(), websiteUrl),
      body,
    );
    const answer = await this.#step({
      step: 3,
      first_flow_5s: reply.text(),
      websiteURL: websiteUrl,
      script_5s_payload: firstScript.payload,
      script_5s_first_flow_url: firstScript.firstFlowUrl,
      main_body: mainBody,
    });
    return {
      payload: requiredJson(answer.payload, 3, "payload"),
      turnPageUrl: requiredText(answer.turnPageUrl, 3, "turnPageUrl"),
    };
  }

  /**
   * Posts the small-array payload, then has step 9 build the final form and
   * submits it back to the page (`send_hash`).
   */
  async #finalSubmit(
    mainBody: CloudflareMainBody,
    firstScript: FirstScript,
    smallArray: string,
    submitReferer: string,
  ): Promise<CloudflareClearance> {
    const origin = this.site.origin();
    const websiteUrl = this.site.websiteUrl();
    const reply = await this.#post(
      firstScript.firstFlowUrl,
      this.#headers.challengeFlow(smallArray, mainBody.cH, origin, websiteUrl),
      smallArray,
    );
    const final = await this.#step({
      step: 9,
      small_array_response: reply.text(),
      script_5s_payload: firstScript.payload,
      main_body: mainBody,
    });
    const form = requiredText(final.encodePayload, 9, "encodePayload");

    const verdict = await this.#post(
      websiteUrl,
      this.#headers.challengeSubmit(form, origin, submitReferer),
      form,
    );
    const body = verdict.text();
    if (verdict.status === 403 && body.includes(STILL_CHALLENGED)) {
      throw new CloudflareError(
        "the 5-second challenge was not cleared: the submission came back as the challenge page",
      );
    }
    return {
      cookies: this.#cookies(),
      // A redirect carries no page; the caller follows it with the cookies.
      body: verdict.status === 302 ? "" : body,
      browser: this.browser,
    };
  }

  /**
   * Clears a JSD or precursor challenge: its redirected script, step 11, and
   * the submission it returns (`solve_jsd`).
   */
  async jsd(page: string, isPrecursor: boolean): Promise<CloudflareClearance> {
    const origin = this.site.origin();
    const params = parseJsdParams(page);
    const kind = isPrecursor ? "precursor" : "jsd";
    const script = await this.#jsdScript(kind, params.r);

    const answer = await this.#step({
      step: 11,
      sec_ch_ua_full_version: this.browser.secChUaFullVersion,
      jsd_page: {
        params_r: params.r,
        params_t: params.t,
        params_api: params.api,
        script_text: encodeText(script),
      },
      websiteURL: this.site.websiteUrl(),
      is_precursor: isPrecursor,
    });
    const finallyUrl = requiredText(answer.finally_url, 11, "finally_url");
    const submission = requiredText(answer.encodePayload, 11, "encodePayload");

    const verdict = await this.#post(finallyUrl, this.#headers.jsdSubmit(origin), submission);
    if (verdict.status !== 200) {
      throw new CloudflareError(
        `the ${kind} submission was rejected with status ${verdict.status}`,
      );
    }
    return { cookies: this.#cookies(), body: "", browser: this.browser };
  }

  /**
   * The JSD or precursor script, which `main.js` redirects to within the
   * site's origin (`scrawl_jsd_page`).
   */
  async #jsdScript(kind: string, ray: string): Promise<string> {
    const mainJs = new URL(
      `${this.site.origin()}/cdn-cgi/challenge-platform/scripts/${kind}/main.js`,
    );
    mainJs.searchParams.append("ray", ray);
    const redirect = await this.#get(mainJs.href, this.#headers.jsdScript());
    if (redirect.status !== 302) {
      throw new CloudflareError(
        `the ${kind} script answered ${redirect.status} instead of a redirect`,
      );
    }
    const location = redirect.header("location");
    if (location === undefined) {
      throw new CloudflareError(`the ${kind} script redirect has no location`);
    }
    let target: URL;
    try {
      target = new URL(location, mainJs);
    } catch (error) {
      throw new CloudflareError(`the ${kind} script redirect \`${location}\`: ${messageOf(error)}`);
    }
    // Follow only a redirect that stays on the site's origin: one anywhere else
    // could aim the session at any host, internal ones included, and hand what
    // answers to step 11.
    if (target.origin !== mainJs.origin) {
      throw new CloudflareError(`the ${kind} script redirects off the site's origin`);
    }
    return (await this.#get(target.href, this.#headers.jsdScript())).text();
  }

  /**
   * Works through a standalone widget at the kept Turnstile version and
   * returns its token.
   *
   * When a step reports that version retired, step 10 is asked again and
   * steps 4 to 8 run once more on the new one, in the same session. A new
   * version refused as well is dropped too, so the next run asks step 10
   * first.
   */
  async turnstileToken(widget: Widget): Promise<string> {
    const versions = stateOf(this.client).turnstileVersion;
    const kept = await this.#keptTurnstileVersion();
    try {
      return await this.#standaloneTurnstile(widget, kept.value);
    } catch (error) {
      if (!hasErrorCode(error, TURNSTILE_VERSION_NOT_SUPPORTED)) throw error;
      versions.discard(kept);
      this.client.logger?.warn?.(
        { nowVersion: kept.value },
        "the service no longer supports the kept Turnstile version; asking step 10 again and retrying the widget once",
      );
    }

    const replacement = await this.#keptTurnstileVersion();
    try {
      return await this.#standaloneTurnstile(widget, replacement.value);
    } catch (error) {
      if (hasErrorCode(error, TURNSTILE_VERSION_NOT_SUPPORTED)) {
        versions.discard(replacement);
        this.client.logger?.warn?.(
          { nowVersion: replacement.value },
          "the service no longer supports the Turnstile version either; the next run asks step 10 again",
        );
      }
      throw error;
    }
  }

  /**
   * The Turnstile version standalone widgets load: the one an earlier step 10
   * of this client named, or, the first time, a new one.
   */
  #keptTurnstileVersion(): Promise<KeptAnswer<string>> {
    return stateOf(this.client).turnstileVersion.get(
      () => fetchTurnstileVersion(this.client, this.signal),
      this.signal,
      "waiting for cloudflare step 10",
    );
  }

  /** Steps 4 to 8 on a standalone widget whose page is at Turnstile version `nowVersion`. */
  #standaloneTurnstile(widget: Widget, nowVersion: string): Promise<string> {
    const pageUrl = turnstilePageUrl(
      stateOf(this.client).challengesOrigin,
      nowVersion,
      randomSegment(),
      widget.websiteKey,
    );
    return this.#turnstileCore({ kind: "standalone", pageUrl, widget });
  }

  /**
   * Steps 4 to 8 on one Turnstile, shared by the challenge and the Turnstile
   * challenge flows. Returns the `encodePayload` of step 8: the small-array
   * payload of a challenge page, or the token of a standalone widget.
   */
  async #turnstileCore(run: TurnstileRun): Promise<string> {
    const script = await this.#turnstileScript(run);
    const probed = await this.#probe(run, script);
    const bigArray = await this.#step({
      step: 6,
      turnstile_first_flow_data_payload: probed.payload,
      png_base64: probed.png,
      ok_token: probed.okToken,
      status: probed.status,
      turnstile_script_payload: script.payload,
    });
    const bigArrayPayload = requiredJson(bigArray.payload, 6, "payload");
    const bigArrayBody = requiredText(bigArray.encodePayload, 6, "encodePayload");
    const { reply, clicked } = await this.#bigArrayReply(
      run,
      script,
      bigArrayPayload,
      bigArrayBody,
    );

    if (run.kind === "challenge") {
      // Only a challenge page waits; a standalone widget goes straight on.
      await sleep(
        stateOf(this.client).smallFlowDelayMs,
        this.signal,
        "wait before cloudflare step 8",
      );
    }
    const smallFlow = await this.#step({
      step: 8,
      small_flow: reply,
      is_click: clicked,
      turnstile_script_payload: script.payload,
      big_array_payload: bigArrayPayload,
      ...(run.kind === "challenge"
        ? { first_flow_data_5s_payload: run.firstFlowPayload, script_5s_payload: run.scriptPayload }
        : {}),
    });
    return requiredText(smallFlow.encodePayload, 8, "encodePayload");
  }

  /** Step 4: loads the Turnstile page and has the service read it. */
  async #turnstileScript(run: TurnstileRun): Promise<CloudflareTurnstileScript> {
    const websiteUrl = this.site.websiteUrl();
    const page = await this.#get(run.pageUrl, this.#headers.turnstilePage(websiteUrl));
    const answer = await this.#step({
      step: 4,
      turnstile_page: encodeText(page.text()),
      websiteURL: websiteUrl,
      first_flow_data_5s_turnPageUrl: run.pageUrl,
      ...(run.kind === "challenge"
        ? { first_flow_data_5s_payload: run.firstFlowPayload, main_body: run.mainBody }
        : // A standalone widget sends both, even empty.
          { action: run.widget.action, cdata: run.widget.cdata }),
    });
    const script = turnstileScriptOf(answer);
    if (script === undefined) {
      throw new CloudflareError("step 4 returned an incomplete Turnstile script");
    }
    return script;
  }

  /**
   * Step 5 and its probes: posts the step 4 payload, has the service read the
   * reply, and fetches the three probes it names.
   */
  async #probe(run: TurnstileRun, script: CloudflareTurnstileScript): Promise<Probed> {
    const reply = await this.#post(
      script.second_flow_url,
      this.#headers.turnstileFlow(script.encodePayload, script.TurnstilecH, run.pageUrl, true),
      script.encodePayload,
    );
    const probes = await this.#step({
      step: 5,
      websiteURL: this.site.websiteUrl(),
      turnstile_first_flow: reply.text(),
      first_flow_data_5s_turnPageUrl: run.pageUrl,
      turnstile_script: script,
    });
    const payload = requiredJson(probes.payload, 5, "payload");
    const statusUrl = requiredText(probes.status_url, 5, "status_url");
    const pngUrl = requiredText(probes.png_url, 5, "png_url");
    const tokenUrl = requiredText(probes.token_url, 5, "token_url");
    return {
      payload,
      status: await this.#probeStatus(statusUrl),
      png: await this.#probeImage(pngUrl, run.pageUrl),
      okToken: await this.#probeToken(tokenUrl),
    };
  }

  /**
   * Posts the step 6 payload and returns the reply step 8 reads: that one, or,
   * when it asks for a click, the reply to the step 7 payload. Whether step 7
   * ran comes back too, for step 8's `is_click`.
   */
  async #bigArrayReply(
    run: TurnstileRun,
    script: CloudflareTurnstileScript,
    bigArrayPayload: unknown,
    body: string,
  ): Promise<{ reply: string; clicked: boolean }> {
    const reply = await this.#post(
      script.second_flow_url,
      this.#headers.turnstileFlow(body, script.TurnstilecH, run.pageUrl, false),
      body,
    );
    const text = reply.text();
    if (codePointCount(text) < CLICK_THRESHOLD) return { reply: text, clicked: false };

    this.client.logger?.debug?.({}, "the big-array reply asks for a click");
    await sleep(CLICK_DELAY_MS, this.signal, "wait before the cloudflare click step");
    const click = await this.#step({
      step: 7,
      big_array_response: text,
      big_array_payload: bigArrayPayload,
      first_flow_data_5s_turnPageUrl: run.pageUrl,
      turnstile_script: script,
    });
    const clickBody = requiredText(click.encodePayload, 7, "encodePayload");
    const clickReply = await this.#post(
      script.second_flow_url,
      this.#headers.turnstileFlow(clickBody, script.TurnstilecH, run.pageUrl, true),
      clickBody,
    );
    return { reply: clickReply.text(), clicked: true };
  }

  /** `status_<code>` of the status probe, retrying a failed request once (`get_status`). */
  async #probeStatus(url: string): Promise<string> {
    const reply = await this.#getRetried(url, () => this.#headers.statusProbe());
    return `status_${reply.status}`;
  }

  /**
   * The probe image as base64, retrying a failed request once (`get_png`). An
   * empty body, or one that is not a PNG, ends the run.
   */
  async #probeImage(url: string, referer: string): Promise<string> {
    const reply = await this.#getRetried(url, () => this.#headers.imageProbe(referer));
    if (reply.body.length === 0) throw new CloudflareError("the probe image is empty");
    const mediaType = (reply.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
    if (mediaType !== "image/png") {
      throw new CloudflareError(`the probe image is \`${mediaType ?? ""}\`, not a PNG`);
    }
    return Buffer.from(reply.body).toString("base64");
  }

  /**
   * The `cf-chl-peek` header of the token probe, or an empty string when the
   * request fails or the header is missing (`get_ok_token`). A cancelled run
   * ends here rather than going on as if the probe had failed.
   */
  async #probeToken(url: string): Promise<string> {
    try {
      const reply = await this.#get(url, this.#headers.tokenProbe());
      return reply.header("cf-chl-peek")?.trim() ?? "";
    } catch (error) {
      if (this.signal?.aborted) throw error;
      this.client.logger?.debug?.(
        { error: messageOf(error) },
        "the token probe failed; going on without its token",
      );
      return "";
    }
  }

  /** Sends a GET, and once more when it fails, unless the run was cancelled. */
  async #getRetried(url: string, headers: () => HeaderList): Promise<Reply> {
    try {
      return await this.#get(url, headers());
    } catch (error) {
      if (this.signal?.aborted) throw error;
      return this.#get(url, headers());
    }
  }

  /** Runs one step of this run. */
  #step(params: WithExtras<CloudflareParams>): Promise<CloudflareSolution> {
    return runStep(this.client, params, this.signal);
  }

  /** Sends a GET through the session. The status is not checked. */
  #get(url: string, headers: HeaderList): Promise<Reply> {
    return get(this.session, url, headers, this.signal);
  }

  /** Sends a POST with a text body through the session. The status is not checked. */
  #post(url: string, headers: HeaderList, body: string): Promise<Reply> {
    return post(this.session, url, headers, body, this.signal);
  }

  /** What the session holds for the page. */
  #cookies(): Record<string, string> {
    return cookies(this.session, this.site.websiteUrl());
  }
}

/** Fails a call without a session. */
function requireSession(session: Session): void {
  if (session === undefined || session === null) {
    throw new CloudflareError("a session is required");
  }
}

/** A text field the next step needs, which a step must have answered with. */
function requiredText(value: unknown, step: number, field: string): string {
  if (typeof value !== "string") throw missing(step, field);
  return value;
}

/** An opaque payload the next step takes back, which a step must have answered with. */
function requiredJson(value: unknown, step: number, field: string): unknown {
  if (value === undefined || value === null) throw missing(step, field);
  return value;
}

/** The error for a field the next step needs that a step left out. */
function missing(step: number, field: string): CloudflareError {
  return new CloudflareError(`step ${step} returned no \`${field}\``);
}

/** Whether `error` is the service refusing a step with `code`. */
function hasErrorCode(error: unknown, code: string): boolean {
  return isApiError(error) && error.errorCode === code;
}

/** Text as base64, the way pages and scripts travel to the service. */
function encodeText(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

/** How many characters, rather than UTF-16 units, `text` holds. */
function codePointCount(text: string): number {
  let count = 0;
  for (const _character of text) count++;
  return count;
}

/** The message of a caught value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
