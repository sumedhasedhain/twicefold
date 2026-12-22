// The demo shop with one planted idempotency bug at a time.
//   node examples/buggy-server.ts --bug race [--port 4107]
import { problem, serve, type Handler, type Reply } from "./shop.ts";

type Entry = { fingerprint: string; reply: Reply | undefined };

/**
 * Key handling that is right except for the switches the bugs turn on. An entry without a reply
 * is a lock held by an outstanding request.
 */
function withFlaw(flaw: {
  allowsMissingKey?: boolean;
  checksThenActs?: boolean;
  ignoresBody?: boolean;
  keepsLockAfterError?: boolean;
  chargesBeforeFailing?: boolean;
  queuesFailedJob?: boolean;
  forgetsKeyOnMismatch?: boolean;
  savesOnDelivery?: boolean;
  chargesOnReplay?: boolean;
}): Handler {
  const entries = new Map<string, Entry>();
  const queued = new Set<string>();

  return async ({ key, fingerprint, order, faulty, onDelivery }, shop) => {
    if (!key) {
      if (flaw.allowsMissingKey) return shop.charge(order, faulty);
      return problem(400, "Idempotency-Key is missing");
    }
    const seen = entries.get(key);
    if (seen) {
      if (seen.fingerprint !== fingerprint && !flaw.ignoresBody) {
        // BUG mismatch-forgets-key: the next true retry finds no entry and charges again.
        if (flaw.forgetsKeyOnMismatch) entries.delete(key);
        return problem(422, "Idempotency-Key is already used with a different body");
      }
      if (!seen.reply) return problem(409, "A request is outstanding for this Idempotency-Key");
      if (flaw.chargesOnReplay) await shop.charge(order, false);
      return seen.reply;
    }

    const entry: Entry = { fingerprint, reply: undefined };
    // BUG race: other requests look the key up before this one has stored it.
    if (!flaw.checksThenActs) entries.set(key, entry);

    // BUG error-double-charge: the money moves, and only then does the request fail.
    if (faulty && flaw.chargesBeforeFailing) await shop.charge(order, false);
    // BUG error-requeued: the failed job stays queued and runs together with the retry.
    if (queued.delete(key)) await shop.charge(order, false);
    if (faulty && flaw.queuesFailedJob) queued.add(key);
    const reply = await shop.charge(order, faulty);

    if (reply.status >= 500) {
      // BUG error-burns-key: the lock stays, so every retry gets 409 forever.
      if (!flaw.keepsLockAfterError) entries.delete(key);
      return reply;
    }
    const save = () => {
      entry.reply = reply;
      entries.set(key, entry);
    };
    if (flaw.savesOnDelivery) {
      // BUG lost-response: if the client has gone, the result is forgotten, but not the charge.
      onDelivery((delivered) => (delivered ? save() : entries.delete(key)));
    } else save();
    return reply;
  };
}

/** Every planted bug, by name. The tests require that twicefold catches each one. */
export const BUGS: Record<string, () => Handler> = {
  // The key is ignored altogether.
  "no-keys":
    () =>
    ({ order, faulty }, shop) =>
      shop.charge(order, faulty),
  // Looks up, works, then stores: replays are fine, simultaneous duplicates are not.
  race: () => withFlaw({ checksThenActs: true }),
  // Returns the stored answer but charges again: only the state shows it.
  "silent-charge": () => withFlaw({ chargesOnReplay: true }),
  // The body is part of the lookup key, so a changed body runs as a new operation.
  "key-plus-body": () => {
    const inner = withFlaw({});
    return (request, shop) =>
      inner({ ...request, key: request.key && request.key + request.fingerprint }, shop);
  },
  // A changed body gets the old answer without any sign of the mistake.
  "body-ignored": () => withFlaw({ ignoresBody: true }),
  "error-burns-key": () => withFlaw({ keepsLockAfterError: true }),
  "error-double-charge": () => withFlaw({ chargesBeforeFailing: true }),
  "error-requeued": () => withFlaw({ queuesFailedJob: true }),
  "mismatch-forgets-key": () => withFlaw({ forgetsKeyOnMismatch: true }),
  "lost-response": () => withFlaw({ savesOnDelivery: true }),
  "missing-key": () => withFlaw({ allowsMissingKey: true }),
};

if (import.meta.main) serve("bug", Object.keys(BUGS), (name) => BUGS[name]!());
