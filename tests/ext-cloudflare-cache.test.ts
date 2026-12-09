import { describe, expect, it } from "vitest";

import { EzCapSolverClient } from "../src/client.js";
import { isTransportError } from "../src/errors.js";
import { Kept, stateOf } from "../src/ext/cloudflare/cache.js";

/** A fetch that counts its runs and answers `value`, once `gate` settles when there is one. */
function countedFetch(runs: { count: number }, value: string, gate?: Promise<void>) {
  return async (): Promise<string> => {
    runs.count++;
    await gate;
    return value;
  };
}

/** A promise and the function that settles it. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open = (): void => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

describe("a kept answer", () => {
  it("is fetched once for callers arriving together", async () => {
    const slot = new Kept<string>();
    const runs = { count: 0 };
    const { promise, open } = gate();

    const first = slot.get(countedFetch(runs, "v1", promise), undefined, "waiting");
    const second = slot.get(countedFetch(runs, "v2", promise), undefined, "waiting");
    open();
    const [a, b] = await Promise.all([first, second]);

    expect(runs.count).toBe(1);
    expect(a.value).toBe("v1");
    expect(b).toBe(a);
  });

  it("is not kept when its fetch fails, so the next caller fetches again", async () => {
    const slot = new Kept<string>();
    const failure = new Error("the service is down");
    await expect(slot.get(() => Promise.reject(failure), undefined, "waiting")).rejects.toBe(
      failure,
    );

    const runs = { count: 0 };
    const answer = await slot.get(countedFetch(runs, "v1"), undefined, "waiting");
    expect(answer.value).toBe("v1");
    expect(runs.count).toBe(1);
  });

  it("is fetched again once after a discard, however many runs report it", async () => {
    const slot = new Kept<string>();
    const runs = { count: 0 };
    const retired = await slot.get(countedFetch(runs, "v1"), undefined, "waiting");

    slot.discard(retired);
    // The replacement names the same version: only the box tells them apart.
    const replacement = await slot.get(countedFetch(runs, "v1"), undefined, "waiting");
    // A second run that met the retired answer too keeps the replacement.
    slot.discard(retired);
    const later = await slot.get(countedFetch(runs, "v3"), undefined, "waiting");

    expect(replacement).not.toBe(retired);
    expect(later).toBe(replacement);
    expect(runs.count).toBe(2);
  });

  it("lets a waiting caller give up, and the callers after it still get their turn", async () => {
    const slot = new Kept<string>();
    const runs = { count: 0 };
    const { promise, open } = gate();
    const holder = slot.get(countedFetch(runs, "v1", promise), undefined, "waiting");

    const controller = new AbortController();
    const quitter = slot.get(countedFetch(runs, "v2"), controller.signal, "waiting for step 1");
    const patient = slot.get(countedFetch(runs, "v3"), undefined, "waiting");
    controller.abort(new Error("enough"));

    const error = await quitter.catch((caught: unknown) => caught);
    expect(isTransportError(error)).toBe(true);
    expect(String(error)).toContain("waiting for step 1: enough");

    open();
    expect((await holder).value).toBe("v1");
    expect((await patient).value).toBe("v1");
    expect(runs.count).toBe(1);
  });

  it("refuses a caller whose signal already aborted", async () => {
    const slot = new Kept<string>();
    const runs = { count: 0 };
    const error = await slot
      .get(countedFetch(runs, "v1"), AbortSignal.abort(), "waiting")
      .catch((caught: unknown) => caught);
    expect(isTransportError(error)).toBe(true);
    expect(runs.count).toBe(0);
  });
});

describe("the Cloudflare state", () => {
  it("is one per client", () => {
    const client = new EzCapSolverClient({ clientKey: "k" });
    expect(stateOf(client)).toBe(stateOf(client));
    expect(stateOf(new EzCapSolverClient({ clientKey: "k" }))).not.toBe(stateOf(client));
  });
});
