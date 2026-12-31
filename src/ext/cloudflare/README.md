# Cloudflare workflows

Notes for maintainers. Users read the TSDoc of the exported functions in
`workflow.ts`, which is the public documentation.

`ezcapsolver-js/ext` exports three Cloudflare functions, all in `workflow.ts`:

| Function                              | Does                                                |
| ------------------------------------- | --------------------------------------------------- |
| `cloudflareBrowser()`                 | Returns the browser to present; runs step 1 once    |
| `solveCloudflareChallenge()`          | Clears a challenge page, or a JSD or precursor page |
| `solveCloudflareTurnstileChallenge()` | Gets the token of a standalone Turnstile widget     |

## Layout

The flows follow the reference flow, `CloudFlare.py` (v0.2), which is one
class in one file. `workflow.ts` is the same flow as functions, under the
reference flow's names in camelCase and in the same order, so the two can be
read side by side:

- The patterns and `replacePrecursorBtoa` (`_replace_precursor_btoa`) at the
  top are the reference flow's, and so are the types after them, but for four.
  Three of those are models in `src/tasks.ts`, because steps take them back,
  and `EncodedPayloadResponse` is the `string` it wraps; a comment stands where
  each one would be.
- Where the reference flow sets up its instance, `workflow.ts` has what the SDK
  adds: `Kept` and `CloudflareState` (what steps 1 and 10 named, kept per
  client in a `WeakMap`), `BrowserSession` (the caller's session, the browser
  every request presents, and the signal that ends the run), `cloudflareBrowser`
  and the functions that keep and renew the answers of steps 1 and 10.
- Then come the reference methods, from `getSupportUaVersion` to
  `solveTurnstileChallenge`, with `requiredText()`, `requiredJson()`,
  `hasErrorCode()`, `pageError()` and `isSitePath()` after `postToEz`.
  `solveCloudflareChallenge` and `solveCloudflareTurnstileChallenge` stand
  where the reference flow's `solve_cloudflare_challenge` and `solve_turnstile`
  do, and `genTurnstileRandomValue` is `GenTurnstileRandomValue`.

`json5.ts` stands in for the Python libraries the reference flow reads the
options object with: `json5.parse(script, consume_trailing=False)`, which
`objectEnd` and `parseJson5` do between them, and
`json.dumps(options, separators=(",", ":"), allow_nan=False)`, which
`compactJson` writes. The addresses go through the WHATWG URL parser, and the
`scheme://netloc`, the referer of the final form and `fix_url_path` through a
few string cuts; see the differences below. `types.ts` holds the public types.

## Flows

Every step is a `CloudFlareTaskProxyless` task on the synchronous endpoint.
Between steps, the caller's session fetches or posts what the last step named.

- **Challenge page** (`solveNormalChallenge`), in rounds: read
  `window._cf_chl_opt` (`scrape5sFirstPage`), then step 2 (challenge script)
  and step 3 (first flow). When step 3 names a Turnstile page, steps 4 to 8
  work through it; when it names none, step 8 runs on its own. Then step 9
  (final form) and the form posted back to the page (`sendHash`). When that
  post answers with a precursor challenge, a second round runs on it; a second
  precursor challenge ends the run.
- **JSD or precursor page** (`solveJsd`): read `window.__CF$cv$params`, follow
  the `main.js` redirect to the script (`scrawlJsdPage`), step 11, and post the
  submission.
- **Standalone Turnstile** (`solveTurnstileChallenge`): the kept Turnstile
  version builds the widget's page address, then steps 4 to 8.

The doc comments of those three functions list their steps in order.

The payloads of steps 2, 4, 6, 7 and 8 are base64 on the wire; they are posted
as the bytes they stand for, as `application/octet-stream`. Step 9's form and
step 11's submission go as text.

Step 7 runs only when the reply to the big-array payload is at least 12000
characters long, which asks for a click. The waits are literals, where the
reference flow has them:

- A challenge page counts them from the start of the round. With a click, it
  waits 900 to 1000 ms before step 7, and after the click post tops the round
  up to 4000 ms before step 8. Without one, it tops the round up to 3000 ms,
  then waits 30 to 50 ms more.
- A standalone Turnstile waits 1 s before step 7, and nothing else.

## Steps 1 and 10

Their answers hold until the service retires them, so `CloudflareState` keeps
them per client: each runs once per client, and concurrent runs wait for one
answer instead of paying for their own. When a step answers:

- `Cloudflare_UA_NOT_SUPPORTED` at step 2 or 11: step 1 runs again at once and
  its browser is kept, then the error is thrown. The caller built the session
  for the old browser, so only the caller can start over: build a session for
  `cloudflareBrowser()`, fetch the page again and call again.
- `Cloudflare_TURNSTILE_VERSION_NOT_SUPPORTED` at step 4 of a standalone
  Turnstile: step 10 runs again at once, then the error is thrown; the next run
  loads the widget at the new version.

Any other refusal, from any step, is thrown as it is.

## Differences from the reference flow

These are kept on purpose. Any other difference from the reference flow is a
bug.

- Steps 1 and 10 run on first use and are kept per client; the reference flow
  runs both when it is built. When a renewal fails, nothing is kept and the
  next run asks again; the reference flow keeps the old answer.
- Failures are thrown, and a page without a challenge resolves to
  `undefined`; the reference flow returns `{"errorId": 1, ...}` for both.
- Only the fields a flow reads are checked, with `requiredText()` and
  `requiredJson()`, and a null field, or a text field that is not a string,
  counts as missing. The reference flow passes those on to the next step, also
  needs `socket` from step 5, and fails when step 11 returns more fields than
  it reads.
- Retired answers are recognised by their error code; the reference flow
  matches the error description.
- Steps run through the client's `syncSolveCloudFlareTaskProxyless`. A step
  may take the client's `syncTimeout` (240 s by default) instead of 30 s, the
  API's TLS certificate is checked, and any `errorId` other than 0, or an
  answer that is not ready, fails the step. The reference flow posts with
  `verify=False` and only treats `errorId` 1 as a failure.
- Aborting the call's `signal` ends the run, also in the middle of a wait or a
  probe that would otherwise be retried.
- `get_iframe_token` is not ported: the reference flow never calls it.
- Requests stay on the page's site. The script address and the history path a
  challenge page names must be paths on the site (`isSitePath()`), and the
  `main.js` redirect of a JSD page is followed only when it leads to the
  page's own origin; anything else fails the run before the request is sent.
  The reference flow appends the script address to the site as text and
  follows the redirect anywhere, so a hostile page can aim the caller's
  session at another host, an internal one included, and the reply goes on to
  step 2 or 11. Keep these checks when you follow a new reference version.
- Error messages are the SDK's own. Task fields go out in the order they are
  written, which JSON ignores.

Where the JavaScript platform differs from Python's libraries:

- Addresses go through the WHATWG URL parser rather than Python's
  `urllib.parse`, which reads a usual address the same. They part ways on
  addresses no site sends:
  - A `main.js` redirect whose `Location` holds a backslash, `..` or `%2e`
    resolves differently; `/\host` names another host, so the redirect is
    refused, where Python keeps it a path on the site and follows it.
  - A page address Python's `urlsplit` rejects, such as one with unbalanced
    IPv6 brackets, fails later: when the page origin is read, or at the first
    request.
  - A host is encoded through UTS #46 rather than Python's IDNA 2003, so
    `ß.de` becomes `xn--zca.de` instead of `ss.de`, and a numeric host such as
    `0x7f.1` reads as `127.0.0.1`.
  - The `ray` of the `main.js` address is encoded by `URLSearchParams`, which,
    unlike `quote_plus`, keeps `*` and encodes `~`; a ray is hexadecimal.
- fzstd, not python-zstandard, reads a final response that is still zstd. When
  the response ends inside an uncompressed block, fzstd gives none of that
  block, where Python gives what arrived of it.
- `replacePrecursorBtoa` leaves `btoa(String(n))` as it is when `n` is written
  in digits other than ASCII ones; Python reads those too. The `\b` of the
  page patterns is ASCII, where Python's is Unicode.
- The options object may nest at most 512 levels deep; the reference flow
  fails at Python's recursion limit.
- A response is read as UTF-8, leniently; the Python lkrequest decodes it with
  the charset its `Content-Type` declares. Cloudflare answers in UTF-8.
- lkrequest-js reports a failed proxy as an error, never as a response with
  the status 0, so the reference flow's checks for that status stay only to
  follow it.

## Making changes

| Change                                | Where                                                                     |
| ------------------------------------- | ------------------------------------------------------------------------- |
| A new reference version               | Compare it with `workflow.ts` section by section, in the order they share |
| A step sends or returns another field | `CloudflareParams` in `src/tasks.ts` or `CloudflareSolution` in `src/solutions.ts`, then the function that runs the step |
| A header set changes                  | The `headers` object of that request's function, in the reference flow's order |
| A wait or the click threshold changes | The literal in `solveNormalChallenge` or `solveTurnstileChallenge`        |
| Another error code needs handling     | The step that answers it, as `Cloudflare_UA_NOT_SUPPORTED` is at step 2   |
| A page changes shape                  | `scrape5sFirstPage` or `scrawlJsdPage`                                    |

Keep to these rules:

- Keep code where the reference flow keeps it: name a function after the
  reference method it follows, keep the reference flow's order, and write
  inline what the reference flow writes inline, such as a retry loop or a
  base64 decode.
- A flow runs each step with `postToEz()` and checks the fields the next step
  needs with `requiredText()` or `requiredJson()`. Keep the order of those
  checks: the first missing field names the error. The log event
  `cloudflare step failed` carries the step.
- Leave a field a step does not take out of its params: a field left out is
  not sent.
- Write a header set as an object literal in the reference flow's order, and
  send it through `BrowserSession`, which sends the headers in exactly that
  order. Biome takes the quotes off a name that needs none, which changes
  nothing else.
- Behavior a caller sees goes into the TSDoc of the exported functions too.
- The Python, Rust and Go SDKs implement the same flows; a behavior change
  here usually needs the same change there.

## Checking a change

The workflows have no tests: they follow the reference flow, which changes
often, and tests of its headers, steps and waits would fail with every new
version. `tests/ext-cloudflare-workflow.test.ts` only checks what the SDK adds:
that requests stay on the page's site.

CI still lints, type-checks, tests and builds this directory, and loads the
packed `ext` entry from ESM and CJS, so a change must pass:

```bash
pnpm exec biome check . && pnpm exec tsc --noEmit && pnpm exec vitest run && pnpm run build && pnpm run verify:package
```

Then run `examples/cloudflare/cloudflare-challenge.ts` and
`examples/cloudflare/cloudflare-turnstile-challenge.ts` against real pages
with your API key:

```bash
node --experimental-strip-types examples/cloudflare/cloudflare-challenge.ts
```
