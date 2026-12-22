// Runs the scenarios in this process against real servers on loopback.
import assert from "node:assert/strict";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { BUGS } from "../examples/buggy-server.ts";
import { correct } from "../examples/correct-server.ts";
import { createShopServer, type Handler } from "../examples/shop.ts";
import { parseConfig, SCENARIOS, type ScenarioId } from "../src/config.ts";
import { createGuard } from "../src/guard.ts";
import { openSockets } from "../src/http.ts";
import type { Json } from "../src/json.ts";
import { createRedactor } from "../src/redact.ts";
import { runScenarios, type ScenarioResult } from "../src/scenarios.ts";
import { explain, run, shopConfigFor, withServerOn } from "./helpers.ts";

const PORT = 4207;
const base = `http://127.0.0.1:${PORT}`;
const shopConfig = shopConfigFor(PORT);
const withServer = <T>(server: Server, body: () => Promise<T>, port = PORT) =>
  withServerOn(port, server, body);
const barrier = { concurrent: { headers: { "X-Demo-Barrier": "8" } } };

const verdicts = (results: ScenarioResult[]) =>
  Object.fromEntries(results.map((r) => [r.id, r.verdict]));
const only = async (raw: object, id: ScenarioId) => (await run(raw, [id]))[0]!;

after(() => assert.equal(openSockets.size, 0, "no socket may stay open"));

// --- the planted bugs ----------------------------------------------------------------------

for (const mode of ["conflict", "wait"] as const) {
  test(`correct server (${mode}): all pass, and the server held all 8 duplicates at once`, () =>
    withServer(createShopServer(correct(mode)), async () => {
      const results = await run({ ...shopConfig, ...barrier });
      assert.ok(
        results.every((r) => r.verdict === "pass"),
        explain(results),
      );
      // The barrier opens only when 8 complete requests with one key are inside the server.
      const stats = await (await fetch(`${base}/stats`)).json();
      assert.deepEqual(stats, { barrierGroups: [8, 8, 8] });
    }));
}

test("barrier control: requests that do not overlap cannot pass it", () =>
  withServer(createShopServer(correct("wait")), async () => {
    const response = await fetch(`${base}/charges`, {
      method: "POST",
      headers: { "Idempotency-Key": "k", "X-Demo-Barrier": "2" },
      body: JSON.stringify({ account: "a", amount: 1 }),
    });
    assert.equal(response.status, 503);
  }));

const CAUGHT_BY: Record<string, ScenarioId[]> = {
  "no-keys": [...SCENARIOS],
  race: ["concurrent"],
  "silent-charge": ["sequential", "concurrent", "after-error", "disconnect"],
  "key-plus-body": ["different-body"],
  "body-ignored": ["different-body"],
  "error-burns-key": ["after-error"],
  "error-double-charge": ["after-error"],
  "lost-response": ["disconnect"],
  "missing-key": ["missing-key"],
};

test("every planted bug has an expected result", () => {
  assert.deepEqual(Object.keys(CAUGHT_BY).sort(), Object.keys(BUGS).sort());
});

for (const [bug, scenarios] of Object.entries(CAUGHT_BY)) {
  test(`buggy server (${bug}): caught by ${scenarios.join(", ")} and nothing else`, () =>
    withServer(createShopServer(BUGS[bug]!()), async () => {
      const results = await run({ ...shopConfig, ...barrier });
      const expected = Object.fromEntries(
        SCENARIOS.map((id) => [id, scenarios.includes(id) ? "violation" : "pass"]),
      );
      assert.deepEqual(verdicts(results), expected, explain(results));
    }));
}

test("the race is also caught without a barrier", () =>
  withServer(createShopServer(BUGS.race!()), async () => {
    const result = await only(shopConfig, "concurrent");
    assert.deepEqual(
      result.reasons.map((r) => r.code),
      ["different-result", "duplicate-effect"],
    );
  }));

// --- small servers for single behaviours ---------------------------------------------------

/** A server with a request log; `answer` decides on each POST, GET returns `state`. */
function scripted(
  answer: (
    n: number,
    request: { key: string; headers: NodeJS.Dict<string | string[]>; body: string },
  ) => {
    status: number;
    body?: unknown;
    headers?: Record<string, string>;
    effect?: boolean;
    delayMs?: number;
  },
) {
  const log: { headers: NodeJS.Dict<string | string[]>; body: string }[] = [];
  let count = 0;
  const listener: RequestListener = (req, res) => {
    void (async () => {
      if (req.method === "GET") return res.end(JSON.stringify({ count }));
      let body = "";
      for await (const chunk of req) body += String(chunk);
      log.push({ headers: req.headers, body });
      const key = String(req.headers["idempotency-key"] ?? "");
      const reply = answer(log.length, { key, headers: req.headers, body });
      if (reply.effect) count++;
      if (reply.delayMs) await new Promise((r) => setTimeout(r, reply.delayMs));
      res.writeHead(reply.status, reply.headers);
      return res.end(JSON.stringify(reply.body ?? {}));
    })();
  };
  return { server: createServer(listener), log };
}

const simple = {
  request: { url: `${base}/op`, body: { n: 1 } },
  probe: { url: `${base}/state` },
  settleMs: 200,
};
const firstTime = () => {
  const seen = new Set<string>();
  return (key: string) => !seen.has(key) && Boolean(seen.add(key));
};

test("redirects are reported and never followed, for the request and for the probe", async () => {
  let hits = 0;
  const other = createServer((_req, res) => {
    hits++;
    res.end("{}");
  });
  await withServer(
    other,
    async () => {
      const elsewhere = `http://127.0.0.1:${(other.address() as AddressInfo).port}/`;
      for (const status of [301, 302, 303, 307, 308]) {
        const redirecting = createServer((_req, res) => {
          res.writeHead(status, { location: elsewhere }).end();
        });
        await withServer(redirecting, async () => {
          const request = await only({ request: simple.request }, "sequential");
          assert.equal(request.verdict, "inconclusive");
          assert.match(
            request.reasons[0]!.message,
            new RegExp(`${status}.*Redirects are not followed`),
          );
          const probe = await only(simple, "sequential");
          assert.match(probe.reasons[0]!.message, new RegExp(`probe got ${status}`));
        });
      }
    },
    0,
  );
  assert.equal(hits, 0);
});

test("connections go to the address that was checked, whatever the name says later", async () => {
  const { server, log } = scripted(() => ({ status: 200 }));
  await withServer(server, async () => {
    const config = parseConfig({ request: { url: `http://no-such-name.invalid:${PORT}/op` } });
    const guard = createGuard([], () => Promise.resolve([{ address: "127.0.0.1", family: 4 }]));
    const [result] = await runScenarios(
      {
        config,
        request: await guard(config.request.url),
        probe: undefined,
        redact: createRedactor([]),
      },
      ["sequential"],
    );
    assert.equal(result!.verdict, "pass");
    assert.equal(log[0]!.headers.host, `no-such-name.invalid:${PORT}`);
  });
});

test("keys: quoted by default, raw or in the body on request, new for each operation", async () => {
  const keyed = async (key: object | undefined, id: ScenarioId = "sequential") => {
    const { server, log } = scripted(() => ({ status: 200 }));
    await withServer(server, () => run({ request: simple.request, ...(key && { key }) }, [id]));
    return log; // calibration, first, replay
  };
  const quoted = (await keyed(undefined)).map((r) => String(r.headers["idempotency-key"]));
  assert.match(quoted[1]!, /^"[0-9a-f-]{36}"$/);
  assert.equal(quoted[1], quoted[2]);
  assert.notEqual(quoted[0], quoted[1]);

  const raw = await keyed({ name: "X-Request-Id", format: "raw" });
  assert.match(String(raw[1]!.headers["x-request-id"]), /^[0-9a-f-]{36}$/);

  const inBody = await keyed({ in: "body", pointer: "/requestId" });
  assert.match(inBody[1]!.body, /^\{"n":1,"requestId":"[0-9a-f-]{36}"\}$/);
  assert.equal(inBody[1]!.body, inBody[2]!.body);
  assert.equal(
    (await keyed({ in: "body", pointer: "/requestId" }, "missing-key")).at(-1)!.body,
    '{"n":1}',
  );
});

test("compared answers: ignore rules, headers and the relaxed mode", async () => {
  const isNew = firstTime();
  const { server } = scripted((n, { key }) => ({
    status: 200,
    body: { id: 1, servedAt: n },
    headers: { location: `/op/${n}` },
    effect: isNew(key),
  }));
  await withServer(server, async () => {
    const strict = await only(simple, "sequential");
    assert.equal(strict.verdict, "violation");
    assert.deepEqual(
      strict.differences.map((d) => `${d.what} ${d.path}`),
      ["header location", "body /servedAt"],
    );
    const ignoring = { headers: [], ignoreBody: ["/servedAt"] };
    assert.equal((await only({ ...simple, compare: ignoring }, "sequential")).verdict, "pass");
    const relaxed = { ...simple, expect: { replay: "success" } };
    assert.equal((await only(relaxed, "sequential")).verdict, "pass");
    // Without a probe the relaxed mode has nothing left to judge by.
    const blind = { request: simple.request, expect: { replay: "success" } };
    assert.equal((await only(blind, "sequential")).verdict, "inconclusive");
  });
});

test("expectations can demand one of the allowed behaviours", async () => {
  await withServer(createShopServer(correct("conflict")), async () => {
    const expecting = (expect: object) => ({ ...shopConfig, expect });
    const code = async (expect: object, id: ScenarioId) =>
      (await only(expecting(expect), id)).reasons.map((r) => r.code);
    assert.deepEqual(await code({ concurrent: "replay" }, "concurrent"), ["replay-expected"]);
    assert.deepEqual(await code({ concurrent: "conflict" }, "concurrent"), []);
    assert.deepEqual(await code({ differentBody: "replay" }, "different-body"), [
      "different-body-rejected",
    ]);
    assert.deepEqual(await code({ afterError: "replay" }, "after-error"), ["error-not-replayed"]);
    assert.deepEqual(await code({ missingKey: "accept" }, "missing-key"), ["missing-key-rejected"]);
  });
  await withServer(createShopServer(correct("wait")), async () => {
    const result = await only({ ...shopConfig, expect: { concurrent: "conflict" } }, "concurrent");
    assert.deepEqual(
      result.reasons.map((r) => r.code),
      ["conflict-expected"],
    );
  });
});

// --- runs that must not be called violations -----------------------------------------------

async function inconclusive(server: Server, raw: object, id: ScenarioId, message: RegExp) {
  await withServer(server, async () => {
    const result = await only(raw, id);
    assert.equal(result.verdict, "inconclusive", explain([result]));
    assert.match(result.reasons[0]!.message, message);
  });
}

test("inconclusive: the ordinary request does not work", () =>
  inconclusive(
    scripted(() => ({ status: 401 })).server,
    simple,
    "sequential",
    /got 401 instead of a 2xx/,
  ));

test("inconclusive: nothing listens", async () => {
  const result = await only({ request: simple.request }, "sequential");
  assert.equal(result.verdict, "inconclusive");
  assert.match(result.reasons[0]!.message, /could not connect/);
});

test("inconclusive: the server is overloaded during the replay or the burst", async () => {
  const limited = () => {
    const isNew = firstTime();
    return scripted((_n, { key }) => (isNew(key) ? { status: 201, effect: true } : { status: 429 }))
      .server;
  };
  await inconclusive(limited(), simple, "sequential", /429, which says nothing/);
  await inconclusive(limited(), simple, "concurrent", /429, which says nothing/);
});

test("a duplicate effect is a violation even when other duplicates fail", () =>
  withServer(
    scripted((n) => (n <= 2 || n % 2 ? { status: 201, effect: true } : { status: 500 })).server,
    async () => {
      const result = await only(simple, "concurrent");
      assert.equal(result.verdict, "violation");
      assert.ok(result.reasons.some((r) => r.code === "duplicate-effect"));
    },
  ));

test("inconclusive: the probe does not see the operation", () =>
  inconclusive(
    scripted(() => ({ status: 200 })).server,
    simple,
    "sequential",
    /did not change the probed state/,
  ));

test("a numeric timestamp in the state is not mistaken for a second effect", () => {
  const isNew = firstTime();
  const state = { count: 0, lastChangeAt: 1000 };
  let step = 1;
  const server = createServer((req, res) => {
    req.resume();
    if (req.method === "POST" && isNew(String(req.headers["idempotency-key"]))) {
      state.count++;
      state.lastChangeAt += step *= 3; // each gap is longer than the one before
    }
    req.on("end", () => res.end(JSON.stringify(req.method === "GET" ? state : {})));
  });
  return withServer(server, async () => {
    const results = await run(simple, ["sequential", "concurrent", "disconnect"]);
    assert.ok(
      results.every((r) => r.verdict === "pass"),
      explain(results),
    );
    const uncountable = { ...simple, probe: { ...simple.probe, select: ["/lastChangeAt"] } };
    const [sequential, concurrent] = await run(uncountable, ["sequential", "concurrent"]);
    assert.equal(sequential!.verdict, "pass");
    assert.match(concurrent!.reasons[0]!.message, /operations cannot be counted/);
  });
});

test("inconclusive: the state changes by itself", () => {
  let reads = 0;
  const server = createServer((req, res) => {
    req.resume();
    res.end(JSON.stringify({ reads: req.method === "GET" ? ++reads : 0 }));
  });
  return inconclusive(server, simple, "sequential", /changes while twicefold sends nothing/);
});

test("inconclusive: the effect of an operation arrives late", () => {
  // Both calibrations show at once, the third operation only after its own response.
  const isNew = firstTime();
  let count = 0;
  let posts = 0;
  const server = createServer((req, res) => {
    req.resume();
    if (req.method === "GET") return res.end(JSON.stringify({ count }));
    if (isNew(String(req.headers["idempotency-key"]))) {
      if (++posts <= 2) count++;
      else setTimeout(() => count++, 60);
    }
    return res.end("{}");
  });
  return inconclusive(server, simple, "sequential", /may arrive late/);
});

test("inconclusive: after a timeout, later scenarios are not judged", () => {
  const { server } = scripted((n) => ({ status: 200, effect: true, delayMs: n === 4 ? 400 : 0 }));
  return withServer(server, async () => {
    const results = await run({ ...simple, timeoutMs: 100 }, ["sequential", "missing-key"]);
    assert.deepEqual(verdicts(results), { sequential: "violation", "missing-key": "inconclusive" });
    assert.match(results[1]!.reasons[0]!.message, /may still be running/);
  });
});

test("inconclusive: the server answers before the duplicates are complete", () => {
  const server = createServer((_req, res) => res.end("{}"));
  return inconclusive(server, { request: simple.request }, "concurrent", /never overlapped/);
});

test("a server that locks the key on the request headers still counts as overlapping", () => {
  const entries = new Map<string, boolean>();
  const server = createServer((req, res) => {
    const key = String(req.headers["idempotency-key"]);
    if (entries.has(key)) {
      req.resume();
      return res.writeHead(entries.get(key) ? 200 : 409).end("{}");
    }
    entries.set(key, false);
    return req.resume().on("end", () => {
      entries.set(key, true);
      res.end("{}");
    });
  });
  return withServer(server, async () => {
    const result = await only({ request: simple.request }, "concurrent");
    assert.equal(result.verdict, "pass", explain([result]));
    assert.match(result.notes[0]!, /3 of 3 rounds/);
  });
});

test("inconclusive: the alternate body is invalid by itself", () =>
  withServer(createShopServer(correct("wait")), async () => {
    const result = await only({ ...shopConfig, alternateBody: { amount: -1 } }, "different-body");
    assert.equal(result.verdict, "inconclusive");
    assert.match(result.reasons[0]!.message, /even with its own key/);
  }));

test("inconclusive: the failing request does not fail", () =>
  withServer(createShopServer(correct("wait")), async () => {
    const result = await only(
      { ...shopConfig, failingRequest: { headers: { "x-a": "b" } } },
      "after-error",
    );
    assert.match(result.reasons[0]!.message, /got 201, not an error/);
  }));

test("inconclusive: a server that cancels abandoned work gives no duplicate to test", () => {
  const cancelling: Handler = async (request, shop) => {
    let gone = false;
    request.onDelivery((delivered) => (gone = !delivered));
    await shop.work();
    return gone ? { status: 499, body: {} } : shop.charge(request.order, false);
  };
  return inconclusive(
    createShopServer(cancelling),
    shopConfig,
    "disconnect",
    /may have cancelled it/,
  );
});

test("inconclusive: a missing key is accepted and nobody said whether that is allowed", () =>
  withServer(createShopServer(BUGS["missing-key"]!()), async () => {
    const result = await only({ ...shopConfig, expect: {} }, "missing-key");
    assert.equal(result.verdict, "inconclusive");
    assert.equal(
      (await only({ ...shopConfig, expect: { missingKey: "accept" } }, "missing-key")).verdict,
      "pass",
    );
  }));

test("a stored error that is replayed passes", () => {
  const { server } = scripted((_n, { headers }) =>
    headers["x-fail"] ? { status: 500 } : { status: 200, effect: true },
  );
  return withServer(server, async () => {
    const failing = { ...simple, failingRequest: { headers: { "X-Fail": "1" } } };
    assert.equal((await only(failing, "after-error")).verdict, "pass");
    const retry = await only({ ...failing, expect: { afterError: "retry" } }, "after-error");
    assert.deepEqual(
      retry.reasons.map((r) => r.code),
      ["error-replayed"],
    );
  });
});

test("scenarios without their setting are skipped", async () => {
  const { server } = scripted(() => ({ status: 200 }));
  await withServer(server, async () => {
    assert.deepEqual(
      verdicts(await run({ request: simple.request, expect: { missingKey: "accept" } })),
      {
        sequential: "pass",
        concurrent: "pass",
        "different-body": "skipped",
        "after-error": "skipped",
        disconnect: "skipped",
        "missing-key": "pass",
      },
    );
  });
});

test("probe.select and probe.ignore narrow the state; oversized answers are refused", async () => {
  const isNew = firstTime();
  let count = 0;
  let reads = 0;
  let padding = "";
  const server = createServer((req, res) => {
    req.resume();
    if (req.method === "POST" && isNew(String(req.headers["idempotency-key"]))) count++;
    res.end(
      JSON.stringify(req.method === "GET" ? { data: { count, reads: ++reads }, padding } : {}),
    );
  });
  await withServer(server, async () => {
    const probing = (probe: object): object => ({
      ...simple,
      probe: { ...simple.probe, ...probe },
    });
    assert.equal((await only(probing({ select: ["/data/count"] }), "sequential")).verdict, "pass");
    assert.equal((await only(probing({ ignore: ["/data/reads"] }), "sequential")).verdict, "pass");
    const absent = await only(probing({ select: ["/nope"] }), "sequential");
    assert.match(absent.reasons[0]!.message, /no value at \/nope/);
    padding = "x".repeat(1024 * 1024);
    assert.match(
      (await only(simple, "sequential")).reasons[0]!.message,
      /larger than 1048576 bytes/,
    );
  });
});

test("a body-less request also overlaps", () =>
  withServer(scripted(() => ({ status: 204 })).server, async () => {
    const request = { url: `${base}/op/1`, method: "DELETE" } satisfies Record<string, Json>;
    assert.equal((await only({ request }, "concurrent")).verdict, "pass");
  }));
