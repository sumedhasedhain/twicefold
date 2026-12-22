// A tiny in-memory payment API for the two demo servers. All data is synthetic.
//
//   POST /charges   {"account": "...", "amount": 500}
//   GET  /state     every charge and the total: the state probe
//   GET  /stats     how many duplicates the barrier has held at the same moment
//
// Two request headers exist only to make tests deterministic:
//   X-Demo-Barrier: 8    hold the request until 8 with the same key have fully arrived
//   X-Demo-Fault: once   the first attempt with a key fails with 503
import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { parseArgs } from "node:util";

export interface Order {
  account: string;
  amount: number;
}

export interface Reply {
  status: number;
  body: unknown;
}

export interface ChargeRequest {
  key: string | undefined;
  /** Hash of the body, to recognise a key that comes back with a different one. */
  fingerprint: string;
  order: Order;
  /** This attempt must fail, because the client sent X-Demo-Fault. */
  faulty: boolean;
  /** Tells whether the client was still there to take the response. */
  onDelivery: (callback: (delivered: boolean) => void) => void;
}

/** What the two demo servers implement: all their key handling is in here. */
export type Handler = (request: ChargeRequest, shop: Shop) => Promise<Reply>;

export const problem = (status: number, title: string): Reply => ({ status, body: { title } });

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class Shop {
  readonly charges: { id: string; account: string; amount: number }[] = [];
  /** Slow enough that another request can get in between, like a real database call. */
  readonly #workMs: number;

  constructor(workMs = 5) {
    this.#workMs = workMs;
  }

  work(): Promise<unknown> {
    return pause(this.#workMs);
  }

  async charge(order: Order, faulty: boolean): Promise<Reply> {
    await this.work();
    if (faulty) return problem(503, "The payment provider is unavailable");
    const charge = { id: `ch_${randomUUID()}`, ...order };
    this.charges.push(charge);
    return { status: 201, body: charge };
  }

  state() {
    return { charges: this.charges, total: this.charges.reduce((sum, c) => sum + c.amount, 0) };
  }
}

/** Holds requests until `size` with the same key are inside, which proves that they overlap. */
class Barrier {
  readonly #waiting = new Map<string, (() => void)[]>();
  /** The group sizes that were complete and were let through together. */
  readonly released: number[] = [];

  async enter(key: string, size: number): Promise<boolean> {
    const group = this.#waiting.get(key) ?? [];
    this.#waiting.set(key, group);
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const timer = setTimeout(() => resolve(false), 2000);
    group.push(() => resolve(true));
    if (group.length === size) {
      this.#waiting.delete(key);
      this.released.push(group.length);
      for (const open of group) open();
    }
    const complete = await promise;
    clearTimeout(timer);
    if (!complete) this.#waiting.delete(key);
    return complete;
  }
}

export function createShopServer(handler: Handler): Server {
  const shop = new Shop();
  const barrier = new Barrier();
  const failedOnce = new Set<string>();

  async function route(req: IncomingMessage, res: ServerResponse): Promise<Reply> {
    if (req.method === "GET" && req.url === "/state") return { status: 200, body: shop.state() };
    if (req.method === "GET" && req.url === "/stats") {
      return { status: 200, body: { barrierGroups: barrier.released } };
    }
    if (req.method !== "POST" || req.url !== "/charges") return problem(404, "Not found");

    const text = await readBody(req);
    if (text === undefined) return problem(413, "The body is too large");
    const order = parseOrder(text);
    if (!order) return problem(400, 'Send {"account": string, "amount": positive integer}');

    const header = req.headers["idempotency-key"];
    const key = typeof header === "string" && header.length <= 255 ? header : undefined;
    const size = Number(req.headers["x-demo-barrier"] ?? 0);
    if (key && Number.isInteger(size) && size >= 2 && size <= 32) {
      if (!(await barrier.enter(key, size))) {
        return problem(503, `The barrier did not see ${size} requests together`);
      }
    }
    const faulty = req.headers["x-demo-fault"] === "once" && !failedOnce.has(key ?? "");
    if (faulty) failedOnce.add(key ?? "");
    const fingerprint = createHash("sha256").update(text).digest("hex");
    const onDelivery = (callback: (delivered: boolean) => void) => {
      if (res.closed) callback(false);
      else res.once("close", () => callback(res.writableFinished));
    };
    return handler({ key, fingerprint, order, faulty, onDelivery }, shop);
  }

  return createServer((req, res) => {
    route(req, res)
      .catch(() => problem(500, "Internal error"))
      .then(({ status, body }) => {
        const type = status < 400 ? "application/json" : "application/problem+json";
        res.writeHead(status, { "content-type": type });
        res.end(JSON.stringify(body));
      })
      .catch(() => res.destroy());
  });
}

async function readBody(req: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > 64 * 1024) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseOrder(text: string): Order | undefined {
  try {
    const { account, amount } = JSON.parse(text) as Partial<Order>;
    if (typeof account !== "string" || !Number.isInteger(amount) || amount! <= 0) return undefined;
    return { account, amount: amount! };
  } catch {
    return undefined;
  }
}

/** Command line shared by both servers: --port, and one choice such as --bug. */
export function serve(option: string, choices: string[], create: (choice: string) => Handler) {
  const { values } = parseArgs({
    options: { port: { type: "string", default: "4107" }, [option]: { type: "string" } },
  }) as { values: Record<string, string | undefined> };
  const choice = values[option] ?? choices[0]!;
  if (!choices.includes(choice)) {
    console.error(`--${option} must be one of: ${choices.join(", ")}`);
    process.exitCode = 1;
    return;
  }
  const server = createShopServer(create(choice));
  server.listen(Number(values.port), "127.0.0.1", () => {
    console.log(`Demo shop (${option}: ${choice}) on http://127.0.0.1:${values.port}`);
  });
}
