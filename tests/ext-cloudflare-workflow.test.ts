import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { isDeepStrictEqual } from "node:util";

import { Client, type Session } from "lkrequest-js";
import { afterEach, describe, expect, it } from "vitest";

import { EzCapSolverClient } from "../src/client.js";
import { isApiError, isTransportError } from "../src/errors.js";
import { stateOf } from "../src/ext/cloudflare/cache.js";
import {
  cloudflareBrowser,
  isCloudflareBrowserRequestError,
  isCloudflareError,
  solveCloudflareChallenge,
  solveCloudflareTurnstileChallenge,
} from "../src/ext/index.js";
import type { LogFields, Logger } from "../src/logger.js";

/**
 * The Cloudflare workflows end to end, against one local server standing in
 * for the protected site, Cloudflare and the EzCaptchaSolver API. The browser
 * side runs on the real lkrequest-js addon, through a session built the way a
 * caller builds one.
 */

const PNG = Buffer.from("\x89PNG\r\n\x1a\nimage", "latin1");
const TURNSTILE_PAGE = "<html>turnstile</html>";
const CHALLENGE_SCRIPT_PATH = "/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1";
const JSD_SUBMIT_PATH = "/cdn-cgi/challenge-platform/h/b/jsd/r/ray9";
const JSD_SCRIPT_PATH = "/cdn-cgi/challenge-platform/h/b/scripts/jsd/abc/main.js";
/** The page a standalone widget sits on. */
const WIDGET_PAGE = "https://example.com/login";
/** A challenge page, cut down to what the flow reads. */
const CHALLENGE_PAGE = String.raw`<html><head><title>Just a moment...</title></head><body><script>(function(){window._cf_chl_opt = {cvId: '3',cZone: 'example.com',cType: 'managed',cRay: 'ray123',cH: 'ch-value',cUPMDTk: "\/?__cf_chl_tk=tk123",cFPWv: 'b',cITimeS: '1733650000',cTplC: 0,fa: "\/?__cf_chl_f_tk=fa123",md: 'md-value',mdrd: 'mdrd-value'};var cpo = document.createElement('script');cpo.src = '/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1?ray=ray123';history.replaceState(null, null, "\/?__cf_chl_rt_tk=rt123" + window._cf_chl_opt.cOgUHash);document.getElementsByTagName('head')[0].appendChild(cpo);}());</script></body></html>`;
/** The options object of {@link CHALLENGE_PAGE} as compact JSON, in source order. */
const OPTIONS_JSON =
  '{"cvId":"3","cZone":"example.com","cType":"managed","cRay":"ray123","cH":"ch-value","cUPMDTk":"/?__cf_chl_tk=tk123","cFPWv":"b","cITimeS":"1733650000","cTplC":0,"fa":"/?__cf_chl_f_tk=fa123","md":"md-value","mdrd":"mdrd-value"}';
/** A JSD challenge page, cut down to what the flow reads. */
const JSD_PAGE = "<html><script>window.__CF$cv$params={r:'ray9',t:'MTcz'};</script></html>";

/** The User-Agent of Chrome `major`. */
function userAgent(major: number): string {
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

/** Step 1's answer: a Chrome `major` browser. */
function identity(major: number): Record<string, string> {
  return {
    user_agent: userAgent(major),
    sec_ch_ua: `"Chromium";v="${major}"`,
    sec_ch_ua_full_version: `"${major}.0.0.0"`,
    sec_ch_ua_full_version_list: `"Chromium";v="${major}.0.0.0"`,
    accept_language: "en-US,en;q=0.9",
    sec_ch_ua_platform_version: '"15.0.0"',
  };
}

/** Text or bytes as base64. */
function encode(content: string | Buffer): string {
  return Buffer.from(content).toString("base64");
}

/** A task the API was sent. */
type SentTask = Record<string, unknown>;

/**
 * An answer to the API's step requests that match it, a set number of times,
 * like a mock: answers are tried in the order they were added, each until it
 * has its hits.
 */
interface Answer {
  name: string;
  match: (task: SentTask) => boolean;
  reply: string;
  want: number;
  got: number;
}

/** How a site route answers: given the request and its body. */
type Route = (request: IncomingMessage, response: ServerResponse, body: string) => void;

const servers: Server[] = [];
const sessions: Session[] = [];
const worlds: CloudflareWorld[] = [];

afterEach(() => {
  for (const world of worlds.splice(0)) world.check();
  for (const session of sessions.splice(0)) session.close();
  for (const server of servers.splice(0)) server.close();
});

/** The local server, what it was sent, and how the site and Cloudflare answer. */
class CloudflareWorld {
  base = "";
  readonly answers: Answer[] = [];
  readonly hits = new Map<string, number>();
  /** When each route, each post body and each step was last requested, in `performance.now()` time. */
  readonly lastAt = new Map<string, number>();
  /** What the server saw that it should not have; checked after each test. */
  readonly problems: string[] = [];

  bigArrayReply = "big-array-reply";
  imageType = "image/png";
  verdictStatus = 200;
  verdictBody = "<html>welcome</html>";
  jsdVerdictStatus = 200;
  jsdLocation = JSD_SCRIPT_PATH;
  /**
   * A route whose request cancels the run while it is in flight: the server
   * aborts the controller, and answers only once the client has given up.
   */
  abortingRoute: { key: string; controller: AbortController } | undefined = undefined;

  /** Starts the server with every route a run may touch. */
  static async start(): Promise<CloudflareWorld> {
    const world = new CloudflareWorld();
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () =>
        world.#serve(request, response, Buffer.concat(chunks).toString("utf8")),
      );
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    world.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    worlds.push(world);
    return world;
  }

  /** Answers one request, counting it under its route and, for a post, under its route and body. */
  #serve(request: IncomingMessage, response: ServerResponse, body: string): void {
    const url = new URL(request.url ?? "/", this.base);
    if (request.method === "POST" && url.pathname === "/createSyncTask") {
      this.#api(response, body);
      return;
    }
    const route = this.#route(request.method ?? "GET", url.pathname);
    if (route === undefined) {
      this.problems.push(`unexpected ${request.method} ${url.pathname}`);
      response.writeHead(404).end();
      return;
    }
    const [key, serve] = route;
    this.#hit(key);
    if (request.method === "POST") this.#hit(`${key} ${body}`);
    if (this.abortingRoute?.key === key) {
      this.abortingRoute.controller.abort();
      setTimeout(() => serve(request, response, body), 100);
      return;
    }
    serve(request, response, body);
  }

  #hit(key: string): void {
    this.hits.set(key, (this.hits.get(key) ?? 0) + 1);
    this.lastAt.set(key, performance.now());
  }

  /** The route a request goes to, and the key its hits count under. */
  #route(method: string, path: string): [string, Route] | undefined {
    if (method === "GET" && /^\/cdn-cgi\/challenge-platform\/h\/[^/]+\/turnstile\//.test(path)) {
      return [
        "GET /cdn-cgi/challenge-platform/h/{version}/turnstile/",
        (_q, r) => r.end(TURNSTILE_PAGE),
      ];
    }
    const key = `${method} ${path}`;
    const route = this.#routes()[key];
    return route === undefined ? undefined : [key, route];
  }

  #routes(): Record<string, Route> {
    return {
      "GET /": (_request, response) => {
        // Cloudflare serves its challenge with an error status.
        response.writeHead(403, { "set-cookie": "__cf_bm=bm1; Path=/" }).end(CHALLENGE_PAGE);
      },
      [`GET ${CHALLENGE_SCRIPT_PATH}`]: (_request, response) => response.end("challenge-script"),
      "POST /flow/1": (request, response, body) => {
        if (body === "enc-2") {
          // The jar's cookie rides in the empty Cookie header the flow sends.
          if (
            request.headers["cf-chl"] !== "ch-value" ||
            !request.headers.cookie?.includes("__cf_bm=bm1")
          ) {
            this.problems.push(
              `the first flow post was sent with ${JSON.stringify(request.headers)}`,
            );
          }
          response.end("first-flow-reply");
        } else if (body === "enc-8") {
          response.end("small-array-reply");
        } else {
          this.problems.push(`unexpected post to /flow/1: ${body}`);
          response.end();
        }
      },
      "GET /turnstile": (_request, response) => response.end(TURNSTILE_PAGE),
      "POST /flow/2": (_request, response, body) => {
        const replies: Record<string, string> = {
          "enc-4": "turnstile-flow-reply",
          "enc-6": this.bigArrayReply,
          "enc-7": "click-reply",
        };
        const reply = replies[body];
        if (reply === undefined) this.problems.push(`unexpected post to /flow/2: ${body}`);
        response.end(reply ?? "");
      },
      "GET /probe/status": (_request, response) => response.end(),
      "GET /probe/image.png": (_request, response) => {
        response.writeHead(200, { "content-type": this.imageType }).end(PNG);
      },
      "GET /probe/token": (_request, response) => {
        response.writeHead(200, { "cf-chl-peek": " peek " }).end();
      },
      "POST /": (request, response, body) => {
        const referer = `${this.base}/?__cf_chl_tk=tk123`;
        if (body !== "md=abc&r=1" || request.headers.referer !== referer) {
          this.problems.push(
            `the final submission was ${body} with referer ${request.headers.referer}`,
          );
        }
        response
          .writeHead(this.verdictStatus, { "set-cookie": "cf_clearance=clear1; Path=/" })
          .end(this.verdictBody);
      },
      "GET /cdn-cgi/challenge-platform/scripts/jsd/main.js": (request, response) => {
        this.#redirectToTheJsdScript(request, response);
      },
      "GET /cdn-cgi/challenge-platform/scripts/precursor/main.js": (request, response) => {
        this.#redirectToTheJsdScript(request, response);
      },
      [`GET ${JSD_SCRIPT_PATH}`]: (_request, response) => response.end("jsd-script"),
      [`POST ${JSD_SUBMIT_PATH}`]: (_request, response, body) => {
        if (body !== "jsd-payload") this.problems.push(`the JSD submission was ${body}`);
        response
          .writeHead(this.jsdVerdictStatus, { "set-cookie": "cf_clearance=clear-jsd; Path=/" })
          .end();
      },
    };
  }

  /** Answers `main.js` of a JSD or precursor page with a redirect to its script. */
  #redirectToTheJsdScript(request: IncomingMessage, response: ServerResponse): void {
    const ray = new URL(request.url ?? "/", this.base).searchParams.get("ray");
    if (ray !== "ray9") this.problems.push(`the JSD script was asked for with ray ${ray}`);
    response.writeHead(302, { location: this.jsdLocation }).end();
  }

  /** Answers a step with the first answer that matches it and has hits left. */
  #api(response: ServerResponse, body: string): void {
    const task = (JSON.parse(body) as { task: SentTask }).task;
    this.lastAt.set(`step ${String(task["step"])}`, performance.now());
    const chosen = this.answers.find((answer) => answer.got < answer.want && answer.match(task));
    response.writeHead(200, { "content-type": "application/json" });
    if (chosen === undefined) {
      this.problems.push(`no answer prepared for task ${JSON.stringify(task)}`);
      response.end(
        '{"errorId":1,"errorCode":"ERROR_NO_ANSWER","errorDescription":"none prepared"}',
      );
      return;
    }
    chosen.got++;
    response.end(chosen.reply);
  }

  /** Checks what the server saw, and that every answer was used exactly as often as expected. */
  check(): void {
    expect(this.problems).toEqual([]);
    for (const answer of this.answers) {
      expect(answer.got, answer.name).toBe(answer.want);
    }
  }

  /** Checks how often routes were requested. */
  expectHits(want: Record<string, number>): void {
    for (const [route, count] of Object.entries(want)) {
      expect(this.hits.get(route) ?? 0, route).toBe(count);
    }
  }

  /** Registers an answer to the steps matching it. */
  add(name: string, match: (task: SentTask) => boolean, reply: string, want: number): void {
    this.answers.push({ name, match, reply, want, got: 0 });
  }

  /** Matches a `CloudFlareTaskProxyless` step carrying at least `fields`. */
  stepMatcher(step: number, fields: Record<string, unknown> = {}): (task: SentTask) => boolean {
    const want = JSON.parse(JSON.stringify(fields)) as Record<string, unknown>;
    return (task) =>
      task["type"] === "CloudFlareTaskProxyless" &&
      task["step"] === step &&
      Object.entries(want).every(([key, value]) => isDeepStrictEqual(task[key], value));
  }

  /** Answers a step carrying at least `fields` with `solution`, `want` times. */
  answer(step: number, fields: Record<string, unknown>, solution: unknown, want: number): void {
    this.add(
      `step ${step} ${JSON.stringify(fields)}`,
      this.stepMatcher(step, fields),
      solved(solution),
      want,
    );
  }

  /**
   * Answers a step whose task is exactly `task` with `solution`, `want` times,
   * so a field the step does not take fails the match.
   */
  answerExact(task: Record<string, unknown>, solution: unknown, want: number): void {
    const expected = JSON.parse(JSON.stringify(task)) as unknown;
    this.add(
      `exact task ${JSON.stringify(task)}`,
      (got) => isDeepStrictEqual(got, expected),
      solved(solution),
      want,
    );
  }

  /** Refuses the steps `match` accepts with an error code, `want` times. */
  refuse(name: string, match: (task: SentTask) => boolean, code: string, want: number): void {
    this.add(
      name,
      match,
      JSON.stringify({ errorId: 1, errorCode: code, errorDescription: "not supported" }),
      want,
    );
  }

  /** An API client pointed at the server, with standalone Turnstile pages served by it too. */
  client(logger?: Logger): EzCapSolverClient {
    const client = new EzCapSolverClient({
      clientKey: "client-key",
      asyncBaseUrl: this.base,
      syncBaseUrl: this.base,
      ...(logger === undefined ? {} : { logger }),
    });
    stateOf(client).challengesOrigin = this.base;
    // A challenge page would pause before step 8; the tests of that pause
    // set their own.
    stateOf(client).smallFlowDelayMs = 0;
    return client;
  }
}

/** A ready API answer carrying `solution`. */
function solved(solution: unknown): string {
  return JSON.stringify({ errorId: 0, status: "ready", solution });
}

/** A session the way a caller builds one, with redirects off. */
function callerSession(): Session {
  const session = new Client().session({ redirect: "manual" });
  sessions.push(session);
  return session;
}

/** Whether `error` is the service refusing a step with `code`. */
function refusedWith(error: unknown, code: string): boolean {
  return isApiError(error) && error.errorCode === code;
}

/** What a run threw. */
async function failureOf(run: Promise<unknown>): Promise<unknown> {
  return run.then(
    (value) => {
      throw new Error(`the run passed with ${JSON.stringify(value)}`);
    },
    (error: unknown) => error,
  );
}

// -- Challenge pages ---------------------------------------------------------

/** Prepares every API step of one challenge page run. */
function challengeSite(world: CloudflareWorld): void {
  const base = world.base;
  const long = [...world.bigArrayReply].length >= 12_000;
  const mainBody = {
    payload: encode(OPTIONS_JSON),
    url: `${CHALLENGE_SCRIPT_PATH}?ray=ray123`,
    cH: "ch-value",
    cUPMDTk: "/?__cf_chl_tk=tk123",
    concat_historyReplaceState: `${base}/?__cf_chl_rt_tk=rt123`,
  };
  const script = {
    payload: { s: 4 },
    second_flow_url: `${base}/flow/2`,
    TurnstilecH: "ts-ch",
    encodePayload: "enc-4",
  };

  world.answer(1, {}, identity(157), 1);
  world.answer(
    2,
    {
      websiteURL: `${base}/`,
      sec_ch_ua_full_version: '"157.0.0.0"',
      first_script_text: encode("challenge-script"),
      main_body: mainBody,
    },
    { payload: { s: 2 }, first_flow_url: `${base}/flow/1`, encodePayload: "enc-2" },
    1,
  );
  world.answer(
    3,
    {
      first_flow_5s: "first-flow-reply",
      websiteURL: `${base}/`,
      script_5s_payload: { s: 2 },
      script_5s_first_flow_url: `${base}/flow/1`,
      main_body: mainBody,
    },
    { payload: { s: 3 }, turnPageUrl: `${base}/turnstile` },
    1,
  );
  world.answer(
    4,
    {
      turnstile_page: encode(TURNSTILE_PAGE),
      first_flow_data_5s_payload: { s: 3 },
      first_flow_data_5s_turnPageUrl: `${base}/turnstile`,
      main_body: mainBody,
    },
    script,
    1,
  );
  world.answer(
    5,
    { turnstile_first_flow: "turnstile-flow-reply", turnstile_script: script },
    {
      payload: { s: 5 },
      token_url: `${base}/probe/token`,
      status_url: `${base}/probe/status`,
      socket: false,
      png_url: `${base}/probe/image.png`,
    },
    1,
  );
  world.answer(
    6,
    { ok_token: "peek", status: "status_200", png_base64: encode(PNG) },
    { payload: { s: 6 }, encodePayload: "enc-6" },
    1,
  );
  world.answer(
    7,
    { big_array_response: world.bigArrayReply, big_array_payload: { s: 6 } },
    { encodePayload: "enc-7" },
    long ? 1 : 0,
  );
  world.answer(
    8,
    {
      small_flow: long ? "click-reply" : world.bigArrayReply,
      is_click: long,
      first_flow_data_5s_payload: { s: 3 },
      script_5s_payload: { s: 2 },
      turnstile_script_payload: { s: 4 },
      big_array_payload: { s: 6 },
    },
    { encodePayload: "enc-8" },
    1,
  );
  world.answer(
    9,
    { small_array_response: "small-array-reply", script_5s_payload: { s: 2 } },
    { encodePayload: "md=abc&r=1" },
    1,
  );
}

/**
 * `path` on the local server under a host name other than the one the site
 * uses: another origin, yet a request there still reaches the server.
 */
function elsewhere(world: CloudflareWorld, path: string): string {
  return `localhost:${new URL(world.base).port}${path}`;
}

/**
 * Fetches the challenge page through a new session, the way a caller would,
 * and runs the challenge workflow on it with that session.
 */
async function clearChallengePage(world: CloudflareWorld, client: EzCapSolverClient) {
  const session = callerSession();
  const page = await session.get(`${world.base}/`);
  return solveCloudflareChallenge(client, session, `${world.base}/`, await page.text());
}

/** How many milliseconds after the big-array reply step 8 was asked. */
function step8Gap(world: CloudflareWorld): number {
  return (
    (world.lastAt.get("step 8") ?? Number.NaN) -
    (world.lastAt.get("POST /flow/2 enc-6") ?? Number.NaN)
  );
}

describe("the Cloudflare challenge workflow", () => {
  it("clears a challenge page", async () => {
    const world = await CloudflareWorld.start();
    challengeSite(world);

    const clearance = await clearChallengePage(world, world.client());
    expect(clearance?.cookies).toEqual({ __cf_bm: "bm1", cf_clearance: "clear1" });
    expect(clearance?.body).toBe("<html>welcome</html>");
    expect(clearance?.browser.userAgent).toBe(userAgent(157));
    world.expectHits({
      [`GET ${CHALLENGE_SCRIPT_PATH}`]: 1,
      "POST /flow/1 enc-2": 1,
      "POST /flow/1 enc-8": 1,
      "GET /turnstile": 1,
      "POST /flow/2 enc-4": 1,
      "POST /flow/2 enc-6": 1,
      "POST /flow/2 enc-7": 0,
      "GET /probe/status": 1,
      "GET /probe/image.png": 1,
      "GET /probe/token": 1,
      "POST /": 1,
    });
  });

  it("waits before step 8, after the big-array reply", async () => {
    const world = await CloudflareWorld.start();
    challengeSite(world);
    const client = world.client();
    const pause = 200;
    stateOf(client).smallFlowDelayMs = pause;

    await clearChallengePage(world, client);
    // A few milliseconds of slack for a timer that fires on a rounded clock.
    expect(step8Gap(world)).toBeGreaterThanOrEqual(pause - 5);
  });

  it("runs the click step for a long big-array reply", async () => {
    const world = await CloudflareWorld.start();
    world.bigArrayReply = "x".repeat(12_000);
    challengeSite(world);

    await clearChallengePage(world, world.client());
    world.expectHits({ "POST /flow/2 enc-7": 1, "POST /": 1 });
  });

  it("reports a submission that came back as the challenge page", async () => {
    const world = await CloudflareWorld.start();
    world.verdictStatus = 403;
    world.verdictBody = "<html><title>Just a moment...</title></html>";
    challengeSite(world);

    const error = await failureOf(clearChallengePage(world, world.client()));
    expect(isCloudflareError(error)).toBe(true);
    expect(String(error)).toContain("not cleared");
  });

  it("leaves the body of a redirecting submission empty", async () => {
    const world = await CloudflareWorld.start();
    world.verdictStatus = 302;
    world.verdictBody = "moved";
    challengeSite(world);

    const clearance = await clearChallengePage(world, world.client());
    expect(clearance?.body).toBe("");
    expect(clearance?.cookies["cf_clearance"]).toBe("clear1");
  });

  it("clears a JSD page", async () => {
    const world = await CloudflareWorld.start();
    world.answer(1, {}, identity(157), 1);
    // The whole task, so a field the step does not take fails the match.
    world.answerExact(
      {
        type: "CloudFlareTaskProxyless",
        step: 11,
        sec_ch_ua_full_version: '"157.0.0.0"',
        jsd_page: {
          params_r: "ray9",
          params_t: "MTcz",
          params_api: false,
          script_text: encode("jsd-script"),
        },
        websiteURL: `${world.base}/`,
        is_precursor: false,
      },
      jsdSubmission(world),
      1,
    );

    const session = callerSession();
    const clearance = await solveCloudflareChallenge(
      world.client(),
      session,
      `${world.base}/`,
      JSD_PAGE,
    );
    expect(clearance?.cookies).toEqual({ cf_clearance: "clear-jsd" });
    expect(clearance?.body).toBe("");
    // The session keeps the cookies too.
    expect(
      session.cookies.getAll(`${world.base}/`).map(({ name, value }) => [name, value]),
    ).toEqual([["cf_clearance", "clear-jsd"]]);
    world.expectHits({
      "GET /cdn-cgi/challenge-platform/scripts/jsd/main.js": 1,
      [`GET ${JSD_SCRIPT_PATH}`]: 1,
      [`POST ${JSD_SUBMIT_PATH}`]: 1,
    });
  });

  it("sends nothing when a challenge page aims its script off the site", async () => {
    const world = await CloudflareWorld.start();
    world.answer(1, {}, identity(157), 1);
    // Appended to the origin as text, this would make it userinfo.
    const page = CHALLENGE_PAGE.replace(
      `${CHALLENGE_SCRIPT_PATH}?ray=ray123`,
      () => `@${elsewhere(world, "/internal")}`,
    );

    await expect(
      solveCloudflareChallenge(world.client(), callerSession(), `${world.base}/`, page),
    ).rejects.toThrow("challenge script address is not a path on the site");
    // A request to /internal would have been an unexpected route, failing the test too.
    world.expectHits({ [`GET ${CHALLENGE_SCRIPT_PATH}`]: 0 });
  });

  it.each<[string, (internal: string, base: string) => string]>([
    ["another host", (internal) => `http://${internal}`],
    ["a scheme-relative address", (internal) => `//${internal}`],
    ["a backslash, which a URL parser reads as a slash", (internal) => `/\\${internal}`],
    ["the site as userinfo", (internal, base) => `${base}@${internal}`],
    ["another scheme", (_internal, base) => `${base.replace("http:", "https:")}/internal`],
    ["another port", () => "http://127.0.0.1:1/internal"],
  ])("does not follow a JSD redirect to %s", async (_name, location) => {
    const world = await CloudflareWorld.start();
    world.jsdLocation = location(elsewhere(world, "/internal"), world.base);
    world.answer(1, {}, identity(157), 1);

    // No answer is prepared for step 11, so running it would fail the test.
    await expect(
      solveCloudflareChallenge(world.client(), callerSession(), `${world.base}/`, JSD_PAGE),
    ).rejects.toThrow("the jsd script redirects off the site's origin");
  });

  it("follows an absolute JSD redirect on the site", async () => {
    const world = await CloudflareWorld.start();
    world.jsdLocation = `${world.base}${JSD_SCRIPT_PATH}`;
    world.answer(1, {}, identity(157), 1);
    world.answer(11, {}, jsdSubmission(world), 1);

    const clearance = await solveCloudflareChallenge(
      world.client(),
      callerSession(),
      `${world.base}/`,
      JSD_PAGE,
    );
    expect(clearance?.cookies).toEqual({ cf_clearance: "clear-jsd" });
    world.expectHits({ [`GET ${JSD_SCRIPT_PATH}`]: 1 });
  });

  it("spends nothing on a page without a challenge", async () => {
    const world = await CloudflareWorld.start();
    // No answer is prepared, so any step would fail the test.
    const clearance = await solveCloudflareChallenge(
      world.client(),
      callerSession(),
      `${world.base}/`,
      "<html>ok</html>",
    );
    expect(clearance).toBeUndefined();
  });

  it("presents the browser of one step 1 in every run", async () => {
    const world = await CloudflareWorld.start();
    world.answer(1, {}, identity(157), 1);
    world.answer(11, {}, jsdSubmission(world), 2);

    const client = world.client();
    const browser = await cloudflareBrowser(client);
    const session = callerSession();
    for (let run = 0; run < 2; run++) {
      const clearance = await solveCloudflareChallenge(client, session, `${world.base}/`, JSD_PAGE);
      expect(clearance?.browser, `run ${run}`).toEqual(browser);
    }
  });

  it("drops a retired browser and throws the refusal", async () => {
    const world = await CloudflareWorld.start();
    world.answer(1, {}, identity(157), 1);
    world.answer(1, {}, identity(158), 1);
    world.refuse(
      "step 11 as Chrome 157",
      world.stepMatcher(11, { sec_ch_ua_full_version: '"157.0.0.0"' }),
      "Cloudflare_UA_NOT_SUPPORTED",
      1,
    );
    world.answer(11, { sec_ch_ua_full_version: '"158.0.0.0"' }, jsdSubmission(world), 1);

    const client = world.client();
    const session = callerSession();
    const error = await failureOf(
      solveCloudflareChallenge(client, session, `${world.base}/`, JSD_PAGE),
    );
    expect(refusedWith(error, "Cloudflare_UA_NOT_SUPPORTED")).toBe(true);
    // The page and the session are the caller's, so the run is not retried,
    // but the next browser comes from a new step 1, and a run with it passes.
    expect((await cloudflareBrowser(client)).userAgent).toBe(userAgent(158));
    const clearance = await solveCloudflareChallenge(client, session, `${world.base}/`, JSD_PAGE);
    expect(clearance?.browser.userAgent).toBe(userAgent(158));
  });

  it("rejects an unusable address before any task", async () => {
    const world = await CloudflareWorld.start();
    const client = world.client();
    const session = callerSession();

    for (const run of [
      solveCloudflareChallenge(client, session, "example.com/login", JSD_PAGE),
      solveCloudflareTurnstileChallenge(client, session, "ftp://example.com/", "0x4AAA"),
    ]) {
      const error = await failureOf(run);
      expect(isCloudflareError(error)).toBe(true);
      expect(String(error)).toContain("websiteURL");
    }
  });

  it("tells the service a precursor page is one", async () => {
    const world = await CloudflareWorld.start();
    world.answer(1, {}, identity(157), 1);
    world.answer(11, { is_precursor: true }, jsdSubmission(world), 1);
    const page = `${JSD_PAGE}<script src="/cdn-cgi/challenge-platform/scripts/precursor/main.js"></script>`;

    const clearance = await solveCloudflareChallenge(
      world.client(),
      callerSession(),
      `${world.base}/`,
      page,
    );
    expect(clearance?.cookies).toEqual({ cf_clearance: "clear-jsd" });
    world.expectHits({
      "GET /cdn-cgi/challenge-platform/scripts/precursor/main.js": 1,
      "GET /cdn-cgi/challenge-platform/scripts/jsd/main.js": 0,
    });
  });

  it("reports a JSD submission Cloudflare rejected", async () => {
    const world = await CloudflareWorld.start();
    world.jsdVerdictStatus = 403;
    world.answer(1, {}, identity(157), 1);
    world.answer(11, {}, jsdSubmission(world), 1);

    const error = await failureOf(
      solveCloudflareChallenge(world.client(), callerSession(), `${world.base}/`, JSD_PAGE),
    );
    expect(isCloudflareError(error)).toBe(true);
    expect(String(error)).toContain("the jsd submission was rejected with status 403");
  });

  it("names a session that follows redirects, which the JSD flow cannot run on", async () => {
    const world = await CloudflareWorld.start();
    world.answer(1, {}, identity(157), 1);
    const following = new Client().session();
    sessions.push(following);

    const error = await failureOf(
      solveCloudflareChallenge(world.client(), following, `${world.base}/`, JSD_PAGE),
    );
    expect(isCloudflareError(error)).toBe(true);
    expect(String(error)).toContain("the jsd script answered 200 instead of a redirect");
  });

  it("stops at a step answer missing what the next step needs", async () => {
    const world = await CloudflareWorld.start();
    world.answer(1, {}, identity(157), 1);
    world.answer(2, {}, { payload: { s: 2 }, encodePayload: "enc-2" }, 1);

    const error = await failureOf(clearChallengePage(world, world.client()));
    expect(isCloudflareError(error)).toBe(true);
    expect(String(error)).toContain("step 2 returned no `first_flow_url`");
    world.expectHits({ [`GET ${CHALLENGE_SCRIPT_PATH}`]: 1, "POST /flow/1 enc-2": 0 });
  });

  it("needs a session", async () => {
    const client = new EzCapSolverClient({ clientKey: "k" });
    const missing = undefined as unknown as Session;
    for (const run of [
      solveCloudflareChallenge(client, missing, "https://example.com/", JSD_PAGE),
      solveCloudflareTurnstileChallenge(client, missing, WIDGET_PAGE, "0x4AAA"),
    ]) {
      const error = await failureOf(run);
      expect(isCloudflareError(error)).toBe(true);
      expect(String(error)).toContain("a session is required");
    }
  });
});

/** Step 11's answer for {@link JSD_PAGE}. */
function jsdSubmission(world: CloudflareWorld): Record<string, string> {
  return { finally_url: `${world.base}${JSD_SUBMIT_PATH}`, encodePayload: "jsd-payload" };
}

// -- Standalone Turnstile ----------------------------------------------------

/** How a Turnstile run behaves at the probes. */
interface TurnstileScenario {
  /** The Turnstile version step 10 names. */
  version: string;
  /** Where step 5 points the token probe. */
  tokenUrl: string;
  /** What step 6 should receive as ok_token. */
  okToken: string;
  /** Whether the run gets past the probes to step 8. */
  completes: boolean;
  /** How many runs the answers serve. */
  runs: number;
}

/** A run that gets through the probes to step 8 at `version`, with a token probe the server answers. */
function completing(world: CloudflareWorld, version: string): TurnstileScenario {
  return {
    version,
    tokenUrl: `${world.base}/probe/token`,
    okToken: "peek",
    completes: true,
    runs: 1,
  };
}

/** Escapes text for a regular expression. */
function quoteMeta(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

/** Prepares every API step of a Turnstile run. */
function turnstileSite(world: CloudflareWorld, scenario: TurnstileScenario): void {
  const base = world.base;
  const later = scenario.completes ? scenario.runs : 0;
  const script = {
    payload: { s: 4 },
    second_flow_url: `${base}/flow/2`,
    TurnstilecH: "ts-ch",
    encodePayload: "enc-4",
  };
  const pageUrl = new RegExp(
    `^${quoteMeta(base)}/cdn-cgi/challenge-platform/h/${quoteMeta(scenario.version)}` +
      "/turnstile/f/av0/rch/[a-z0-9]{5}/0x4AAA/light/fbE/new/normal\\?lang=auto$",
  );
  const stepFour = world.stepMatcher(4, {
    action: "login",
    cdata: "",
    turnstile_page: encode(TURNSTILE_PAGE),
    websiteURL: WIDGET_PAGE,
  });

  world.answer(1, {}, identity(157), 1);
  world.answer(10, {}, { now_version: scenario.version }, 1);
  world.add(
    `step 4 at version ${scenario.version}`,
    (task) =>
      stepFour(task) &&
      pageUrl.test(String(task["first_flow_data_5s_turnPageUrl"])) &&
      !("main_body" in task),
    solved(script),
    scenario.runs,
  );
  world.answer(
    5,
    { turnstile_first_flow: "turnstile-flow-reply", turnstile_script: script },
    {
      payload: { s: 5 },
      token_url: scenario.tokenUrl,
      status_url: `${base}/probe/status`,
      socket: false,
      png_url: `${base}/probe/image.png`,
    },
    scenario.runs,
  );
  world.answer(
    6,
    {
      turnstile_first_flow_data_payload: { s: 5 },
      png_base64: encode(PNG),
      ok_token: scenario.okToken,
      status: "status_200",
      turnstile_script_payload: { s: 4 },
    },
    { payload: { s: 6 }, encodePayload: "enc-6" },
    later,
  );
  // The whole task, so a challenge payload sneaking in fails the match.
  world.answerExact(
    {
      type: "CloudFlareTaskProxyless",
      step: 8,
      small_flow: "big-array-reply",
      is_click: false,
      turnstile_script_payload: { s: 4 },
      big_array_payload: { s: 6 },
    },
    { encodePayload: "0.token-value" },
    later,
  );
}

/** Refuses step 4 on the widget's page at `version` with `code`. */
function refusedPage(world: CloudflareWorld, version: string, code: string): void {
  const stepFour = world.stepMatcher(4);
  world.refuse(
    `step 4 at version ${version}`,
    (task) =>
      stepFour(task) &&
      String(task["first_flow_data_5s_turnPageUrl"]).includes(`/h/${version}/turnstile/`),
    code,
    1,
  );
}

/** Runs the Turnstile workflow on the test widget. */
function solveWidget(client: EzCapSolverClient, session: Session = callerSession()) {
  return solveCloudflareTurnstileChallenge(client, session, WIDGET_PAGE, "0x4AAA", {
    action: "login",
  });
}

/** A local port nothing listens on: one that was free a moment ago. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe("the Cloudflare Turnstile challenge workflow", () => {
  it("returns the token of step 8", async () => {
    const world = await CloudflareWorld.start();
    turnstileSite(world, completing(world, "b"));

    const token = await solveWidget(world.client());
    expect(token.token).toBe("0.token-value");
    expect(token.browser.userAgent).toBe(userAgent(157));
    world.expectHits({
      "GET /cdn-cgi/challenge-platform/h/{version}/turnstile/": 1,
      "POST /flow/2 enc-4": 1,
      "POST /flow/2 enc-6": 1,
      "POST /flow/2 enc-7": 0,
      "GET /probe/status": 1,
      "GET /probe/image.png": 1,
      "GET /probe/token": 1,
    });
  });

  it("goes straight to step 8, without the challenge page's pause", async () => {
    const world = await CloudflareWorld.start();
    turnstileSite(world, completing(world, "b"));
    const client = world.client();
    const pause = 1_000;
    stateOf(client).smallFlowDelayMs = pause;

    await solveWidget(client);
    expect(step8Gap(world)).toBeLessThan(pause);
  });

  it("finishes without the token of a failed token probe", async () => {
    const world = await CloudflareWorld.start();
    const scenario = completing(world, "b");
    scenario.tokenUrl = `http://127.0.0.1:${await closedPort()}/probe/token`;
    scenario.okToken = "";
    turnstileSite(world, scenario);

    expect((await solveWidget(world.client())).token).toBe("0.token-value");
  });

  it("ends at a cancel during the token probe instead of going on without its token", async () => {
    const world = await CloudflareWorld.start();
    const controller = new AbortController();
    world.abortingRoute = { key: "GET /probe/token", controller };
    turnstileSite(world, { ...completing(world, "b"), completes: false });

    const error = await failureOf(
      solveCloudflareTurnstileChallenge(world.client(), callerSession(), WIDGET_PAGE, "0x4AAA", {
        action: "login",
        signal: controller.signal,
      }),
    );
    // The cancel surfaces from the probe it cut short, not from a step 6 tried after it.
    expect(isCloudflareBrowserRequestError(error)).toBe(true);
    expect(String(error)).toContain("/probe/token");
  });

  it("does not retry a probe a cancel cut short", async () => {
    const world = await CloudflareWorld.start();
    const controller = new AbortController();
    world.abortingRoute = { key: "GET /probe/status", controller };
    turnstileSite(world, { ...completing(world, "b"), completes: false });
    const session = callerSession();
    const statusProbes: string[] = [];
    const request = session.request.bind(session);
    session.request = (url, options) => {
      if (String(url).endsWith("/probe/status")) statusProbes.push(String(url));
      return request(url, options);
    };

    const error = await failureOf(
      solveCloudflareTurnstileChallenge(world.client(), session, WIDGET_PAGE, "0x4AAA", {
        action: "login",
        signal: controller.signal,
      }),
    );
    expect(isCloudflareBrowserRequestError(error)).toBe(true);
    expect(statusProbes).toHaveLength(1);
  });

  it("fails on a probe image that is not a PNG", async () => {
    const world = await CloudflareWorld.start();
    world.imageType = "text/html; charset=utf-8";
    turnstileSite(world, { ...completing(world, "b"), completes: false });

    const error = await failureOf(solveWidget(world.client()));
    expect(isCloudflareError(error)).toBe(true);
    expect(String(error)).toContain("text/html");
  });

  it("asks steps 1 and 10 once per client, however many runs start together", async () => {
    const world = await CloudflareWorld.start();
    turnstileSite(world, { ...completing(world, "b"), runs: 4 });

    const client = world.client();
    const tokens = await Promise.all(Array.from({ length: 4 }, () => solveWidget(client)));
    expect(tokens.map(({ token }) => token)).toEqual(Array(4).fill("0.token-value"));
  });

  it("replaces a retired Turnstile version and retries the widget once", async () => {
    const world = await CloudflareWorld.start();
    // Answers are used in the order they were added, each until it has its
    // hits: step 10 names `a` first, and turnstileSite has it name `b` next.
    world.answer(10, {}, { now_version: "a" }, 1);
    refusedPage(world, "a", "Cloudflare_TURNSTILE_VERSION_NOT_SUPPORTED");
    // Its step 1 expects one call: the retry keeps the browser.
    turnstileSite(world, completing(world, "b"));

    expect((await solveWidget(world.client())).token).toBe("0.token-value");
  });

  it("drops a Turnstile version refused on the retry too", async () => {
    const world = await CloudflareWorld.start();
    // Step 10 names `a`, then `b`, and turnstileSite has it name `c` last.
    for (const version of ["a", "b"]) {
      world.answer(10, {}, { now_version: version }, 1);
      refusedPage(world, version, "Cloudflare_TURNSTILE_VERSION_NOT_SUPPORTED");
    }
    turnstileSite(world, completing(world, "c"));

    const client = world.client();
    const session = callerSession();
    const error = await failureOf(solveWidget(client, session));
    expect(refusedWith(error, "Cloudflare_TURNSTILE_VERSION_NOT_SUPPORTED")).toBe(true);
    // One retry, not a loop; and the next run starts from a new step 10.
    expect((await solveWidget(client, session)).token).toBe("0.token-value");
  });

  it("drops a retired browser in a Turnstile run and keeps the Turnstile version", async () => {
    const world = await CloudflareWorld.start();
    world.answer(1, {}, identity(157), 1);
    world.answer(1, {}, identity(158), 1);
    world.answer(10, {}, { now_version: "b" }, 1);
    refusedPage(world, "b", "Cloudflare_UA_NOT_SUPPORTED");

    const client = world.client();
    const error = await failureOf(solveWidget(client));
    expect(refusedWith(error, "Cloudflare_UA_NOT_SUPPORTED")).toBe(true);
    // Not retried, and the Turnstile version stays kept, but the browser is
    // asked for again.
    expect((await cloudflareBrowser(client)).userAgent).toBe(userAgent(158));
    const kept = await stateOf(client).turnstileVersion.get(
      () => Promise.reject(new Error("step 10 must not run again")),
      undefined,
      "waiting",
    );
    expect(kept.value).toBe("b");
  });

  it("logs a failed step with its number, once", async () => {
    const world = await CloudflareWorld.start();
    world.answer(1, {}, identity(157), 1);
    world.answer(10, {}, { now_version: "b" }, 1);
    refusedPage(world, "b", "ERROR_SERVICE_UNAVAILABLE");
    const warnings: Array<[LogFields, string]> = [];
    const logger: Logger = { warn: (fields, message) => warnings.push([fields, message]) };

    const error = await failureOf(solveWidget(world.client(logger)));
    expect(refusedWith(error, "ERROR_SERVICE_UNAVAILABLE")).toBe(true);
    // The error does not say which step it came from; the log does.
    expect(warnings).toHaveLength(1);
    const [fields, message] = warnings[0] as [LogFields, string];
    expect(message).toBe("cloudflare step failed");
    expect(fields["step"]).toBe(4);
    expect(String(fields["error"])).toContain("ERROR_SERVICE_UNAVAILABLE");
  });

  it("stops at a step 4 answer without the whole Turnstile script", async () => {
    const world = await CloudflareWorld.start();
    world.answer(1, {}, identity(157), 1);
    world.answer(10, {}, { now_version: "b" }, 1);
    world.answer(
      4,
      {},
      { payload: { s: 4 }, second_flow_url: `${world.base}/flow/2`, encodePayload: "enc-4" },
      1,
    );

    const error = await failureOf(solveWidget(world.client()));
    expect(isCloudflareError(error)).toBe(true);
    expect(String(error)).toContain("step 4 returned an incomplete Turnstile script");
    world.expectHits({ "POST /flow/2 enc-4": 0 });
  });

  it("ends at once on an aborted signal", async () => {
    const world = await CloudflareWorld.start();
    const error = await failureOf(
      solveCloudflareTurnstileChallenge(world.client(), callerSession(), WIDGET_PAGE, "0x4AAA", {
        signal: AbortSignal.abort(),
      }),
    );
    expect(isTransportError(error)).toBe(true);
  });
});
