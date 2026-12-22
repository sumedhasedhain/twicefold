# Rules and sources

The main source is [draft-ietf-httpapi-idempotency-key-header-09](https://www.ietf.org/archive/id/draft-ietf-httpapi-idempotency-key-header-09.txt) of 21 November 2026, read on 22 December 2026. It is an active working group Internet-Draft, not an RFC. It expires on 25 May 2027 and may change. What it asks of servers in the sections used here is SHOULD or MAY, so a violation reported by twicefold is a contradiction to idempotency or to your `expect` settings, not automatically to the draft. The MUST rules in the table concern the client. One of them, that a key "MUST NOT be reused with another request with a different request payload" (section 2.2), is broken by the `different-body` scenario on purpose, to see how the server handles such a client.

| Rule in twicefold                                                      | Source                                                                                                 |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| The key is sent as a quoted string, and is a UUID                      | Section 2.1: the value MUST be a String of RFC 9651. Section 2.2: a UUID is recommended                |
| A replay after completion must return the result                       | Section 2.6: a response "consistent with the request being completed"                                  |
| A duplicate during processing may get 409                              | Sections 2.6 and 2.7                                                                                   |
| ... or may wait and get the original result                            | Not in the draft, which recommends 409. Accepted because it is idempotent; use `expect.concurrent`     |
| A used key with another body gets 422                                  | Sections 2.4 and 2.7, for servers that use a fingerprint                                               |
| ... or gets the original result                                        | Section 2.4: a server without a fingerprint "handles such a request as a duplicate"                    |
| A missing key gets 400                                                 | Section 2.7, only for operations that require the key. Therefore undeclared acceptance is inconclusive |
| After an error, either the error is replayed or the request runs again | The draft leaves other errors to the server's documentation (section 2.7)                              |

Both kinds of error handling exist in practice: [Stripe's documentation](https://docs.stripe.com/api/idempotent_requests) says that API v1 returns the saved response "including 500 errors", while API v2 retries failed work.

## Where twicefold is stricter than the draft

- By default a replay must be identical in status, selected headers and body. The draft asks only for a consistent response. Set `expect.replay` to `success` to compare only the state.
- A key that still gets a conflict after the first attempt has ended with an error, for `settleMs`, is a violation (`key-stuck`). The draft allows 409 only while the original request is being processed.

## Heuristics

These are choices of this tool, not rules from a standard:

- 401, 403, 404, 405, 408, 425, 429, 3xx and 5xx in reply to a duplicate are inconclusive, because they say something about access, load or health.
- Any other 4xx than 422 for a different body, or than 400 for a missing key, passes with a note.
- An effect counts as "more than one operation" when at least one number, list length or key count moved further in the same direction than it does for one operation.
- After an error the rule is stricter, because a server may record failed attempts: everything that one operation moves must have moved too far, and the new entries must look like those of a successful operation. Otherwise the scenario is inconclusive.
