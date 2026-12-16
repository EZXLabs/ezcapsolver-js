/**
 * The browser of step 1 and the Turnstile version of step 10, asked for once
 * per client.
 *
 * Every step is billed, and both answers hold until the service retires them,
 * so each client keeps them and asks again only when a step reports one
 * retired.
 *
 * @module
 */

import type { EzCapSolverClient } from "../../client.js";
import { TransportError } from "../../errors.js";
import { CHALLENGES_ORIGIN } from "./address.js";
import type { CloudflareBrowser } from "./types.js";

/** Milliseconds a challenge page waits before step 8; a standalone Turnstile does not wait. */
const SMALL_FLOW_DELAY_MS = 2_500;

/**
 * One kept answer. It travels in this box so that a run can later drop the
 * answer it was given, and only that one: the Turnstile version is a string,
 * and comparing strings would also drop an equal answer another run just
 * fetched.
 */
export interface KeptAnswer<T> {
  readonly value: T;
}

/** One answer of the service: fetched on first use, kept until a step reports it retired. */
export class Kept<T> {
  /** The answer, or `undefined` before the first fetch, after a failed one, and after a discard. */
  #answer: KeptAnswer<T> | undefined;
  /** Settles when the caller before the last one to arrive has finished with the answer. */
  #queue: Promise<void> = Promise.resolve();

  /**
   * The kept answer, or the one `fetch` returns when there is none.
   *
   * Callers take turns, so callers arriving while `fetch` runs wait for its
   * answer instead of paying for one of their own. A failed fetch keeps
   * nothing, and the next caller fetches again.
   *
   * @throws TransportError, named after `waiting`, when `signal` aborts
   *   before this caller's turn.
   * @throws Whatever `fetch` throws.
   */
  async get(
    fetch: () => Promise<T>,
    signal: AbortSignal | undefined,
    waiting: string,
  ): Promise<KeptAnswer<T>> {
    const release = await this.#turn(signal, waiting);
    try {
      this.#answer ??= { value: await fetch() };
      return this.#answer;
    } finally {
      release();
    }
  }

  /**
   * Drops `retired`, which a step reported no longer supported, so the next
   * {@link Kept.get} fetches a replacement.
   *
   * A replacement another run already fetched is kept, so runs that ran into
   * the same retired answer together pay for one new one. Nothing awaits
   * between the check and the drop, so no other run can step in between.
   */
  discard(retired: KeptAnswer<T>): void {
    if (this.#answer === retired) this.#answer = undefined;
  }

  /** Waits for this caller's turn, and returns what ends it. */
  async #turn(signal: AbortSignal | undefined, waiting: string): Promise<() => void> {
    let release = (): void => {};
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const before = this.#queue;
    this.#queue = before.then(() => mine);
    try {
      await untilAborted(before, signal, waiting);
    } catch (error) {
      // The callers after this one still get their turn.
      release();
      throw error;
    }
    return release;
  }
}

/** Waits for `waited`, or fails with a `TransportError` when `signal` aborts first. */
function untilAborted(
  waited: Promise<void>,
  signal: AbortSignal | undefined,
  operation: string,
): Promise<void> {
  if (signal === undefined) return waited;
  const aborted = () => new TransportError(operation, { cause: signal.reason });
  if (signal.aborted) return Promise.reject(aborted());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(aborted());
    signal.addEventListener("abort", onAbort, { once: true });
    void waited.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

/** What the Cloudflare workflows keep for one client. */
export interface CloudflareState {
  /** The browser to present, from step 1. */
  readonly browser: Kept<CloudflareBrowser>;
  /** The Turnstile version (`now_version`) standalone widgets load, from step 10. */
  readonly turnstileVersion: Kept<string>;
  /** Where standalone Turnstile pages are loaded from; tests point it at a local server. */
  challengesOrigin: string;
  /** Milliseconds a challenge page waits before step 8; tests change it. */
  smallFlowDelayMs: number;
}

/** The state of every client the workflows ran with, released with the client. */
const states = new WeakMap<EzCapSolverClient, CloudflareState>();

/** What the Cloudflare workflows keep for `client`, created on first use. */
export function stateOf(client: EzCapSolverClient): CloudflareState {
  let state = states.get(client);
  if (state === undefined) {
    state = {
      browser: new Kept(),
      turnstileVersion: new Kept(),
      challengesOrigin: CHALLENGES_ORIGIN,
      smallFlowDelayMs: SMALL_FLOW_DELAY_MS,
    };
    states.set(client, state);
  }
  return state;
}
