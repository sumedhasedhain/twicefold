# twicefold

twicefold sends the same HTTP request twice, at once and out of order, and reports whether your API did the work twice.

It is for teams that build payment, order or webhook endpoints with an idempotency key and have never tested that key under concurrency. A replay sent a second later usually works. Two copies that arrive together often do not, because both look the key up before either has stored it.

```text
$ node examples/buggy-server.ts --bug race &
$ node dist/cli.js examples/shop.config.json
PASS          Sequential replay
VIOLATION     Concurrent duplicates
              round 1: 8 duplicates: 8 × 201
              later replay: 201
              duplicate-effect: 8 concurrent duplicates and one later replay changed state more than one operation does.
                state /total: 1500 -> 5500
PASS          Same key, different body
...
VIOLATION: 5 passed, 1 violated, 0 inconclusive, 0 skipped
```

This is shortened. The [complete recorded output](docs/evidence/bug-race.txt) is in `docs/evidence/`, with one file for each planted bug and one for the [correct server](docs/evidence/correct.txt).

## Quick start

You need Node.js 24 or later. twicefold has no runtime dependencies. It is not on npm yet, so build it from a clone:

```sh
git clone https://github.com/sumedhasedhain/twicefold.git
cd twicefold
npm ci
npm run build
```

Start a demo server in one terminal:

```sh
node examples/buggy-server.ts --bug race
```

Test it from another:

```sh
node dist/cli.js examples/shop.config.json
```

Then stop the server, start `node examples/correct-server.ts` and test again: all six scenarios pass.

## Test your own API

Describe one request that succeeds, and a URL that shows the resulting state:

```json
{
  "request": {
    "url": "http://127.0.0.1:3000/orders",
    "headers": { "Authorization": "Bearer ${API_TOKEN}" },
    "body": { "reference": "test-{{uuid}}", "amount": 500 }
  },
  "alternateBody": { "reference": "test-{{uuid}}", "amount": 700 },
  "probe": { "url": "http://127.0.0.1:3000/orders" },
  "expect": { "missingKey": "reject" }
}
```

`{{uuid}}` is new for each operation and the same in all its duplicates. `${API_TOKEN}` is read from the environment and hidden in all output. twicefold adds the `Idempotency-Key` header itself. Every setting is described in [docs/configuration.md](docs/configuration.md).

The **probe** matters most. An API can return the stored answer and still charge again; only the state shows that. Without a probe, a pass is marked "responses only".

## Scenarios

| Scenario         | What is sent                                                        | Violation when                                                                                      |
| ---------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `sequential`     | A request, then the same again                                      | State changes again, or the answer differs or is an error                                           |
| `concurrent`     | 8 duplicates released together, 3 rounds, then one replay per round | More than one effect, different results, or a key that stays locked                                 |
| `different-body` | A used key with another body, then the original again               | The second body has an effect or gets a different successful answer, or the original result is lost |
| `after-error`    | A request that fails, then the same again                           | The attempts together do more than one operation, or the key stays locked after the error           |
| `disconnect`     | A request whose client leaves without an answer, then a retry       | The retry has an effect again, or does not get a result                                             |
| `missing-key`    | A request without a key                                             | It is accepted although you declared the key as required                                            |

`different-body`, `after-error` and `disconnect` need a setting (`alternateBody`, `failingRequest`, `probe`) and are skipped without it.

The expectations follow [draft-ietf-httpapi-idempotency-key-header-09](https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header-09), a work in progress of 21 November 2026. Where the draft leaves a choice, twicefold accepts each option unless you demand one with `expect`. [docs/rules.md](docs/rules.md) lists each rule with its source, and where twicefold is stricter than the draft.

## Verdicts

| Verdict        | Meaning                                                                                              | Exit code |
| -------------- | ---------------------------------------------------------------------------------------------------- | --------- |
| `pass`         | The scenario ran as intended and nothing contradicted idempotency                                    | 0         |
| `violation`    | An observed effect or answer contradicts it; the differences are listed                              | 1         |
| `inconclusive` | The run could not tell: timeouts, 429, 5xx, a probe that sees nothing, no overlap, an internal error | 2         |
| `skipped`      | A setting is missing                                                                                 | –         |

A usage or configuration error exits with 3. A violation in any scenario outweighs an inconclusive one.

## Options

```text
--scenario <ids>     Run only these, separated by commas
--concurrency <n>    Duplicates per round, 2 to 32
--allow-host <host>  Permit a host that is not loopback. Repeat for more hosts
--json <file>        Write the report as JSON; "-" writes to standard output
--junit <file>       Write the report as JUnit XML; "-" as above
```

In JUnit, a violation is a failure and an inconclusive scenario is an error.

## Safety

- twicefold really sends state-changing requests. Use it on a test system that you are authorised to test.
- It refuses every host that does not resolve to loopback, unless you name the host with `--allow-host`. A config file cannot allow a host.
- Each host is resolved once and connections go to that checked address. Redirects are never followed and proxy variables are ignored.
- It is not a load generator: at most 32 duplicates and 20 rounds.
- Authorization headers, cookies, values read from the environment and fields with names such as `token` are replaced by `[redacted]`, also where the server echoes them. A copy that the server encodes, for example as Base64, is not recognised.

## How it works

For the concurrent scenario twicefold opens all connections and sends each request except the last byte of its body. It then writes the last bytes in one go, before it can read any answer. No server that waits for the body can finish one duplicate before the others are on their way.

It first runs two ordinary operations to learn what one operation does to the state, for example one more row and 500 more in total. A burst with a larger effect than that is a violation. Quantities that change by varying amounts, such as the time of the last change, are left out of this count. A clock that runs by itself makes the run inconclusive until you leave it out with `probe.ignore`. See [docs/architecture.md](docs/architecture.md).

## Limits

- "In flight together" is measured at the client. A fast or single-threaded server may still process the duplicates one after another, so a pass does not prove that no race exists. To force the overlap, add a delay or a barrier to a test build of your server and switch it on with `concurrent.headers`, as the demo servers do.
- Other traffic during a run can look like a second effect. twicefold checks that the state is quiet, but it cannot notice every coincidence.
- A counter that skips numbers, such as a database sequence shown as a top-level "last id", can look like a second effect. Leave it out with `probe.ignore`.
- A second effect that arrives after the last look at the state is missed, for example a background job that charges again 150 ms after the replay. Raise `probe.delayMs` if your system works in the background.
- A clock in the state that moves less than once a second, such as one that shows minutes, can tick at the wrong moment and look like an effect. Leave it out with `probe.ignore`.
- Effects that the probe does not show, such as e-mails or calls to other services, are invisible.
- Key expiry, key scope between users, and retries across restarts are not tested.
- HTTP/1.1 only, and request bodies are JSON.

## Alternatives

Compared by their own documentation in December 2026:

- [idempotency-tester](https://github.com/hhw12409/idempotency-tester) is the closest. It sends the same HTTP request many times with one key, in parallel or spread out, and compares the row count in the database with the number you expect. It also covers Kafka, SQS and RabbitMQ and has a GitHub Action, which twicefold does not. Choose it for message consumers, or if a test can query your database. Its README describes only repeated identical payloads, judged by that count. twicefold needs no database access, only a URL that shows the state, and it adds a used key with another body, reuse after an error, a client that disconnects, a missing key, and a comparison of the answers.
- [webhook-tester](https://github.com/OmxKamesh/webhook-tester) (Webhook Chaos Lab) sends duplicate, concurrent and reordered events and a retry after a timeout, and checks a readback URL. Reordered events are something twicefold does not test. It sends its own fixed event format, so you write an adapter for it, and its README says that it has no authentication or custom headers. twicefold sends your real request.
- [snitch](https://github.com/ccwukong/snitch) has an idempotency check that compares the responses to repeated identical requests. Its page describes no look at the state.
- [HookChaos](https://dev.to/umutkeskin1001/hookchaos-webhook-stress-tester-cliopen-sourced-project-21ne) replays webhook failures, including duplicates and wrong order. Its announcement does not say how a result is judged, and its repository was not reachable when checked.
- [Schemathesis](https://schemathesis.readthedocs.io/en/stable/reference/checks/) generates tests from an API schema. None of its built-in checks covers duplicates or idempotency keys. Use it for schema conformance.
- [k6](https://grafana.com/docs/k6/latest/javascript-api/k6-http/batch/) can send requests in parallel with `http.batch`, and [Clobbr](https://github.com/parsecph/clobbr) measures parallel requests. Use them for load and timing.

## Development

`npm run check` runs types, lint, build and tests in about a minute. See [CONTRIBUTING.md](CONTRIBUTING.md), [ROADMAP.md](ROADMAP.md) and [docs/production-readiness.md](docs/production-readiness.md).

MIT licence.
