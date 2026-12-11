import { describe, expect, it } from "vitest";

import {
  CHALLENGES_ORIGIN,
  randomSegment,
  SiteAddress,
  turnstilePageUrl,
} from "../src/ext/cloudflare/address.js";
import {
  challengeToken,
  classify,
  parseChallengePage,
  parseJsdParams,
} from "../src/ext/cloudflare/page.js";
import { CloudflareError, isCloudflareError } from "../src/ext/errors.js";

/** A challenge page, cut down to what the flow reads. */
const CHALLENGE_PAGE = String.raw`<html><head><title>Just a moment...</title></head><body><script>(function(){window._cf_chl_opt = {cvId: '3',cZone: 'example.com',cType: 'managed',cRay: 'ray123',cH: 'ch-value',cUPMDTk: "\/?__cf_chl_tk=tk123",cFPWv: 'b',cITimeS: '1733650000',cTplC: 0,fa: "\/?__cf_chl_f_tk=fa123",md: 'md-value',mdrd: 'mdrd-value'};var cpo = document.createElement('script');cpo.src = '/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1?ray=ray123';history.replaceState(null, null, "\/?__cf_chl_rt_tk=rt123" + window._cf_chl_opt.cOgUHash);document.getElementsByTagName('head')[0].appendChild(cpo);}());</script></body></html>`;

/** The options object of {@link CHALLENGE_PAGE} as compact JSON, in source order. */
const OPTIONS_JSON =
  '{"cvId":"3","cZone":"example.com","cType":"managed","cRay":"ray123","cH":"ch-value","cUPMDTk":"/?__cf_chl_tk=tk123","cFPWv":"b","cITimeS":"1733650000","cTplC":0,"fa":"/?__cf_chl_f_tk=fa123","md":"md-value","mdrd":"mdrd-value"}';

/** Decodes a main_body payload back into its JSON text. */
function payloadJson(payload: string): string {
  return Buffer.from(payload, "base64").toString("utf8");
}

/** Replaces the first `search` in `text`, failing when there is none. */
function replaced(text: string, search: string, replacement: string): string {
  expect(text, search).toContain(search);
  return text.replace(search, () => replacement);
}

describe("telling the Cloudflare challenges apart", () => {
  it("goes by the markers each page carries, the challenge page first", () => {
    const jsd = "<script>window.__CF$cv$params={r:'a'};</script>";
    expect(classify(CHALLENGE_PAGE)).toBe("challenge");
    expect(
      classify(
        `${jsd}<script src="/cdn-cgi/challenge-platform/scripts/precursor/main.js"></script>`,
      ),
    ).toBe("precursor");
    expect(classify(jsd)).toBe("jsd");
    expect(classify("<html>ok</html>")).toBe("plain");
    expect(classify(CHALLENGE_PAGE + jsd)).toBe("challenge");
  });
});

describe("reading a challenge page", () => {
  it("reads the main body the steps take", () => {
    const mainBody = parseChallengePage(CHALLENGE_PAGE, "https://example.com");
    expect(mainBody).toEqual({
      payload: Buffer.from(OPTIONS_JSON).toString("base64"),
      url: "/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1?ray=ray123",
      cH: "ch-value",
      cUPMDTk: "/?__cf_chl_tk=tk123",
      concat_historyReplaceState: "https://example.com/?__cf_chl_rt_tk=rt123",
    });
  });

  it("drops a line continuation from an option, CRLF included, as json5 does", () => {
    for (const lineBreak of ["\n", "\r", "\r\n"]) {
      const page = replaced(CHALLENGE_PAGE, "md: 'md-value'", `md: 'md-\\${lineBreak}value'`);
      const json = payloadJson(parseChallengePage(page, "https://example.com").payload);
      expect(json, JSON.stringify(lineBreak)).toBe(OPTIONS_JSON);
    }
  });

  it("escapes non-ASCII in the payload as Python does", () => {
    const page = replaced(CHALLENGE_PAGE, "cZone: 'example.com'", "cZone: 'b\u00fccher.example'");
    const json = payloadJson(parseChallengePage(page, "https://example.com").payload);
    expect(json).toContain(String.raw`"cZone":"b\u00fccher.example"`);
    expect(json).not.toContain("\u00fc");
  });

  it.each([
    ["a missing option", "cH: 'ch-value',", "", "cH"],
    ["an empty option", "md: 'md-value'", "md: ''", "md"],
    ["an option that is not a string", "cvId: '3'", "cvId: 3", "cvId"],
    [
      "an object inside an expression",
      "mdrd: 'mdrd-value'};",
      "mdrd: 'mdrd-value'}.x;",
      "expression",
    ],
    ["an object that is not static", "cTplC: 0", "cTplC: Math.floor(1)", "not a static object"],
    ["a number JSON cannot hold", "cTplC: 0", "cTplC: Infinity", "cannot be re-encoded"],
    [
      "a history path without a token",
      String.raw`"\/?__cf_chl_rt_tk=rt123"`,
      String.raw`"\/?__cf_chl_rt_tk="`,
      "token",
    ],
    ["no history path", "history.replaceState", "history.pushState", "history path not found"],
    ["no script address", "cpo.src = ", "cpo.href = ", "challenge script address not found"],
    ["no options", "window._cf_chl_opt = ", "window._cf_other = ", "not found"],
    ["no challenge at all", "cf_chl_rt_tk", "rt_tk", "no 5-second challenge"],
  ])("rejects %s", (_name, search, replacement, named) => {
    const page = replaced(CHALLENGE_PAGE, search, replacement);
    expect(() => parseChallengePage(page, "https://example.com")).toThrow(named);
    expect(() => parseChallengePage(page, "https://example.com")).toThrow(CloudflareError);
  });

  it("rejects an object that never closes", () => {
    // Both the object's brace and the function's after it go, so nothing in
    // the script closes the object.
    const page = replaced(
      replaced(CHALLENGE_PAGE, "mdrd: 'mdrd-value'}", "mdrd: 'mdrd-value'"),
      "}());",
      ");",
    );
    expect(() => parseChallengePage(page, "https://example.com")).toThrow("closed object");
  });

  it("names a script address that is not a string literal in full", () => {
    const page = replaced(
      CHALLENGE_PAGE,
      "cpo.src = '/cdn-cgi",
      String.raw`cpo.src = '\x4/cdn-cgi`,
    );
    let caught: unknown;
    try {
      parseChallengePage(page, "https://example.com");
    } catch (error) {
      caught = error;
    }
    expect(isCloudflareError(caught)).toBe(true);
    expect(String(caught)).toMatch(
      /^CloudflareError: `'\\x4\/cdn-cgi.*` is not a JavaScript string literal/,
    );
  });
});

describe("keeping a challenge page's literals on the site", () => {
  const script = "/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1?ray=ray123";
  const history = String.raw`\/?__cf_chl_rt_tk`;

  it.each([
    // Appended to the origin, these make it userinfo, extend its host or change its port.
    ["challenge script address", "@127.0.0.1:2379/version", script],
    ["challenge script address", ".attacker.example/x.js", script],
    ["challenge script address", "attacker.example/x.js", script],
    ["challenge script address", ":8443/x.js", script],
    // These name another host to a URL resolver.
    ["challenge script address", "//attacker.example/x.js", script],
    ["challenge script address", String.raw`/\\attacker.example/x.js`, script],
    ["challenge script address", "https://attacker.example/x.js", script],
    ["history path", String.raw`@attacker.example\/?__cf_chl_rt_tk`, history],
    ["history path", String.raw`\/\/attacker.example\/?__cf_chl_rt_tk`, history],
  ])("refuses a %s pointing off the site: %s", (what, replacement, search) => {
    const page = replaced(CHALLENGE_PAGE, search, replacement);
    expect(() => parseChallengePage(page, "https://example.com")).toThrow(
      `${what} is not a path on the site`,
    );
  });
});

describe("reading a JSD page", () => {
  /** A page that assigns `object` to the JSD parameters. */
  const page = (object: string) => `<script>window.__CF$cv$params=${object};</script>`;

  it("reads the parameters by the reference flow's markers", () => {
    expect(parseJsdParams(page("{r:'ray1',t:'MTcz'}"))).toEqual({
      r: "ray1",
      t: "MTcz",
      api: false,
    });
    expect(parseJsdParams(page("{r:'ray1',t:'x',api:true}")).api).toBe(true);
    expect(parseJsdParams(page("{r:'ray1'}")).t).toBe("");
  });

  it.each(["{t:'x'}", "{r:''}", "{r:'ray1',t:x}", "{r:'ray1"])("rejects %s", (object) => {
    expect(() => parseJsdParams(page(object))).toThrow(CloudflareError);
  });

  it("rejects a page without the assignment", () => {
    expect(() => parseJsdParams("<html>no params</html>")).toThrow("assignment is missing");
  });
});

describe("the challenge token", () => {
  it.each([
    ["/?__cf_chl_tk=tk123", "__cf_chl_tk=tk123"],
    ["/?a=1&__cf_chl_tk=tk123&b=2", "__cf_chl_tk=tk123"],
    ["/?__cf_chl_tk=tk123 trailing", "__cf_chl_tk=tk123"],
  ])("comes out of %s", (cUPMDTk, token) => {
    expect(challengeToken(cUPMDTk)).toBe(token);
  });

  it.each(["/?__cf_chl_tk=", "/?x=1"])("is missing from %s", (cUPMDTk) => {
    expect(() => challengeToken(cUPMDTk)).toThrow(CloudflareError);
  });
});

describe("site addresses", () => {
  it.each([
    ["https://example.com", "https://example.com/"],
    ["https://example.com?x=1", "https://example.com/?x=1"],
    ["https://example.com/a?b=1#f", "https://example.com/a?b=1#f"],
  ])("send %s as %s", (raw, sent) => {
    expect(SiteAddress.parse(raw, "websiteURL").websiteUrl()).toBe(sent);
  });

  it.each([
    ["https://example.com:443/x", "https://example.com"],
    ["http://example.com:8080/", "http://example.com:8080"],
    ["https://B\u00fccher.Example/", "https://xn--bcher-kva.example"],
    ["http://[::1]:8080/", "http://[::1]:8080"],
  ])("give %s the origin %s, as a browser does", (raw, origin) => {
    expect(SiteAddress.parse(raw, "websiteURL").origin()).toBe(origin);
  });

  it.each(["ftp://example.com/", "not a url", "example.com/login"])(
    "refuse %s, naming the field",
    (raw) => {
      expect(() => SiteAddress.parse(raw, "websiteURL")).toThrow(/^websiteURL `/);
    },
  );

  it("put the challenge token in the submission referer", () => {
    const token = "__cf_chl_tk=tk";
    expect(SiteAddress.parse("https://example.com/login#top", "u").submitReferer(token)).toBe(
      "https://example.com/login?__cf_chl_tk=tk",
    );
    expect(SiteAddress.parse("https://example.com/?a=1", "u").submitReferer(token)).toBe(
      "https://example.com/?a=1&__cf_chl_tk=tk",
    );
  });
});

describe("standalone Turnstile pages", () => {
  it("are addressed by the reference template", () => {
    expect(turnstilePageUrl(CHALLENGES_ORIGIN, "b", "ab12z", "0x4AAA")).toBe(
      "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/f/av0/rch/ab12z/0x4AAA/light/fbE/new/normal?lang=auto",
    );
  });

  it("get five random lowercase alphanumerics per load", () => {
    const segments = Array.from({ length: 8 }, randomSegment);
    for (const segment of segments) expect(segment).toMatch(/^[a-z0-9]{5}$/);
    expect(new Set(segments).size).toBeGreaterThan(1);
  });
});
