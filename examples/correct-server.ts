// The demo shop with correct idempotency keys.
//   node examples/correct-server.ts [--concurrent conflict|wait] [--port 4107]
import { problem, serve, type Handler, type Reply } from "./shop.ts";

export function correct(whileOutstanding: "conflict" | "wait"): Handler {
  const entries = new Map<string, { fingerprint: string; reply: Promise<Reply>; done: boolean }>();

  return async ({ key, fingerprint, order, faulty }, shop) => {
    if (!key) return problem(400, "Idempotency-Key is missing");
    const seen = entries.get(key);
    if (seen) {
      if (seen.fingerprint !== fingerprint) {
        return problem(422, "Idempotency-Key is already used with a different body");
      }
      if (!seen.done && whileOutstanding === "conflict") {
        return problem(409, "A request is outstanding for this Idempotency-Key");
      }
      return seen.reply;
    }
    // No await between the lookup above and this line: the claim on the key is atomic. With a
    // database, use a unique constraint and insert the key before doing the work.
    const entry = { fingerprint, reply: shop.charge(order, faulty), done: false };
    entries.set(key, entry);
    const reply = await entry.reply;
    entry.done = true;
    // Nothing was charged, so the client may try again with the same key.
    if (reply.status >= 500) entries.delete(key);
    return reply;
  };
}

if (import.meta.main) {
  serve("concurrent", ["conflict", "wait"], (mode) => correct(mode as "conflict" | "wait"));
}
