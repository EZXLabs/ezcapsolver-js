import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";

import { Client, RequestError, type Session } from "lkrequest-js";
import { afterEach, describe, expect, it } from "vitest";

import { type HeaderList, HeaderSets } from "../src/ext/cloudflare/headers.js";
import { cookies, get, post } from "../src/ext/cloudflare/session.js";
import type { CloudflareBrowser } from "../src/ext/cloudflare/types.js";
import {
  CloudflareBrowserRequestError,
  isCloudflareBrowserRequestError,
} from "../src/ext/errors.js";

/** The User-Agent of Chrome 157. */
const UA_157 =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36";

/** A browser identity as step 1 returns it. */
const BROWSER: CloudflareBrowser = {
  userAgent: UA_157,
  secChUa: '"Chromium";v="157"',
  secChUaFullVersion: '"157.0.0.0"',
  secChUaFullVersionList: '"Chromium";v="157.0.0.0"',
  acceptLanguage: "en-US,en;q=0.9",
  secChUaPlatformVersion: '"15.0.0"',
};

/** Each header set, the reference flow function it copies, and that function's header names in order. */
function referenceHeaderSets(): Array<{ reference: string; headers: HeaderList; want: string[] }> {
  const sets = new HeaderSets(BROWSER);
  const site = "https://example.com";
  const page = "https://example.com/";
  return [
    {
      reference: "get_5s_script",
      headers: sets.challengeScript(page),
      want: [
        "sec-ch-ua-full-version-list",
        "sec-ch-ua-platform",
        "sec-ch-ua",
        "sec-ch-ua-bitness",
        "sec-ch-ua-model",
        "sec-ch-ua-mobile",
        "sec-ch-ua-arch",
        "sec-ch-ua-full-version",
        "user-agent",
        "sec-ch-ua-platform-version",
        "accept",
        "sec-fetch-site",
        "sec-fetch-mode",
        "sec-fetch-dest",
        "referer",
        "accept-encoding",
        "accept-language",
      ],
    },
    {
      reference: "get_5s_first_flow / post_small_array_payload",
      headers: sets.challengeFlow("body", "ch", site, page),
      want: [
        "content-length",
        "sec-ch-ua-full-version-list",
        "sec-ch-ua-platform",
        "sec-ch-ua",
        "sec-ch-ua-bitness",
        "cf-chl-ra",
        "sec-ch-ua-mobile",
        "sec-ch-ua-model",
        "sec-ch-ua-arch",
        "sec-ch-ua-full-version",
        "user-agent",
        "content-type",
        "cf-chl",
        "sec-ch-ua-platform-version",
        "accept",
        "origin",
        "sec-fetch-site",
        "sec-fetch-mode",
        "sec-fetch-dest",
        "referer",
        "accept-encoding",
        "accept-language",
        "cookie",
        "priority",
      ],
    },
    {
      reference: "get_turnstile_page",
      headers: sets.turnstilePage(page),
      want: [
        "sec-ch-ua",
        "sec-ch-ua-mobile",
        "sec-ch-ua-platform",
        "upgrade-insecure-requests",
        "user-agent",
        "accept",
        "sec-fetch-site",
        "sec-fetch-mode",
        "sec-fetch-user",
        "sec-fetch-dest",
        "sec-fetch-storage-access",
        "referer",
        "accept-encoding",
        "accept-language",
        "priority",
      ],
    },
    {
      reference: "get_turnstile_first_flow / post_click_array_payload",
      headers: sets.turnstileFlow("body", "ts-ch", page, true),
      want: [
        "content-length",
        "sec-ch-ua-platform",
        "user-agent",
        "sec-ch-ua",
        "content-type",
        "cf-chl",
        "cf-chl-ra",
        "sec-ch-ua-mobile",
        "accept",
        "origin",
        "sec-fetch-site",
        "sec-fetch-mode",
        "sec-fetch-dest",
        "sec-fetch-storage-access",
        "referer",
        "accept-encoding",
        "accept-language",
        "cookie",
        "priority",
      ],
    },
    {
      reference: "post_big_array_payload",
      headers: sets.turnstileFlow("body", "ts-ch", page, false),
      want: [
        "content-length",
        "sec-ch-ua-platform",
        "user-agent",
        "sec-ch-ua",
        "content-type",
        "cf-chl",
        "cf-chl-ra",
        "sec-ch-ua-mobile",
        "accept",
        "origin",
        "sec-fetch-site",
        "sec-fetch-mode",
        "sec-fetch-dest",
        "sec-fetch-storage-access",
        "referer",
        "accept-encoding",
        "accept-language",
        "priority",
      ],
    },
    {
      reference: "get_status",
      headers: sets.statusProbe(),
      want: [
        "cache-control",
        "user-agent",
        "accept",
        "sec-fetch-site",
        "sec-fetch-mode",
        "sec-fetch-dest",
        "accept-encoding",
        "accept-language",
        "priority",
      ],
    },
    {
      reference: "get_png",
      headers: sets.imageProbe(page),
      want: [
        "sec-ch-ua-platform",
        "user-agent",
        "sec-ch-ua",
        "sec-ch-ua-mobile",
        "accept",
        "sec-fetch-site",
        "sec-fetch-mode",
        "sec-fetch-dest",
        "sec-fetch-storage-access",
        "referer",
        "accept-encoding",
        "accept-language",
        "priority",
      ],
    },
    {
      reference: "get_ok_token",
      headers: sets.tokenProbe(),
      want: [
        "pragma",
        "cache-control",
        "sec-ch-ua-platform",
        "user-agent",
        "sec-ch-ua",
        "sec-ch-ua-mobile",
        "accept",
        "origin",
        "sec-fetch-site",
        "sec-fetch-mode",
        "sec-fetch-dest",
        "accept-encoding",
        "accept-language",
        "priority",
      ],
    },
    {
      reference: "send_hash",
      headers: sets.challengeSubmit("md=1", site, page),
      want: [
        "content-length",
        "cache-control",
        "sec-ch-ua",
        "sec-ch-ua-mobile",
        "sec-ch-ua-full-version",
        "sec-ch-ua-arch",
        "sec-ch-ua-platform",
        "sec-ch-ua-platform-version",
        "sec-ch-ua-model",
        "sec-ch-ua-bitness",
        "sec-ch-ua-full-version-list",
        "origin",
        "content-type",
        "upgrade-insecure-requests",
        "user-agent",
        "accept",
        "sec-fetch-site",
        "sec-fetch-mode",
        "sec-fetch-user",
        "sec-fetch-dest",
        "referer",
        "accept-encoding",
        "accept-language",
        "cookie",
        "priority",
      ],
    },
    {
      reference: "scrawl_jsd_page",
      headers: sets.jsdScript(),
      want: [
        "sec-ch-ua-platform",
        "user-agent",
        "sec-ch-ua",
        "sec-ch-ua-mobile",
        "accept",
        "sec-fetch-site",
        "sec-fetch-mode",
        "sec-fetch-dest",
        "accept-encoding",
        "accept-language",
      ],
    },
    {
      reference: "solve_jsd",
      headers: sets.jsdSubmit(site),
      want: [
        "sec-ch-ua-platform",
        "user-agent",
        "sec-ch-ua",
        "content-type",
        "sec-ch-ua-mobile",
        "accept",
        "origin",
        "sec-fetch-site",
        "sec-fetch-mode",
        "sec-fetch-dest",
        "accept-encoding",
        "accept-language",
        "priority",
      ],
    },
  ];
}

/** The names of a header list, in the order they are sent. */
function names(headers: HeaderList): string[] {
  return headers.map(([name]) => name);
}

/** The value of one header of a list. */
function headerValue(headers: HeaderList, name: string): string | undefined {
  return headers.find(([listed]) => listed === name)?.[1];
}

describe("the header sets", () => {
  it.each(referenceHeaderSets())("copy $reference in its order", ({ headers, want }) => {
    expect(names(headers)).toEqual(want);
  });

  it("carry the challenge header and the body length on a flow post", () => {
    const sets = new HeaderSets(BROWSER);
    const flow = sets.challengeFlow("abc", "ch", "https://example.com", "https://example.com/");
    expect(headerValue(flow, "content-length")).toBe("3");
    expect(headerValue(flow, "cf-chl")).toBe("ch");
    expect(headerValue(flow, "cookie")).toBe("");
    expect(headerValue(flow, "origin")).toBe("https://example.com");
    expect(headerValue(flow, "referer")).toBe("https://example.com/");
    expect(headerValue(flow, "sec-ch-ua-full-version-list")).toBe(BROWSER.secChUaFullVersionList);

    // The length counts bytes, as the reference flow's encoded body does.
    const multibyte = sets.challengeFlow(
      "\u00e9",
      "ch",
      "https://example.com",
      "https://example.com/",
    );
    expect(headerValue(multibyte, "content-length")).toBe("2");

    const bigArray = sets.turnstileFlow("abcd", "ts-ch", "https://example.com/", false);
    expect(headerValue(bigArray, "cookie")).toBeUndefined();
    expect(headerValue(bigArray, "cf-chl")).toBe("ts-ch");
    expect(headerValue(bigArray, "origin")).toBe("https://challenges.cloudflare.com");
    expect(headerValue(bigArray, "user-agent")).toBe(UA_157);
  });
});

const servers: Server[] = [];
const sessions: Session[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  for (const session of sessions.splice(0)) session.close();
});

/** A session the way a caller builds one: a Chrome 157 fingerprint and redirects off. */
function testSession(proxy?: string): Session {
  const session = new Client({ preset: "chrome_157" }).session({
    redirect: "manual",
    ...(proxy === undefined ? {} : { proxy }),
  });
  sessions.push(session);
  return session;
}

/** A local port nothing listens on: one that was free a moment ago. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/**
 * Starts a server that answers each request with the headers it arrived with,
 * as `name: value` lines in arrival order, and sets a cookie so the jar has
 * one to send afterwards. Resolves to the address to send to.
 */
async function echoServer(): Promise<string> {
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      const lines: string[] = [];
      for (let index = 0; index < request.rawHeaders.length; index += 2) {
        lines.push(`${request.rawHeaders[index]}: ${request.rawHeaders[index + 1]}`);
      }
      response.writeHead(200, { "set-cookie": ["echo=1; Path=/", "__proto__=p; Path=/"] });
      response.end(lines.join("\n"));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

/** The headers an echoed request arrived with, by lowercase name, in arrival order. */
function arrived(echo: string): HeaderList {
  return echo.split("\n").map((line) => {
    const separator = line.indexOf(":");
    return [line.slice(0, separator).toLowerCase(), line.slice(separator + 1).trim()];
  });
}

describe("sending through the caller's session", () => {
  it("names a failed request and keeps what lkrequest threw", async () => {
    const address = `http://127.0.0.1:${await closedPort()}/`;
    const error = await get(testSession(), address, [], undefined).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(CloudflareBrowserRequestError);
    expect(isCloudflareBrowserRequestError(error)).toBe(true);
    expect((error as CloudflareBrowserRequestError).op).toBe(`GET ${address}`);
    expect(String(error)).toContain(`GET ${address}: `);
    expect((error as Error).cause).toBeInstanceOf(RequestError);
  });

  it("never shows the proxy password", async () => {
    const port = await closedPort();
    const session = testSession(`http://user:secret@127.0.0.1:${port}`);
    const error = await get(session, `http://127.0.0.1:${port}/`, [], undefined).catch(
      (caught: unknown) => caught,
    );
    expect(isCloudflareBrowserRequestError(error)).toBe(true);
    expect(inspect(error, { depth: 8 })).not.toContain("secret");
  });

  it("sends each header set in its listed order, the jar's cookies in its cookie slot", async () => {
    const address = await echoServer();
    const session = testSession();
    // Puts a cookie in the jar, so the cookie slots are filled.
    await get(session, address, [], undefined);

    const bodies: Record<string, string> = {
      "get_5s_first_flow / post_small_array_payload": "body",
      "get_turnstile_first_flow / post_click_array_payload": "body",
      post_big_array_payload: "body",
      send_hash: "md=1",
      solve_jsd: "payload",
    };
    for (const { reference, headers, want } of referenceHeaderSets()) {
      const body = bodies[reference];
      const reply =
        body === undefined
          ? await get(session, address, headers, undefined)
          : await post(session, address, headers, body, undefined);
      const got = arrived(reply.text());
      // What the list leaves out, such as the host, follows it.
      expect(names(got).slice(0, want.length), reference).toEqual(want);
      if (headerValue(headers, "cookie") !== undefined) {
        expect(headerValue(got, "cookie"), reference).toContain("echo=1");
      }
      // One content length, the listed one.
      expect(got.filter(([name]) => name === "content-length").length, reference).toBe(
        body === undefined ? 0 : 1,
      );
    }
  });

  it("reads the session's cookies, one per name, and keeps an odd name as a cookie", async () => {
    const address = await echoServer();
    const session = testSession();
    await get(session, address, [], undefined);
    await get(session, address, [], undefined);

    const held = cookies(session, address);
    expect(Object.keys(held).sort()).toEqual(["__proto__", "echo"]);
    expect(held["echo"]).toBe("1");
    expect(Object.getPrototypeOf(held)).toBe(Object.prototype);
  });

  it("copies out the status, the first of a repeated header, and the raw body", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(302, [
        ["location", "/first"],
        ["x-twice", "one"],
        ["x-twice", "two"],
      ]);
      response.end(Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0xff]));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

    const reply = await get(testSession(), address, [], undefined);
    expect(reply.status).toBe(302);
    expect(reply.header("location")).toBe("/first");
    expect(reply.header("x-twice")).toBe("one");
    expect([...reply.body]).toEqual([0xef, 0xbb, 0xbf, 0x61, 0xff]);
    // Leniently decoded, the byte order mark kept, as the reference flow reads it.
    expect(reply.text()).toBe("\ufeffa\ufffd");
  });
});
