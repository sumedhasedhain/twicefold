# Architecture

| File               | Task                                                                 |
| ------------------ | -------------------------------------------------------------------- |
| `src/cli.ts`       | Arguments, order of the steps, exit codes                            |
| `src/config.ts`    | Reads and checks the config; collects the secrets it contains        |
| `src/guard.ts`     | Decides which hosts may be contacted and fixes their addresses       |
| `src/http.ts`      | One request on one connection, in two steps: prepare and release     |
| `src/scenarios.ts` | The six scenarios and their verdicts                                 |
| `src/json.ts`      | JSON Pointer, differences, and the effect of an operation as numbers |
| `src/redact.ts`    | Hides secrets and escapes control characters                         |
| `src/report.ts`    | Text, JSON and JUnit                                                 |

## Making duplicates overlap

`prepare()` opens a connection, sends the headers and all but the last byte of the body, and waits until the operating system has taken them. After 20 ms, which lets the server take in all the requests, a synchronous loop calls `release()` on each. JavaScript cannot process an incoming response during that loop, so every duplicate is complete before any answer to them is seen. `TCP_NODELAY` stops the system from holding back the last byte. A request without a body has nothing to hold back; there the connections are opened first and the whole requests are written in the loop.

If a server answers before it has the last byte, the duplicates did not overlap, and the round does not count. The exception is a conflict status, by which the server itself says that another request is outstanding. A scenario in which no round overlapped is inconclusive.

The client cannot see inside the server. That the technique works is shown with the demo servers: with the header `X-Demo-Barrier: 8`, the server lets requests through only once 8 complete requests with the same key are inside at the same moment. The tests require three full groups for three rounds, and check that a lone request does not get through.

## From observations to a verdict

1. **Calibration.** Two ordinary operations with new keys, and 1.1 seconds between them in which nothing is sent, long enough to notice a clock that shows seconds. If they fail, if the probe does not show them, or if the state changes while nothing is sent, every scenario is inconclusive. The change that both have in common is the effect of one operation.
2. **Scenario.** Follow-up requests to a completed operation must leave the state exactly as it was. A burst must have the effect of one operation, and so must a failed attempt together with its retry. A failed attempt may leave a record, so there a violation needs more evidence; see the heuristics in [rules.md](rules.md).
3. **Verdict.** A proven violation stands even if a later step fails. Everything that prevents a conclusion raises `Inconclusive`, which can never become a violation. An internal error ends the tool with exit code 2, never 1.

Numbers that JavaScript cannot hold exactly, such as 64-bit ids, are compared as text. Answers nested more than 500 levels deep are inconclusive.

A request that ends without an answer may still be running. Later scenarios could blame its late effect on the wrong request, so they are inconclusive.

In `disconnect`, the retry is sent only when the probe shows the complete effect of the abandoned request. Before that, the retry might be the first request the server really sees.

## Which hosts can be contacted

`guard.ts` resolves each host name once, checks every address, and returns the addresses. `http.ts` opens sockets to those addresses only; the name is used for the `Host` header and for TLS. So a later DNS answer has no effect. Names must resolve to loopback only, or be listed with `--allow-host`; even then a name that resolves to a link-local address, which includes cloud metadata services, is refused, also in its NAT64 (`64:ff9b::/96`) and 6to4 forms. An address given literally to `--allow-host` is taken at your word, link-local or not. Node's HTTP client does not follow redirects, and because the socket is supplied, it uses no agent and no proxy.
