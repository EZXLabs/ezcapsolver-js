import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client, type Session } from "lkrequest-js";
import { afterEach, describe, expect, it } from "vitest";

import { EzCapSolverClient } from "../src/client.js";
import { isApiError } from "../src/errors.js";
import { isCloudflareError, solveCloudflareChallenge } from "../src/ext/index.js";

/**
 * What the Cloudflare challenge workflow adds to the reference flow: a page
 * must not aim the caller's session off its site. The workflows themselves
 * have no tests, because they follow the reference flow, which changes often.
 *
 * One local server stands in for the site and the EzCaptchaSolver API, and a
 * second one for another host a page may name. The browser side runs on the
 * real lkrequest-js addon.
 */

const SCRIPT_PATH = "/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1?ray=8f00aa11";
const JSD_PAGE = "<html><script>window.__CF$cv$params={r:'8f00aa11',t:'MTcwMA=='};</script></html>";
const MAIN_JS_PATH = "/cdn-cgi/challenge-platform/scripts/jsd/main.js?ray=8f00aa11";
const JSD_SCRIPT_PATH = "/cdn-cgi/challenge-platform/h/b/scripts/jsd/1a2b3c/main.js";
/** The browser step 1 names. */
const BROWSER = {
  user_agent:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36",
  sec_ch_ua: '"Chromium";v="157", "Google Chrome";v="157"',
  sec_ch_ua_full_version: "157.0.7000.100",
  sec_ch_ua_full_version_list: '"Chromium";v="157.0.7000.100"',
  accept_language: "en-US,en;q=0.9",
  sec_ch_ua_platform_version: '"19.0.0"',
};
/**
 * Addresses that leave the site once appended to it, or once a URL parser
 * reads them. `HOST` stands for the other host.
 */
const OFF_SITE_ADDRESSES = [
  "@HOST/v2/keys",
  ":1@HOST/v2/keys",
  "\t@HOST/v2/keys",
  ".attacker.example/x",
  "attacker.example/x",
  ":8080/x",
  "//HOST/v2/keys",
  "/\\HOST/v2/keys",
  "/\t/HOST/v2/keys",
  "http://HOST/v2/keys",
];

/** What the site answers on a path. */
interface Page {
  status?: number;
  location?: string;
  body?: string;
}

/** The two servers, and what they were sent. */
interface World {
  /** The site's origin, such as `http://127.0.0.1:41234`. */
  site: string;
  /** The other host, as `host:port`. */
  otherHost: string;
  /** The paths the site was asked for, queries included. */
  seen: string[];
  /** The paths the other host was asked for. */
  otherSeen: string[];
  /** The steps the API was asked to run. */
  steps: unknown[];
}

const servers: Server[] = [];
const sessions: Session[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  for (const session of sessions.splice(0)) session.close();
});

/** Listens on a free loopback port and returns it. */
async function listen(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

/**
 * Starts the site and the other host. `pages` maps a path to what the site
 * answers; the API names the browser at step 1 and refuses every other step.
 */
async function world(pages: (w: World) => Record<string, Page> = () => ({})): Promise<World> {
  const w: World = { site: "", otherHost: "", seen: [], otherSeen: [], steps: [] };
  const site = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const path = request.url ?? "/";
      if (request.method === "POST" && path === "/createSyncTask") {
        const { task } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          task: { step: unknown };
        };
        w.steps.push(task.step);
        const reply =
          task.step === 1
            ? { errorId: 0, taskId: "t", status: "ready", solution: BROWSER }
            : { errorId: 1, errorCode: "ERROR_TEST", errorDescription: "refused" };
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify(reply));
        return;
      }
      w.seen.push(path);
      const page = pages(w)[path];
      response.writeHead(page?.status ?? (page ? 200 : 404), {
        ...(page?.location === undefined ? {} : { Location: page.location }),
      });
      response.end(page?.body ?? "");
    });
  });
  const other = createServer((request, response) => {
    w.otherSeen.push(request.url ?? "/");
    response.end("an internal service");
  });
  w.site = `http://127.0.0.1:${await listen(site)}`;
  w.otherHost = `127.0.0.1:${await listen(other)}`;
  return w;
}

/** An API client pointed at the site. */
function clientOf(w: World): EzCapSolverClient {
  return new EzCapSolverClient({
    clientKey: "test-client-key",
    asyncBaseUrl: w.site,
    syncBaseUrl: w.site,
  });
}

/** A browser session with redirects off, as the workflow needs. */
function sessionOf(): Session {
  const session = new Client({ preset: "chrome_157" }).session({ redirect: "manual" });
  sessions.push(session);
  return session;
}

/** A challenge page naming the two addresses, each as a JavaScript string literal. */
function challengePage(scriptAddress: string, historyPath = "/?__cf_chl_rt_tk=tok"): string {
  return (
    "<html><script>window._cf_chl_opt={cvId:'3',cZone:'example.com',cType:'managed'," +
    "cRay:'8f00aa11',cH:'h',cUPMDTk:'/?__cf_chl_tk=tok',cFPWv:'b',cITimeS:'1700000000'," +
    "fa:'/?__cf_chl_f_tk=tok',md:'m'};" +
    `var a=document.createElement('script');a.src=${JSON.stringify(scriptAddress)};` +
    `history.replaceState(null,null,${JSON.stringify(historyPath)});</script></html>`
  );
}

describe("the Cloudflare challenge workflow", () => {
  it.each(OFF_SITE_ADDRESSES)(
    "refuses the script address %j before any request",
    async (address) => {
      const w = await world();
      const page = challengePage(address.replace("HOST", w.otherHost));

      const error = await solveCloudflareChallenge(
        clientOf(w),
        sessionOf(),
        `${w.site}/`,
        page,
      ).catch((e) => e);
      expect(isCloudflareError(error)).toBe(true);
      expect(error.message).toMatch(/challenge script address is not a path on the site/);
      expect(w.seen).toEqual([]);
      expect(w.otherSeen).toEqual([]);
      expect(w.steps).toEqual([1]);
    },
  );

  it("refuses a history path off the site before any request", async () => {
    const w = await world();
    const page = challengePage(SCRIPT_PATH, `@${w.otherHost}/?__cf_chl_rt_tk=tok`);

    const error = await solveCloudflareChallenge(
      clientOf(w),
      sessionOf(),
      `${w.site}/`,
      page,
    ).catch((e) => e);
    expect(isCloudflareError(error)).toBe(true);
    expect(error.message).toMatch(/history path is not a path on the site/);
    expect(w.seen).toEqual([]);
    expect(w.steps).toEqual([1]);
  });

  it("loads a script address on the site from the site", async () => {
    const w = await world(() => ({ [SCRIPT_PATH]: { body: "the script" } }));

    const page = challengePage(SCRIPT_PATH);
    const error = await solveCloudflareChallenge(
      clientOf(w),
      sessionOf(),
      `${w.site}/`,
      page,
    ).catch((e) => e);
    // Step 2 is refused, which ends the run once the script is loaded.
    expect(isApiError(error)).toBe(true);
    expect(w.seen).toEqual([SCRIPT_PATH]);
    expect(w.steps).toEqual([1, 2]);
  });

  it.each([
    "http://HOST/v2/keys",
    "//HOST/v2/keys",
    "/\\HOST/v2/keys",
    "http://SITE@HOST/v2/keys",
    "https://SITE/x",
  ])("does not follow a JSD redirect to %j", async (location) => {
    const w = await world((w) => ({
      [MAIN_JS_PATH]: {
        status: 302,
        location: location.replace("HOST", w.otherHost).replace("SITE", new URL(w.site).host),
      },
    }));

    const error = await solveCloudflareChallenge(
      clientOf(w),
      sessionOf(),
      `${w.site}/`,
      JSD_PAGE,
    ).catch((e) => e);
    expect(isCloudflareError(error)).toBe(true);
    expect(error.message).toMatch(/the jsd script redirects off the site's origin/);
    expect(w.seen).toEqual([MAIN_JS_PATH]);
    expect(w.otherSeen).toEqual([]);
    expect(w.steps).toEqual([1]);
  });

  it.each([JSD_SCRIPT_PATH, `SITE${JSD_SCRIPT_PATH}`])(
    "follows a JSD redirect to %j on the site",
    async (location) => {
      const w = await world((w) => ({
        [MAIN_JS_PATH]: { status: 302, location: location.replace("SITE", w.site) },
        [JSD_SCRIPT_PATH]: { body: "the script" },
      }));

      const error = await solveCloudflareChallenge(
        clientOf(w),
        sessionOf(),
        `${w.site}/`,
        JSD_PAGE,
      ).catch((e) => e);
      // Step 11 is refused, which ends the run once the script is loaded.
      expect(isApiError(error)).toBe(true);
      expect(w.seen).toEqual([MAIN_JS_PATH, JSD_SCRIPT_PATH]);
      expect(w.steps).toEqual([1, 11]);
    },
  );
});
