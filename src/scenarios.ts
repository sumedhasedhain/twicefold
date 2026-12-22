import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { SCENARIOS, type Config, type ScenarioId } from "./config.ts";
import { Inconclusive } from "./errors.ts";
import type { Target } from "./guard.ts";
import { prepare, send, type Outcome, type RequestSpec, type Response } from "./http.ts";
import {
  addedEntries,
  allMore,
  compareEffects,
  diff,
  effect,
  escapeToken,
  getPointer,
  isOtherKind,
  parseJson,
  parsePointer,
  without,
  type Change,
  type EffectComparison,
  type Json,
} from "./json.ts";
import { isSensitiveName, type Redact } from "./redact.ts";

export type Verdict = "pass" | "violation" | "inconclusive" | "skipped";

export interface Difference {
  what: "status" | "header" | "body" | "state";
  path: string;
  first: string;
  second: string;
}

export interface ScenarioResult {
  id: ScenarioId;
  title: string;
  verdict: Verdict;
  /** What the verdict rests on. Without a probe a hidden second side effect stays invisible. */
  evidence: "responses+state" | "responses" | "none";
  /** Why the scenario is a violation, inconclusive or skipped. */
  reasons: { code: string; message: string }[];
  notes: string[];
  exchanges: { label: string; result: string }[];
  differences: Difference[];
  durationMs: number;
}

export const TITLES: Record<ScenarioId, string> = {
  sequential: "Sequential replay",
  concurrent: "Concurrent duplicates",
  "different-body": "Same key, different body",
  "after-error": "Key reuse after an error",
  disconnect: "Replay after a client disconnect",
  "missing-key": "Missing key",
};

/** Statuses that say something about access, load or the server's health, not about idempotency. */
const UNRELATED = new Set([401, 403, 404, 405, 408, 425, 429]);
const MAX_DIFFERENCES = 20;
const RETRY_PAUSE_MS = 25;
const HOLD_MS = 20;
/** Long enough for a clock that shows seconds to move. */
const WATCH_MS = 1100;

const ok = (r: Response) => r.status >= 200 && r.status < 300;

export interface RunContext {
  config: Config;
  request: Target;
  probe: Target | undefined;
  redact: Redact;
  /** How long the state must stay quiet during calibration. Tests shorten it. */
  watchMs?: number | undefined;
}

/** One logical operation: all its requests share a key and the values of {{uuid}}. */
interface Operation {
  key: string;
  uuid: string;
}
const newOperation = (): Operation => ({ key: randomUUID(), uuid: randomUUID() });

interface Variation {
  body?: Json | undefined;
  headers?: Record<string, string>;
  withoutKey?: boolean;
}

/** Collects what one scenario observed; the verdict follows from it. */
class Findings {
  readonly violations: { code: string; message: string }[] = [];
  readonly notes: string[] = [];
  readonly exchanges: { label: string; result: string }[] = [];
  readonly differences: Difference[] = [];

  violation(code: string, message: string) {
    if (!this.violations.some((v) => v.code === code)) this.violations.push({ code, message });
  }
  differ(found: Difference[]) {
    for (const d of found) this.differences.push(d);
  }
  note(message: string) {
    if (!this.notes.includes(message)) this.notes.push(message);
  }
}

export async function runScenarios(ctx: RunContext, ids: ScenarioId[]): Promise<ScenarioResult[]> {
  const suite = new Suite(ctx);
  const results: ScenarioResult[] = [];
  for (const id of SCENARIOS.filter((s) => ids.includes(s))) results.push(await suite.run(id));
  return results;
}

/** Tells which setting a scenario needs but the config does not have. */
export function missingSetting(id: ScenarioId, config: Config): string | undefined {
  if (id === "different-body" && config.alternateBody === undefined) return "alternateBody";
  if (id === "after-error" && !config.failingRequest) return "failingRequest";
  if (id === "disconnect" && !config.probe) return "probe";
  return undefined;
}

interface Calibration {
  /** What one operation does to every countable quantity of the state. */
  one: Map<string, number>;
  /** Quantities that did not change by the same amount twice, such as timestamps. */
  uncountable: Set<string>;
  /** Examples of the entries that one operation adds to a list or map. */
  entries: Map<string, Json[]>;
}

class Suite {
  readonly #ctx: RunContext;
  readonly #config: Config;
  #f = new Findings();
  #calibration: Calibration | Inconclusive | undefined;
  /** Set once a request ended without an answer: it may still change state later. */
  #unknownOutcome = false;

  constructor(ctx: RunContext) {
    this.#ctx = ctx;
    this.#config = ctx.config;
  }

  async run(id: ScenarioId): Promise<ScenarioResult> {
    const started = performance.now();
    const f = (this.#f = new Findings());
    let inconclusive: string | undefined;
    const missing = missingSetting(id, this.#config);

    if (!missing) {
      try {
        if (this.#unknownOutcome) {
          throw new Inconclusive(
            "An earlier request ended without an answer and may still be running, so later state changes cannot be attributed. Raise timeoutMs or run this scenario on its own.",
          );
        }
        await this.#calibrate();
        await this.#scenario(id);
      } catch (error) {
        if (!(error instanceof Inconclusive)) throw error;
        inconclusive = error.message;
      }
    }

    // Proof of a violation stands even when a later step could not be completed.
    const verdict: Verdict = missing
      ? "skipped"
      : f.violations.length > 0
        ? "violation"
        : inconclusive !== undefined
          ? "inconclusive"
          : "pass";
    if (verdict === "violation" && inconclusive !== undefined) f.note(inconclusive);
    const hidden = f.differences.length - MAX_DIFFERENCES;
    if (hidden > 0) f.note(`${hidden} more differences are not listed.`);
    return {
      id,
      title: TITLES[id],
      verdict,
      evidence: missing ? "none" : this.#config.probe ? "responses+state" : "responses",
      reasons: missing
        ? [{ code: "not-configured", message: `Needs the setting "${missing}".` }]
        : verdict === "inconclusive"
          ? [{ code: "inconclusive", message: inconclusive! }]
          : f.violations,
      notes: f.notes,
      exchanges: f.exchanges,
      differences: f.differences.slice(0, MAX_DIFFERENCES),
      durationMs: Math.round(performance.now() - started),
    };
  }

  #scenario(id: ScenarioId): Promise<void> {
    switch (id) {
      case "sequential":
        return this.#sequential();
      case "concurrent":
        return this.#concurrent();
      case "different-body":
        return this.#differentBody();
      case "after-error":
        return this.#afterError();
      case "disconnect":
        return this.#disconnect();
      case "missing-key":
        return this.#missingKey();
    }
  }

  // --- scenarios -------------------------------------------------------------------------

  async #sequential() {
    const op = newOperation();
    const { first, before } = await this.#original(op);
    const replay = await this.#sendUntilNoConflict("replay", op);
    await this.#judgeFollowUp(first, replay, before, "the replay");
  }

  async #concurrent() {
    const { requests, rounds, headers } = this.#config.concurrent;
    let overlapped = 0;
    let problem: string | undefined;
    for (let round = 1; round <= rounds; round++) {
      const op = newOperation();
      const spec = this.#spec(op, { headers });
      const before = await this.#state();
      const prepared = await Promise.all(Array.from({ length: requests }, () => prepare(spec)));
      // Lets the server take in every held request, and lets an answer that does not wait for
      // the last byte arrive while we can still tell.
      await sleep(HOLD_MS);
      // Synchronous loop: the last byte of every duplicate is written before this process can
      // read any answer to them, so all of them are outstanding at the same time.
      for (const p of prepared) p.release();
      const outcomes = await Promise.all(prepared.map((p) => p.done));
      this.#track(outcomes);
      this.#record(`round ${round}: ${requests} duplicates`, summarise(outcomes));

      const responses = outcomes.filter((o) => o.kind === "response");
      const winners = responses.filter(ok);
      const conflicts = responses.filter((r) => this.#isConflict(r));
      const others = responses.filter((r) => !ok(r) && !this.#isConflict(r));
      const failure = outcomes.find((o) => o.kind === "failure");

      // A duplicate refused as "still outstanding" before its last byte did overlap. Any other
      // answer that early means the server did not wait for the request.
      if (outcomes.every((o) => o.kind === "response" && (!o.early || this.#isConflict(o)))) {
        overlapped++;
      }

      for (const other of winners.slice(1))
        this.#sameAnswer(winners[0]!, other, "two concurrent duplicates");
      const rejected = others.find(
        (r) => r.status >= 400 && r.status < 500 && !UNRELATED.has(r.status),
      );
      if (rejected) {
        this.#f.violation(
          "duplicate-rejected",
          `A concurrent duplicate got ${rejected.status}. Expected the original result or ${this.#conflictNames()}.`,
        );
      }
      if (this.#config.expect.concurrent === "conflict" && winners.length > 1) {
        this.#f.violation(
          "conflict-expected",
          `${winners.length} of ${requests} duplicates succeeded; expect.concurrent asks for ${this.#conflictNames()} while the original is outstanding.`,
        );
      }
      if (this.#config.expect.concurrent === "replay" && conflicts.length > 0) {
        this.#f.violation(
          "replay-expected",
          `${conflicts.length} of ${requests} duplicates got ${conflicts[0]!.status}; expect.concurrent asks for the original result.`,
        );
      }

      // Afterwards the key must lead to the result, exactly once.
      const final = await this.#sendUntilNoConflict("later replay", op);
      if (final.kind === "response") {
        if (this.#isConflict(final)) {
          this.#f.violation(
            "key-stuck",
            `Every duplicate was answered, but the key still gets ${final.status} after ${this.#config.settleMs} ms.`,
          );
        } else if (ok(final) && winners[0])
          this.#sameAnswer(winners[0], final, "a duplicate and the later replay");
      }
      const bad = others.find((r) => r !== rejected);
      if (failure?.kind === "failure") problem ??= `A duplicate got no answer: ${failure.reason}.`;
      else if (bad)
        problem ??= `A duplicate got ${bad.status}, which says nothing about idempotency.`;
      else if (final.kind === "failure")
        problem ??= `The later replay got no answer: ${final.reason}.`;
      else if (!ok(final) && !this.#isConflict(final)) {
        problem ??= `The later replay got ${final.status}.`;
      }

      await this.#expectOneEffect(
        before,
        `${requests} concurrent duplicates and one later replay`,
        problem,
      );
      if (this.#f.violations.length > 0) return;
      if (problem) throw new Inconclusive(problem);
    }
    if (overlapped === 0) {
      throw new Inconclusive(
        "The server answered before the duplicates were complete, so they never overlapped.",
      );
    }
    this.#f.note(
      `${requests} duplicates were in flight together in ${overlapped} of ${rounds} rounds.`,
    );
  }

  async #differentBody() {
    const alternate = { body: this.#config.alternateBody };
    // The alternate body must be acceptable by itself, or a rejection would prove nothing.
    const control = await this.#send("alternate body, own key", newOperation(), alternate);
    if (!ok(this.#answered(control, "The alternate body with its own key"))) {
      throw new Inconclusive(
        `alternateBody gets ${(control as Response).status} even with its own key, so a rejection would not show that the key was checked.`,
      );
    }
    const op = newOperation();
    const { first, before } = await this.#original(op);
    const second = await this.#sendUntilNoConflict("same key, alternate body", op, alternate);
    await this.#all(
      () => this.#expectUnchanged(before, "the request with a different body"),
      () =>
        this.#judgeDifferentBody(
          first,
          this.#answered(second, "The request with a different body"),
        ),
      async () => {
        // The mismatch must not have damaged the stored result.
        const again = await this.#sendUntilNoConflict("replay of the original", op);
        await this.#judgeFollowUp(first, again, before, "the replay of the original");
      },
    );
  }

  #judgeDifferentBody(first: Response, answer: Response) {
    const expected = this.#config.expect.differentBody;

    if (ok(answer)) {
      if (expected === "reject") {
        this.#f.violation(
          "different-body-accepted",
          `The server answered ${answer.status} to a used key with a different body; expect.differentBody asks for a rejection.`,
        );
        this.#compare(first, answer, false);
      } else {
        this.#sameAnswer(first, answer, "the original and the request with a different body");
        this.#f.note(
          "The server returned the original result and did not report the different body. The draft allows this for servers without a fingerprint, but a client bug stays hidden.",
        );
      }
      return;
    }
    if (answer.status < 400 || answer.status >= 500 || UNRELATED.has(answer.status)) {
      throw new Inconclusive(
        `The different body got ${answer.status}, which does not show a key check.`,
      );
    }
    if (expected === "replay") {
      this.#f.violation(
        "different-body-rejected",
        `The server answered ${answer.status}; expect.differentBody asks for the original result.`,
      );
    } else if (answer.status !== 422) {
      this.#f.note(`Rejected with ${answer.status}; the draft recommends 422.`);
    }
  }

  async #afterError() {
    const op = newOperation();
    const failing = this.#config.failingRequest!;
    const variation: Variation = {
      headers: failing.headers,
      ...(failing.body === undefined ? {} : { body: failing.body }),
    };
    const reference = await this.#failingReference();
    const start = await this.#state();
    const first = this.#answered(
      await this.#send("failing request", op, variation),
      "The failing request",
    );
    if (first.status < 400) {
      throw new Inconclusive(
        `failingRequest got ${first.status}, not an error, so there was no error to recover from.`,
      );
    }
    if (UNRELATED.has(first.status)) {
      throw new Inconclusive(
        `failingRequest got ${first.status}, which the server sends before it looks at the key.`,
      );
    }
    const second = this.#answered(
      await this.#sendUntilNoConflict("identical retry", op, variation),
      "The retry",
    );
    const afterSecond = await this.#state();

    // The first answer was complete, so nothing is outstanding and 409 can only be a leftover lock.
    if (this.#isConflict(second) && !this.#isConflict(first)) {
      this.#f.violation(
        "key-stuck",
        `The first attempt ended with ${first.status}, but the key still gets ${second.status} after ${this.#config.settleMs} ms. No retry can succeed.`,
      );
      return this.#judgeTotal(start, afterSecond, reference, false);
    }
    const expected = this.#config.expect.afterError;
    if (ok(second)) {
      if (expected === "replay") {
        this.#f.violation(
          "error-not-replayed",
          `The retry got ${second.status}; expect.afterError asks for the stored ${first.status}.`,
        );
      }
      this.#f.note("The retry was executed and succeeded.");
      const third = await this.#sendUntilNoConflict("replay of the success", op, variation);
      const last = await this.#state();
      return this.#all(
        async () => {
          // Complete before the replay and changed after it: that was the replay. Otherwise a
          // part of the effect may only have arrived late, and the total decides.
          const complete =
            start !== undefined &&
            reference !== undefined &&
            reference.one.size > 0 &&
            this.#compareWithOne(start, afterSecond!, reference) === "same";
          const changes = this.#changes(afterSecond, last);
          if (complete && changes.length > 0) {
            await this.#stateViolation(
              "state-changed",
              "State changed after the replay of the successful retry: the operation had an effect again.",
              changes,
            );
          } else await this.#judgeTotal(start, last, reference, true);
        },
        () => this.#judgeReplay(second, this.#answered(third, "The replay")),
      );
    }
    await this.#judgeTotal(start, afterSecond, reference, false);
    if (second.status !== first.status) {
      throw new Inconclusive(
        `The first attempt got ${first.status} and the identical retry ${second.status}.`,
      );
    }
    if (expected === "retry") {
      this.#f.violation(
        "error-replayed",
        `The retry got ${second.status} again; expect.afterError asks for a new attempt that succeeds.`,
      );
    }
    this.#f.note(`The retry got ${second.status} again, either stored or produced anew.`);
  }

  /**
   * The effect of one successful operation of the kind that failingRequest sends. A body of its
   * own may move other amounts, so it is measured without the headers that make it fail.
   * Undefined if that is impossible because the body itself causes the error.
   */
  async #failingReference(): Promise<Calibration | undefined> {
    const { headers, body } = this.#config.failingRequest!;
    if (body === undefined || !this.#config.probe) return this.#calibration as Calibration;
    if (Object.keys(headers).length === 0) return undefined;
    try {
      return await this.#measure("failing body without the failing headers", { body });
    } catch (error) {
      if (!(error instanceof Inconclusive) || this.#unknownOutcome) throw error;
      return undefined;
    }
  }

  /** Judges what a failed attempt and all its retries did together: at most one operation. */
  async #judgeTotal(
    start: Json | undefined,
    end: Json | undefined,
    reference: Calibration | undefined,
    succeeded: boolean,
  ) {
    if (start === undefined || end === undefined) return;
    const changes = diff(start, end);
    if (changes.length === 0) {
      if (!succeeded) return;
      throw new Inconclusive(
        "The retry reported success, but the state shows no effect. It may arrive late: raise probe.delayMs.",
      );
    }
    const one = reference ?? (this.#calibration as Calibration);
    const comparison = this.#compareWithOne(start, end, one);
    if (comparison === "same") {
      if (!succeeded) {
        this.#f.note("Every attempt reported an error, but together they had the effect of one.");
      }
      return;
    }
    const seen = effect(start, end);
    const others = [...addedEntries(one.one, start, end)].some(([key, entries]) =>
      entries.some((entry) => isOtherKind(one.entries.get(key) ?? [], entry)),
    );
    // A server may record a failed attempt. Only if everything that one operation moves has moved
    // too far, by entries like those of a success, was the work itself done twice.
    if (reference && comparison === "more" && allMore(one.one, seen) && !others) {
      return this.#stateViolation(
        "duplicate-effect",
        "The failed attempt and its retries together changed state more than one operation does.",
        changes,
      );
    }
    this.#f.differ(changes.map((c) => this.#difference("state", c)));
    throw new Inconclusive(
      reference
        ? "The failed attempt and its retry changed state differently from one operation, but this does not prove that the work was done twice: the server may record failed attempts. Use probe.select to look only at successful operations."
        : "The effect of failingRequest.body cannot be measured by itself, because it fails without extra headers, so the state change cannot be judged. Make the request fail with a header instead.",
    );
  }

  async #disconnect() {
    const op = newOperation();
    const before = await this.#state();
    const abandoned = await prepare(this.#spec(op));
    abandoned.release();
    await abandoned.sent;
    abandoned.abort();
    const outcome = await abandoned.done;
    this.#record(
      "first request",
      outcome.kind === "failure" ? outcome.reason : `${outcome.status}`,
    );
    if (outcome.kind === "response") {
      throw new Inconclusive("The server answered before the client could disconnect.");
    }
    if (!outcome.outcomeUnknown)
      throw new Inconclusive(`The first request failed: ${outcome.reason}.`);

    // Wait for the abandoned request to take effect, so that the retry is a true duplicate.
    const deadline = performance.now() + this.#config.settleMs;
    let settled = await this.#state();
    while (this.#compareWithOne(before!, settled!) !== "same") {
      if (performance.now() > deadline) {
        this.#unknownOutcome = true;
        throw new Inconclusive(
          `The abandoned request did not show the effect of one operation within ${this.#config.settleMs} ms. The server may have cancelled it, or may need a higher settleMs; the retry would not be a duplicate.`,
        );
      }
      await sleep(RETRY_PAUSE_MS);
      settled = await this.#state();
    }

    const retry = await this.#sendUntilNoConflict("retry", op);
    await this.#expectUnchanged(settled, "the retry after a disconnect");
    const answer = this.#answered(retry, "The retry");
    if (this.#isConflict(answer)) {
      throw new Inconclusive(
        `The retry still gets ${answer.status} after ${this.#config.settleMs} ms. The abandoned request is either slow or has left its lock behind; raise settleMs to tell them apart.`,
      );
    }
    if (!ok(answer)) return this.#rejectedReplay(answer);
    const again = await this.#sendUntilNoConflict("second retry", op);
    await this.#judgeFollowUp(answer, again, settled, "the second retry");
  }

  async #missingKey() {
    const before = await this.#state();
    const answer = this.#answered(
      await this.#send("request without a key", newOperation(), { withoutKey: true }),
      "The request without a key",
    );
    const expected = this.#config.expect.missingKey;
    if (ok(answer)) {
      if (expected === "reject") {
        this.#f.violation(
          "missing-key-accepted",
          `The server executed a request without a key (${answer.status}); expect.missingKey asks for a rejection.`,
        );
      } else if (expected === "undeclared") {
        throw new Inconclusive(
          `The server accepts requests without a key (${answer.status}). That is wrong only if the key is required: set expect.missingKey to "reject" or "accept".`,
        );
      }
      return;
    }
    if (answer.status < 400 || answer.status >= 500 || UNRELATED.has(answer.status)) {
      throw new Inconclusive(
        `The request without a key got ${answer.status}, which does not show a key check.`,
      );
    }
    await this.#expectUnchanged(before, "the rejected request without a key");
    if (expected === "accept") {
      this.#f.violation(
        "missing-key-rejected",
        `The server answered ${answer.status}; expect.missingKey says that the key is optional.`,
      );
    } else if (answer.status !== 400) {
      this.#f.note(`Rejected with ${answer.status}; the draft recommends 400.`);
    }
  }

  // --- judging ---------------------------------------------------------------------------

  async #calibrate() {
    if (this.#calibration instanceof Inconclusive) throw this.#calibration;
    if (this.#calibration) return;
    try {
      this.#calibration = await this.#measure("calibration");
    } catch (error) {
      if (error instanceof Inconclusive) this.#calibration = error;
      throw error;
    }
  }

  /**
   * Runs two ordinary operations, to learn that the request works and what one operation does to
   * the state. Only what both change by the same amount can be counted: a timestamp cannot.
   */
  async #measure(label: string, variation?: Variation): Promise<Calibration> {
    const start = await this.#state();
    this.#baseline(await this.#send(label, newOperation(), variation));
    if (start === undefined) return { one: new Map(), uncountable: new Set(), entries: new Map() };
    const middle = (await this.#state())!;
    // Nothing is sent in this time. It also gives the two operations different timestamps.
    await sleep(this.#ctx.watchMs ?? WATCH_MS);
    if (diff(middle, await this.#state()).length > 0) throw new Inconclusive(UNSTABLE);
    this.#baseline(await this.#send(`second ${label}`, newOperation(), variation));
    const end = (await this.#state())!;
    if (diff(start, middle).length === 0 || diff(middle, end).length === 0) {
      throw new Inconclusive(
        "A successful request did not change the probed state, so the probe cannot show a duplicate. Check probe.url and probe.select, or raise probe.delayMs if the change appears later.",
      );
    }
    await sleep(RETRY_PAUSE_MS);
    if (diff(end, await this.#state()).length > 0) throw new Inconclusive(UNSTABLE);

    const one = effect(start, middle);
    const second = effect(middle, end);
    const uncountable = new Set<string>();
    for (const key of new Set([...one.keys(), ...second.keys()])) {
      const only = (e: Map<string, number>) => new Map(e.has(key) ? [[key, e.get(key)!]] : []);
      if (compareEffects(only(one), only(second)) !== "same") uncountable.add(key);
    }
    for (const key of uncountable) one.delete(key);
    const entries = addedEntries(one, start, middle);
    for (const [key, more] of addedEntries(one, middle, end)) entries.get(key)?.push(...more);
    return { one, uncountable, entries };
  }

  /** Compares a state change with the effect of one operation, over the countable quantities. */
  #compareWithOne(
    before: Json,
    after: Json,
    { one, uncountable } = this.#calibration as Calibration,
  ): EffectComparison {
    if (one.size === 0) {
      throw new Inconclusive(
        "The probed state changes, but no number, list length or key count in it changes by the same amount for each operation, so operations cannot be counted. Probe something countable, such as a list or a total.",
      );
    }
    const seen = effect(before, after);
    for (const key of uncountable) seen.delete(key);
    return compareEffects(one, seen);
  }

  /** Sends the first request of an operation and returns the state once its effect is complete. */
  async #original(op: Operation): Promise<{ first: Response; before: Json | undefined }> {
    const start = await this.#state();
    const first = this.#baseline(await this.#send("first request", op));
    const before = await this.#state();
    if (start !== undefined && before !== undefined) {
      // Without anything countable the exact comparison after the replay still works.
      const countable = (this.#calibration as Calibration).one.size > 0;
      if (countable && this.#compareWithOne(start, before) !== "same") {
        throw new Inconclusive(
          "Two ordinary operations changed the probed state differently, so a later change cannot be attributed. The effect may arrive late (raise probe.delayMs), or other traffic may be changing the state.",
        );
      }
    }
    return { first, before };
  }

  #baseline(outcome: Outcome): Response {
    const response = this.#answered(outcome, "The first request");
    if (!ok(response)) {
      const hint =
        response.status >= 300 && response.status < 400 ? " Redirects are not followed." : "";
      throw new Inconclusive(
        `An ordinary request with a new key got ${response.status} instead of a 2xx status.${hint} Fix the request in the config first.`,
      );
    }
    return response;
  }

  #answered(outcome: Outcome, subject: string): Response {
    if (outcome.kind === "failure")
      throw new Inconclusive(`${subject} got no answer: ${outcome.reason}.`);
    return outcome;
  }

  /** Runs every step. A step that cannot tell must not hide what a later step proves. */
  async #all(...steps: (() => void | Promise<void>)[]) {
    let unclear: Inconclusive | undefined;
    for (const step of steps) {
      try {
        await step();
      } catch (error) {
        if (!(error instanceof Inconclusive)) throw error;
        unclear ??= error;
      }
    }
    if (unclear) throw unclear;
  }

  /** A follow-up to a completed operation: no effect, and the same answer. */
  #judgeFollowUp(first: Response, outcome: Outcome, before: Json | undefined, subject: string) {
    return this.#all(
      () => this.#expectUnchanged(before, subject),
      () => this.#judgeReplay(first, this.#answered(outcome, "The replay")),
    );
  }

  #judgeReplay(first: Response, replay: Response) {
    if (ok(replay)) this.#sameAnswer(first, replay, "the original and the replay");
    else this.#rejectedReplay(replay);
  }

  #rejectedReplay(replay: Response) {
    if (replay.status < 400 || replay.status >= 500 || UNRELATED.has(replay.status)) {
      throw new Inconclusive(
        `The replay got ${replay.status}, which says nothing about idempotency.`,
      );
    }
    const lasting = this.#isConflict(replay) ? ` for ${this.#config.settleMs} ms` : "";
    this.#f.violation(
      "replay-rejected",
      `The original request succeeded, but its replay got ${replay.status}${lasting}. The client cannot learn the result.`,
    );
  }

  #sameAnswer(first: Response, second: Response, subject: string) {
    if (this.#config.expect.replay === "success") {
      if (!this.#config.probe && this.#differences(first, second).length > 0) {
        throw new Inconclusive(
          "The answers differ and there is no probe to show whether the operation ran twice.",
        );
      }
      return;
    }
    this.#compare(first, second, true, subject);
  }

  #compare(first: Response, second: Response, violation: boolean, subject = "") {
    // One example is enough; eight duplicates would give seven similar lists.
    if (this.#f.violations.some((v) => v.code === "different-result")) return;
    const found = this.#differences(first, second);
    if (found.length === 0) return;
    this.#f.differ(found);
    if (violation) {
      this.#f.violation(
        "different-result",
        `The answers differ between ${subject}. If a listed field may change, add it to compare.ignoreBody or set expect.replay to "success".`,
      );
    }
  }

  #differences(first: Response, second: Response): Difference[] {
    const { headers, ignoreBody } = this.#config.compare;
    const out: Difference[] = [];
    if (first.status !== second.status) {
      out.push(
        this.#difference("status", { path: "", first: first.status, second: second.status }),
      );
    }
    for (const name of headers) {
      if (first.headers[name] !== second.headers[name]) {
        out.push(
          this.#difference("header", {
            path: name,
            first: first.headers[name],
            second: second.headers[name],
          }),
        );
      }
    }
    const parse = (r: Response) => without(parseJson(r.text) ?? r.text, ignoreBody);
    return [...out, ...diff(parse(first), parse(second)).map((c) => this.#difference("body", c))];
  }

  #difference(what: Difference["what"], change: Change): Difference {
    // Redacted by segment, because escaping changes a secret that contains "/" or "~".
    const segments = what === "header" ? [change.path] : parsePointer(change.path);
    const name = segments.find(isSensitiveName);
    const show = (value: Json | undefined) => {
      if (value === undefined) return "(absent)";
      const text = JSON.stringify(this.#ctx.redact(value, name));
      return text.length > 200 ? `${text.slice(0, 200)}… (${text.length} characters)` : text;
    };
    const shown = segments.map((segment) => this.#ctx.redact(segment) as string);
    const path = what === "header" ? shown[0]! : shown.map((t) => `/${escapeToken(t)}`).join("");
    return { what, path, first: show(change.first), second: show(change.second) };
  }

  /** A follow-up must leave the state exactly as it was. */
  async #expectUnchanged(before: Json | undefined, subject: string) {
    const changes = this.#changes(before, await this.#state());
    if (changes.length === 0) return;
    await this.#stateViolation(
      "state-changed",
      `State changed after ${subject}: the operation had an effect again.`,
      changes,
    );
  }

  /** A burst must have the effect that one operation had during calibration. */
  async #expectOneEffect(before: Json | undefined, subject: string, problem?: string) {
    const after = await this.#state();
    if (before === undefined || after === undefined) return;
    const comparison = this.#compareWithOne(before, after);
    if (comparison === "more") {
      await this.#stateViolation(
        "duplicate-effect",
        `${subject} changed state more than one operation does.`,
        diff(before, after),
      );
    } else if (comparison === "different" && this.#f.violations.length === 0) {
      this.#f.differ(diff(before, after).map((c) => this.#difference("state", c)));
      throw new Inconclusive(
        problem ??
          "The burst changed state differently from a single operation, but not clearly more. Use probe.select or probe.ignore to leave out unrelated values, or raise probe.delayMs.",
      );
    }
  }

  async #stateViolation(code: string, message: string, changes: Change[]) {
    if (this.#f.violations.some((v) => v.code === code)) return;
    const settled = await this.#state();
    await sleep(RETRY_PAUSE_MS * 2);
    if (diff(settled, await this.#state()).length > 0) throw new Inconclusive(UNSTABLE);
    this.#f.differ(changes.map((c) => this.#difference("state", c)));
    this.#f.violation(code, message);
  }

  #changes(before: Json | undefined, after: Json | undefined): Change[] {
    return before === undefined || after === undefined ? [] : diff(before, after);
  }

  #isConflict = (r: Response) => this.#config.expect.conflictStatus.includes(r.status);
  #conflictNames = () => this.#config.expect.conflictStatus.join(" or ");

  // --- traffic ---------------------------------------------------------------------------

  #spec(op: Operation, variation: Variation = {}): RequestSpec {
    const { request, key, timeoutMs } = this.#config;
    const headers = mergeHeaders(request.headers, variation.headers ?? {});
    let body = fill("body" in variation ? variation.body : request.body, op.uuid);
    if (key.in === "header") {
      if (!variation.withoutKey)
        headers[key.name] = key.format === "quoted" ? `"${op.key}"` : op.key;
    } else if (body !== undefined) {
      const at = key.pointer.lastIndexOf("/");
      const parent = getPointer(body, key.pointer.slice(0, at)) as Record<string, Json>;
      const [name] = parsePointer(key.pointer.slice(at)) as [string];
      if (variation.withoutKey) delete parent[name];
      else parent[name] = op.key;
    }
    if (
      body !== undefined &&
      !Object.keys(headers).some((h) => h.toLowerCase() === "content-type")
    ) {
      headers["content-type"] = "application/json";
    }
    body = body === undefined ? undefined : JSON.stringify(body);
    return { target: this.#ctx.request, method: request.method, headers, body, timeoutMs };
  }

  async #send(label: string, op: Operation, variation?: Variation): Promise<Outcome> {
    const outcome = await send(this.#spec(op, variation));
    this.#track([outcome]);
    this.#record(label, summarise([outcome]));
    return outcome;
  }

  /** Repeats a request while the server says that the original is outstanding. */
  async #sendUntilNoConflict(
    label: string,
    op: Operation,
    variation?: Variation,
  ): Promise<Outcome> {
    const deadline = performance.now() + this.#config.settleMs;
    for (let attempt = 1; ; attempt++) {
      const outcome = await send(this.#spec(op, variation));
      this.#track([outcome]);
      const waiting = outcome.kind === "response" && this.#isConflict(outcome);
      if (!waiting || performance.now() > deadline) {
        this.#record(attempt === 1 ? label : `${label} (attempt ${attempt})`, summarise([outcome]));
        return outcome;
      }
      await sleep(RETRY_PAUSE_MS * Math.min(attempt, 8));
    }
  }

  #track(outcomes: Outcome[]) {
    if (outcomes.some((o) => o.kind === "failure" && o.outcomeUnknown)) this.#unknownOutcome = true;
  }

  #record(label: string, result: string) {
    this.#f.exchanges.push({ label, result });
  }

  async #state(): Promise<Json | undefined> {
    const { probe, timeoutMs } = this.#config;
    if (!probe) return undefined;
    if (probe.delayMs > 0) await sleep(probe.delayMs);
    const target = this.#ctx.probe!;
    const outcome = await send({
      target,
      method: "GET",
      headers: { ...probe.headers },
      body: undefined,
      timeoutMs,
    });
    if (outcome.kind === "failure")
      throw new Inconclusive(`The state probe failed: ${outcome.reason}.`);
    if (!ok(outcome))
      throw new Inconclusive(`The state probe got ${outcome.status} instead of a 2xx status.`);
    const json = parseJson(outcome.text);
    if (json === undefined) throw new Inconclusive("The state probe did not return JSON.");
    if (probe.select.length === 0) return without(json, probe.ignore);
    // Pointers in `ignore` address the whole document, so apply them before selecting.
    const kept = without(json, probe.ignore);
    const selected = probe.select.map((pointer): [string, Json] => {
      const value = getPointer(kept, pointer);
      if (value === undefined)
        throw new Inconclusive(`The probed state has no value at ${pointer}.`);
      return [pointer, value];
    });
    return Object.fromEntries(selected);
  }
}

const UNSTABLE =
  "The probed state changes while twicefold sends nothing, so changes cannot be attributed. Stop other traffic, or leave the changing values out with probe.ignore.";

function mergeHeaders(base: Record<string, string>, extra: Record<string, string>) {
  const replaced = new Set(Object.keys(extra).map((h) => h.toLowerCase()));
  const kept = Object.entries(base).filter(([name]) => !replaced.has(name.toLowerCase()));
  return { ...Object.fromEntries(kept), ...extra };
}

/** Copies a body and replaces {{uuid}} in its strings. */
function fill(value: Json | undefined, uuid: string): Json | undefined {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value).replaceAll("{{uuid}}", uuid)) as Json;
}

function summarise(outcomes: Outcome[]): string {
  const counts = new Map<string, number>();
  for (const o of outcomes) {
    const name = o.kind === "response" ? String(o.status) : `no answer (${o.reason})`;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  if (outcomes.length === 1) return [...counts.keys()][0]!;
  return [...counts].map(([name, n]) => `${n} × ${name}`).join(", ");
}
