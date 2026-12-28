/**
 * Get a Cloudflare Turnstile token step by step, without a proxy.
 *
 * Task type: `CloudFlareTaskProxyless`
 *
 * The service never visits the site here. Every step runs through the
 * synchronous endpoint and answers with what to request next; your own client
 * sends those requests, with the headers from step 1 and a TLS fingerprint that
 * matches that browser. This file walks the standalone Turnstile flow, the
 * shortest of the three:
 *
 * 1. Steps 1 and 10 return the browser to impersonate and the Turnstile path
 *    version. Run them again when a later step reports either unsupported.
 * 2. Load the Turnstile page, built from that version and the site key, and
 *    send it to step 4. Post the bytes its `encodePayload` stands for (it is
 *    base64) to `second_flow_url` as `application/octet-stream`, with
 *    `TurnstilecH` as the `cf-chl` header.
 * 3. Step 5 reads the reply and names three probes. Fetch them, then step 6
 *    builds the big-array payload; post it the same way.
 * 4. A reply of 12 000 characters or more needs step 7's click payload, whose
 *    reply then stands in for it.
 * 5. Step 8 turns the last reply into the token, told whether step 7 ran.
 *
 * A challenge page runs steps 2 to 9 around the same core, and a JSD or
 * precursor page takes step 11 alone; `CloudflareParams` describes both.
 *
 * Run: node --experimental-strip-types examples/cloudflare/cloudflare-task-proxyless.ts
 * (Node 23.6 and later need no flag.)
 */

import { randomInt } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import { EzCapSolverClient, turnstileScriptOf } from "ezcapsolver-js";

/** The page the widget sits on, with `/` as its path. */
const WEBSITE_URL = "https://example.com/";
/** The widget's site key. */
const WEBSITE_KEY = "0x4AAAAAAA...";
/** The widget's action; an empty string when it sets none. */
const ACTION = "login";
/** The widget's cdata; an empty string when it sets none. */
const CDATA = "";
/** The reply length, in characters, from which step 7 is needed. */
const CLICK_THRESHOLD = 12_000;

// What your own client captures between the steps.
/** The Turnstile page, base64-encoded. */
const TURNSTILE_PAGE_B64 = "base64_encoded_turnstile_page";
/** The reply to posting step 4's payload. */
const FIRST_FLOW_REPLY = "reply_to_the_step_4_payload";
/** The image at `png_url`, base64-encoded. */
const PNG_B64 = "base64_encoded_png";
/** The `desc` of the image's `Server-Timing` header; an empty string when it has none. */
const SERVER_TIMING_DESC = "";
/** The `cf-chl-peek` header of `token_url`; an empty string when it is absent. */
const OK_TOKEN = "";
/** The `cf-chl-request-receipt` header of `status_url`; an empty string when it is absent. */
const PROBE_STATUS = "";
/** The reply to posting step 6's payload. */
const BIG_ARRAY_REPLY = "reply_to_the_step_6_payload";
/** The reply to posting step 7's payload. */
const CLICK_REPLY = "reply_to_the_step_7_payload";

/** Five characters from `[a-z0-9]`: the random segment of a Turnstile page address. */
function randomSegment(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  return Array.from({ length: 5 }, () => alphabet[randomInt(alphabet.length)]).join("");
}

const client = new EzCapSolverClient({ clientKey: "YOUR_API_KEY" });

// Steps 1 and 10: the browser to impersonate, and the Turnstile version.
const browser = await client.syncSolveCloudFlareTaskProxyless({ step: 1 });
console.log(`User-Agent: ${browser.solution.user_agent ?? "-"}`);
const version = await client.syncSolveCloudFlareTaskProxyless({ step: 10 });
const nowVersion = version.solution.now_version ?? "";

// Load this page with your own client, then hand it to step 4.
const pageUrl =
  `https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/${nowVersion}` +
  `/turnstile/f/av0/rch/${randomSegment()}/${WEBSITE_KEY}/light/fbE/new/normal?lang=auto`;
const scriptAnswer = await client.syncSolveCloudFlareTaskProxyless({
  step: 4,
  websiteURL: WEBSITE_URL,
  turnstile_page: TURNSTILE_PAGE_B64,
  first_flow_data_5s_turnPageUrl: pageUrl,
  // Both go out, even when the widget sets neither.
  action: ACTION,
  cdata: CDATA,
});
const script = turnstileScriptOf(scriptAnswer.solution);
if (script === undefined) throw new Error("step 4 left out part of the Turnstile script");
// Post the bytes script.encodePayload stands for (base64-decode it) to this
// URL, with script.TurnstilecH as the `cf-chl` header.
console.log(`Flow URL:   ${script.second_flow_url}`);

// Step 5: what to probe before the big-array payload.
const probes = await client.syncSolveCloudFlareTaskProxyless({
  step: 5,
  websiteURL: WEBSITE_URL,
  turnstile_first_flow: FIRST_FLOW_REPLY,
  first_flow_data_5s_turnPageUrl: pageUrl,
  turnstile_script: script,
});
// Fetch png_url, token_url and status_url for the next four values.
console.log(`Image:      ${probes.solution.png_url ?? "-"}`);

// Step 6: the big-array payload, posted the same way as step 4's.
const bigArray = await client.syncSolveCloudFlareTaskProxyless({
  step: 6,
  turnstile_first_flow_data_payload: probes.solution.payload,
  png_base64: PNG_B64,
  server_timing_desc: SERVER_TIMING_DESC,
  ok_token: OK_TOKEN,
  status: PROBE_STATUS,
  turnstile_script_payload: script.payload,
});

// Step 7, only for a long reply: a click payload, whose reply stands in.
let lastReply = BIG_ARRAY_REPLY;
const clicked = [...BIG_ARRAY_REPLY].length >= CLICK_THRESHOLD;
if (clicked) {
  await sleep(1_000);
  const click = await client.syncSolveCloudFlareTaskProxyless({
    step: 7,
    big_array_response: BIG_ARRAY_REPLY,
    big_array_payload: bigArray.solution.payload,
    first_flow_data_5s_turnPageUrl: pageUrl,
    turnstile_script: script,
  });
  // Post it the same way, and carry on with its reply.
  console.log(`Click:      ${click.solution.encodePayload?.length ?? 0} characters`);
  lastReply = CLICK_REPLY;
}

// Step 8: the token, from the last reply and whether step 7 ran.
const token = await client.syncSolveCloudFlareTaskProxyless({
  step: 8,
  small_flow: lastReply,
  is_click: clicked,
  turnstile_script_payload: script.payload,
  big_array_payload: bigArray.solution.payload,
});
console.log(`Token:      ${token.solution.encodePayload?.slice(0, 64) ?? "-"}...`);
console.log(`Balance:    ${await client.getBalance()}`);
