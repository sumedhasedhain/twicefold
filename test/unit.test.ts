import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "../src/config.ts";
import { UsageError } from "../src/errors.ts";
import { createGuard, isLoopback, parseAllowedHost } from "../src/guard.ts";
import { compareEffects, diff, effect, getPointer, without, type Json } from "../src/json.ts";
import { createRedactor, secretsIn } from "../src/redact.ts";
import { createReport, exitCode, toJunit, toText } from "../src/report.ts";
import type { ScenarioResult } from "../src/scenarios.ts";

const url = "http://127.0.0.1:4207/charges";
const minimal = { request: { url } };

test("JSON Pointer: the RFC 6901 section 5 examples", () => {
  const doc: Json = {
    foo: ["bar", "baz"],
    "": 0,
    "a/b": 1,
    "c%d": 2,
    "e^f": 3,
    "g|h": 4,
    "i\\j": 5,
    'k"l': 6,
    " ": 7,
    "m~n": 8,
  };
  const expected: [string, Json][] = [
    ["", doc],
    ["/foo", ["bar", "baz"]],
    ["/foo/0", "bar"],
    ["/", 0],
    ["/a~1b", 1],
    ["/c%d", 2],
    ["/e^f", 3],
    ["/g|h", 4],
    ["/i\\j", 5],
    ['/k"l', 6],
    ["/ ", 7],
    ["/m~0n", 8],
  ];
  for (const [pointer, value] of expected) assert.deepEqual(getPointer(doc, pointer), value);
  assert.equal(getPointer(doc, "/foo/01"), undefined);
  assert.equal(getPointer(doc, "/toString"), undefined);
  assert.throws(() => getPointer(doc, "foo"));
  assert.throws(() => getPointer(doc, "/a~2"));
});

test("without removes keys and wildcards but keeps array positions", () => {
  const doc: Json = {
    at: 1,
    items: [
      { id: 1, at: 2 },
      { id: 2, at: 3 },
    ],
  };
  assert.deepEqual(without(doc, ["/at", "/items/*/at", "/none/x"]), {
    items: [{ id: 1 }, { id: 2 }],
  });
  assert.deepEqual(without([1, 2, 3], ["/1"]), [1, null, 3]);
  assert.equal((doc as { at: number }).at, 1, "the input is not modified");
});

test("diff ignores key order and reports absent values", () => {
  assert.deepEqual(diff({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 }), []);
  assert.deepEqual(diff({ a: 1 }, { a: "1", "x/y": null }), [
    { path: "/a", first: 1, second: "1" },
    { path: "/x~1y", first: undefined, second: null },
  ]);
});

test("effects count operations", () => {
  const state = (n: number, total: number) => ({ rows: Array<Json>(n).fill({ id: n }), total });
  const one = effect(state(1, 10.1), state(2, 10.3));
  assert.equal(one.get("/rows/#length"), 1);
  assert.equal(compareEffects(one, effect(state(5, 0.1), state(6, 0.3))), "same", "float noise");
  assert.equal(compareEffects(one, effect(state(1, 0), state(3, 0.4))), "more");
  assert.equal(compareEffects(one, effect(state(1, 0), state(1, 0))), "different");
  // A balance that goes down, and objects used as maps.
  const debit = effect({ balance: 100, byId: {} }, { balance: 90, byId: { a: 1 } });
  assert.equal(debit.get("/byId/#size"), 1);
  assert.equal(
    compareEffects(debit, effect({ balance: 90, byId: {} }, { balance: 70, byId: { b: 1 } })),
    "more",
  );
  assert.equal(
    compareEffects(debit, effect({ balance: 90, byId: {} }, { balance: 95, byId: { b: 1 } })),
    "different",
  );
});

test("guard: only loopback without --allow-host", async () => {
  const none = createGuard([], () => Promise.reject(new Error("must not resolve an IP address")));
  // URL parsing turns every spelling of 127.0.0.1 into the same host.
  for (const host of [
    "127.0.0.1",
    "127.9.9.9",
    "[::1]",
    "2130706433",
    "0x7f.1",
    "[::ffff:127.0.0.1]",
  ]) {
    await none(new URL(`http://${host}/`));
  }
  for (const host of [
    "10.0.0.1",
    "0.0.0.0",
    "169.254.169.254",
    "[::]",
    "[::ffff:10.0.0.1]",
    "8.8.8.8",
    "[fe80::1]",
  ]) {
    await assert.rejects(none(new URL(`http://${host}/`)), /not a loopback address/, host);
  }
});

test("guard: names are judged by every address they resolve to", async () => {
  const answers: Record<string, string[]> = {
    "local.test": ["127.0.0.1", "::1"],
    "mixed.test": ["127.0.0.1", "10.0.0.1"],
    "localhost.evil.test": ["203.0.113.5"],
    "metadata.test": ["169.254.169.254"],
    "mapped.test": ["::ffff:169.254.169.254"],
    "nat64.test": ["64:ff9b::a9fe:a9fe"],
    "6to4.test": ["2002:a9fe:a9fe::1"],
    "nat64-ok.test": ["64:ff9b::c000:201"],
    "empty.test": [],
  };
  const lookup = (host: string) =>
    Promise.resolve(
      answers[host]!.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
    );
  const guard = createGuard([], lookup);
  assert.equal((await guard(new URL("http://local.test/"))).addresses.length, 2);
  for (const host of ["mixed.test", "localhost.evil.test"]) {
    await assert.rejects(guard(new URL(`http://${host}/`)), UsageError, host);
  }
  await assert.rejects(guard(new URL("http://empty.test/")), /no addresses/);

  const allowing = createGuard(
    ["MIXED.test.", "metadata.test", "mapped.test", "nat64.test", "6to4.test", "nat64-ok.test"],
    lookup,
  );
  assert.equal((await allowing(new URL("http://mixed.test./"))).host, "mixed.test");
  // A name that was allowed may still not lead to a cloud metadata service.
  await allowing(new URL("http://nat64-ok.test/"));
  for (const host of ["metadata.test", "mapped.test", "nat64.test", "6to4.test"]) {
    await assert.rejects(allowing(new URL(`http://${host}/`)), /link-local/, host);
  }
  // Allowing one name allows neither its subdomains nor its siblings.
  await assert.rejects(allowing(new URL("http://localhost.evil.test/")), /--allow-host/);
});

test("guard: a host is resolved once, so a changed DNS answer has no effect", async () => {
  let calls = 0;
  const guard = createGuard([], () => {
    calls++;
    return Promise.resolve([{ address: calls === 1 ? "127.0.0.1" : "10.0.0.1", family: 4 }]);
  });
  const [a, b] = await Promise.all([
    guard(new URL("http://rebind.test/a")),
    guard(new URL("http://rebind.test:81/b")),
  ]);
  assert.equal(calls, 1);
  assert.deepEqual(
    [a.addresses, b.addresses].flat().map((x) => x.address),
    ["127.0.0.1", "127.0.0.1"],
  );
});

test("--allow-host takes one plain host", () => {
  assert.equal(parseAllowedHost("Staging.Example.test"), "staging.example.test");
  assert.equal(parseAllowedHost("::1"), "::1");
  assert.equal(parseAllowedHost("[2001:DB8::1]"), "2001:db8::1");
  for (const bad of [
    "",
    "*",
    "*.example.test",
    "http://a.test",
    "a.test:80",
    "a.test/x",
    "u@a.test",
    "a b",
  ]) {
    assert.throws(() => parseAllowedHost(bad), UsageError, bad);
  }
  assert.ok(isLoopback({ address: "::1", family: 6 }));
});

test("config: defaults", () => {
  const c = parseConfig(minimal);
  assert.equal(c.request.method, "POST");
  assert.deepEqual(c.key, { in: "header", name: "Idempotency-Key", format: "quoted" });
  assert.deepEqual(c.concurrent, { requests: 8, rounds: 3, headers: {} });
  assert.deepEqual(c.expect.conflictStatus, [409]);
});

test("config: mistakes are named", () => {
  const cases: [unknown, RegExp][] = [
    [[], /config must be a JSON object/],
    [{}, /config\.request is required/],
    [{ request: { url: "/x" } }, /absolute http or https URL/],
    [{ request: { url: "ftp://127.0.0.1/" } }, /absolute http or https URL/],
    [{ request: { url: "http://u:p@127.0.0.1/" } }, /user name or password/],
    [{ request: { url, method: "GET" } }, /config\.request\.method must be one of/],
    [{ request: { url, headers: { Host: "x" } } }, /"Host" is set by twicefold/],
    [{ request: { url, headers: { "a b": "x" } } }, /not a valid header name/],
    [{ request: { url, headers: { "idempotency-key": "x" } } }, /generates a new key/],
    [{ ...minimal, tiemoutMs: 1 }, /config\.tiemoutMs is not a known setting/],
    [{ ...minimal, concurrent: { requests: 33 } }, /from 2 to 32/],
    [{ ...minimal, concurrent: { rounds: 21 } }, /from 1 to 20/],
    [{ ...minimal, compare: { ignoreBody: ["id"] } }, /JSON Pointer/],
    [{ ...minimal, expect: { conflictStatus: [200] } }, /4xx/],
    [{ ...minimal, expect: { replay: "maybe" } }, /one of identical, success/],
    [{ ...minimal, key: { in: "body" } }, /key\.pointer is required/],
    [{ ...minimal, key: { in: "body", pointer: "/k" } }, /no object at/],
    [{ request: { url, body: { a: 1 } }, alternateBody: { a: 1 } }, /must differ/],
    [{ ...minimal, failingRequest: {} }, /needs a body or headers/],
  ];
  for (const [raw, message] of cases) {
    assert.throws(
      () => parseConfig(raw),
      (e) => e instanceof UsageError && message.test(e.message),
      String(message),
    );
  }
});

test("config: environment values are read, counted as secret and never quoted in errors", () => {
  const headers = { Authorization: "Bearer ${TOKEN}", "X-Env": "${PLAIN}" };
  const c = parseConfig({ request: { url, headers } }, { TOKEN: "tok-12345", PLAIN: "plain-678" });
  assert.equal(c.request.headers.Authorization, "Bearer tok-12345");
  assert.ok(c.secrets.includes("tok-12345") && c.secrets.includes("plain-678"));
  assert.throws(() => parseConfig({ request: { url, headers } }, {}), /environment variable TOKEN/);
  assert.throws(
    () => parseConfig({ request: { url, headers } }, { TOKEN: "se\ncret", PLAIN: "x" }),
    (e: Error) => !e.message.includes("cret"),
  );
});

test("redaction: by name, by value, nested, and control characters", () => {
  const redact = createRedactor([
    ...secretsIn("Bearer s3cr3t-value"),
    ...secretsIn("sid=abc123; theme=dark"),
  ]);
  assert.deepEqual(
    redact({
      Authorization: "x",
      "Set-Cookie": ["a=b"],
      nested: [{ access_token: 5, echo: "got s3cr3t-value!" }],
      "s3cr3t-value": "cookie was abc123",
      plain: 1,
    }),
    {
      Authorization: "[redacted]",
      "Set-Cookie": "[redacted]",
      nested: [{ access_token: "[redacted]", echo: "got [redacted]!" }],
      "[redacted]": "cookie was [redacted]",
      plain: 1,
    },
  );
  assert.equal(redact("\u001b[31mred\u009b\u202e\n"), "\\u001b[31mred\\u009b\\u202e\\u000a");
});

const scenario = (over: Partial<ScenarioResult>): ScenarioResult => ({
  id: "sequential",
  title: "Sequential replay",
  verdict: "pass",
  evidence: "responses",
  reasons: [],
  notes: [],
  exchanges: [],
  differences: [],
  durationMs: 1500,
  ...over,
});

test("report: verdict and exit code", () => {
  const of = (...v: ScenarioResult["verdict"][]) =>
    exitCode(
      createReport(
        "0",
        "n",
        "t",
        v.map((verdict) => scenario({ verdict })),
      ),
    );
  assert.equal(of("pass", "skipped"), 0);
  assert.equal(of("pass", "inconclusive", "violation"), 1);
  assert.equal(of("pass", "inconclusive"), 2);
  assert.equal(of("skipped"), 2, "nothing tested is not a pass");
});

test("report: text says when only responses were compared", () => {
  assert.match(
    toText(createReport("0", "n", "t", [scenario({})])),
    /\(responses only\)[^]*Without a probe/,
  );
});

test("report: JUnit escapes text and maps the verdicts", () => {
  const out = toJunit(
    createReport("0", `a"<&`, "t", [
      scenario({}),
      scenario({
        verdict: "violation",
        reasons: [{ code: "c", message: "<b> & \u0000\ud800" }],
        differences: [{ what: "body", path: "/x", first: '"]]>"', second: "2" }],
      }),
      scenario({ verdict: "inconclusive", reasons: [{ code: "inconclusive", message: "m" }] }),
      scenario({ verdict: "skipped", reasons: [{ code: "not-configured", message: "m" }] }),
    ]),
  );
  assert.match(out, /tests="4" failures="1" errors="1" skipped="1" time="6\.000"/);
  assert.match(out, /name="a&quot;&lt;&amp;"/);
  assert.match(out, /message="&lt;b&gt; &amp; \uFFFD\uFFFD"/);
  assert.match(out, /body \/x: &quot;\]\]&gt;&quot; -&gt; 2<\/failure>/);
  assert.match(out, /<error type="inconclusive" message="m">/);
  assert.match(out, /<skipped message="m"\/>/);
});
